import type { BinOp, ClosingTrivia, Comment, Document, Expr, HeaderValue, Item } from "./ast.ts";
import { ParseError } from "./errors.ts";
import { Lexer } from "./lexer.ts";
import type { Token, TokenKind } from "./token.ts";
import type { SourceFile } from "./source.ts";

export { ParseError };

export interface ParseOptions {
  sourceName?: string;
  /**
   * Deepest syntax nesting accepted (scorium-spec §6, default 256). Node,
   * fn and control-flow bodies, lists, call argument lists, parentheses,
   * unary operands and binary operands each open one level; deeper input
   * raises `scorium::parse::nesting_too_deep` instead of exhausting the
   * host stack.
   */
  maxNestingDepth?: number;
}

export const DEFAULT_MAX_NESTING_DEPTH = 256;

export function parse(src: string, options: ParseOptions = {}): Document {
  const source: SourceFile = { name: options.sourceName ?? "<input>", text: src };
  const tokens = new Lexer(src, source.name).tokenize();
  return new Parser(tokens, source, options.maxNestingDepth ?? DEFAULT_MAX_NESTING_DEPTH).parseDocument();
}

const CMP_OPS: Partial<Record<TokenKind, BinOp>> = { eqeq: "eq", noteq: "noteq", lt: "lt", gt: "gt", lte: "lte", gte: "gte" };
const ADD_OPS: Partial<Record<TokenKind, BinOp>> = { plus: "add", minus: "sub" };
const MUL_OPS: Partial<Record<TokenKind, BinOp>> = { star: "mul", slash: "div", percent: "mod" };
const RESERVED_WORDS = new Set<TokenKind>([
  "bool", "nil", "and", "or", "not", "if", "then", "elseif", "else", "end",
  "for", "do", "while", "local", "return", "fn", "include", "script",
]);

class Parser {
  private readonly tokens: Token[];
  private readonly source: SourceFile;
  private readonly maxDepth: number;
  private i = 0;
  /** Levels opened by the constructs currently being parsed (bodies, brackets, unary and right-hand binary operands). */
  private depth = 0;
  /** True while inside an expression; the outermost `parseExpr` checks the expression's exact depth when it finishes. */
  private inExpr = false;
  /** How many parentheses directly wrap an expression: the AST drops them, but each one is a nesting level. */
  private readonly parens = new WeakMap<Expr, number>();
  constructor(tokens: Token[], source: SourceFile, maxDepth: number) {
    this.tokens = tokens;
    this.source = source;
    this.maxDepth = maxDepth;
  }

  /** Opens one nesting level around `parse` (scorium-spec §6). */
  private nested<T>(parse: () => T): T {
    if (this.depth >= this.maxDepth) this.failTooDeep(this.peek());
    this.depth++;
    try {
      return parse();
    } finally {
      this.depth--;
    }
  }

  private failTooDeep(token: Token): never {
    this.fail(`scorium::parse::nesting_too_deep: input is nested more than ${this.maxDepth} levels deep`, token);
  }

  /**
   * The exact nesting depth of a finished expression, counted the way
   * §6 defines it. Needed on top of `nested` because a left-associative
   * chain (`1 + 2 + 3`) is parsed by a loop: its left operands only turn
   * out to be nested once the whole chain is known. Iterative, so a long
   * chain cannot exhaust the stack here either.
   */
  private exprDepth(root: Expr): number {
    let max = 0;
    const stack: Array<[Expr, number]> = [[root, 0]];
    while (stack.length > 0) {
      const [expr, outer] = stack.pop()!;
      const level = outer + (this.parens.get(expr) ?? 0);
      if (level > max) max = level;
      switch (expr.type) {
        case "list":
          for (const item of expr.items) stack.push([item, level + 1]);
          break;
        case "unary":
          stack.push([expr.operand, level + 1]);
          break;
        case "binary":
          stack.push([expr.left, level + 1], [expr.right, level + 1]);
          break;
        case "member":
          stack.push([expr.base, level]);
          break;
        case "call":
          stack.push([expr.callee, level]);
          for (const arg of expr.args) stack.push([arg, level + 1]);
          break;
      }
    }
    return max;
  }

  private fail(message: string, token = this.peek()): never {
    throw new ParseError(message, {
      source: this.source,
      span: { start: token.pos, end: Math.max(token.pos + 1, token.pos + token.text.length) },
    });
  }

  /** Throws when a `$`-interpolated bare string is used as an expression operand. */
  private rejectDollarBare(expr: Expr): void {
    if (expr.type === "str" && expr.lit.kind === "bare" && expr.lit.parts.some((part) => part.kind === "interp")) {
      this.fail("scorium::parse::dollar_in_expression: `$name` cannot be used in an expression; use `name` for an expression value");
    }
  }

  private peek(): Token {
    return this.tokens[this.i]!;
  }
  private advance(): Token {
    return this.tokens[this.i++]!;
  }
  /** Skips comment tokens. Comments may sit between any two tokens of an expression (scorium-spec §1); only item-level ones are trivia. */
  private skipComments(): void {
    while (this.peek().kind === "comment") this.i++;
  }

  /** The kind of the next non-comment token, without consuming anything. Lets a comment sit before a binary operator or a closing bracket. */
  private kindAfterComments(): TokenKind {
    let j = this.i;
    while (this.tokens[j]!.kind === "comment") j++;
    return this.tokens[j]!.kind;
  }

  private expect(kind: Token["kind"]): Token {
    this.skipComments();
    const tok = this.peek();
    if (tok.kind !== kind) {
      this.fail(`scorium::parse::unexpected_token: expected ${kind}, found ${tok.kind} (${JSON.stringify(tok.text)}) at offset ${tok.pos}`, tok);
    }
    return this.advance();
  }

  private expectName(context: string): Token {
    const tok = this.peek();
    if (tok.kind === "ident") return this.advance();
    if (RESERVED_WORDS.has(tok.kind)) {
      this.fail(`scorium::parse::reserved_word: \`${tok.text}\` is a reserved word, not ${context}`, tok);
    }
    this.fail(`scorium::parse::unexpected_token: expected ${context}, found ${tok.kind} (${JSON.stringify(tok.text)}) at offset ${tok.pos}`, tok);
  }

  parseDocument(): Document {
    const { items, closing } = this.parseBodyUntil(["eof"]);
    return { items, trailing: closing.comments, trailingBlankLineBefore: closing.blankLineBefore, source: this.source };
  }

  /**
   * Parses items until one of `stops` is next, requiring a newline
   * between consecutive items. Comments on their own lines right before
   * the stop token are returned as `closing` so the formatter keeps them.
   * Collects leading comments and a blank-line flag before each item, and
   * a trailing same-line comment after it, attaching both as `item.trivia`
   * (scorium-spec §4) -- purely for the formatter; evaluation ignores it.
   */
  private parseBodyUntil(stops: TokenKind[]): { items: Item[]; closing: ClosingTrivia } {
    if (stops.includes("eof")) return this.parseItems(stops); // the document itself is level 0
    return this.nested(() => this.parseItems(stops));
  }

  private parseItems(stops: TokenKind[]): { items: Item[]; closing: ClosingTrivia } {
    const items: Item[] = [];
    for (;;) {
      const { leading, blankLineBefore } = this.collectLeadingTrivia();
      const kind = this.peek().kind;
      if (stops.includes(kind)) return { items, closing: { comments: leading, blankLineBefore } };
      if (kind === "eof") {
        this.fail("scorium::parse::unexpected_eof: unexpected end of file inside a block");
      }
      const item = this.parseItem();
      let trailing: Comment | null = null;
      if (this.peek().kind === "comment") {
        const t = this.advance();
        trailing = { text: t.commentText!, block: t.commentBlock! };
      }
      item.trivia = { leading, trailing, blankLineBefore };
      items.push(item);
      // Require a separator, but don't consume it here -- the next
      // loop's collectLeadingTrivia must see and count it, or a blank
      // line right after this item would be lost (consuming exactly
      // one newline here, before that count runs, undercounts a
      // following "\n\n" down to a single newline every time).
      const after = this.peek().kind;
      if (!stops.includes(after) && after !== "eof" && after !== "newline") {
        this.fail(`scorium::parse::unexpected_token: expected newline, found ${after} (${JSON.stringify(this.peek().text)}) at offset ${this.peek().pos}`);
      }
    }
  }

  /** Consumes any run of newlines/comments before the next item, returning the comments as leading trivia and whether at least one blank line (2+ consecutive newlines) appeared anywhere in that run. */
  private collectLeadingTrivia(): { leading: Comment[]; blankLineBefore: boolean } {
    const leading: Comment[] = [];
    let blankLineBefore = false;
    let run = 0;
    for (;;) {
      const kind = this.peek().kind;
      if (kind === "newline") {
        run++;
        if (run >= 2) blankLineBefore = true;
        this.advance();
        continue;
      }
      if (kind === "comment") {
        const t = this.advance();
        leading.push({ text: t.commentText!, block: t.commentBlock! });
        run = 0;
        continue;
      }
      break;
    }
    return { leading, blankLineBefore };
  }

  private parseItem(): Item {
    const start = this.peek().pos;
    const item = this.parseItemInner();
    const previous = this.tokens[Math.max(0, this.i - 1)]!;
    item.span = { start, end: previous.pos + previous.text.length };
    return item;
  }

  private parseItemInner(): Item {
    switch (this.peek().kind) {
      case "at": {
        this.advance();
        const nameTok = this.expectName("a variable name");
        this.expect("eq");
        const value = this.parseExpr();
        return { type: "vardef", name: nameTok.text, value };
      }
      case "if":
        return this.parseIf();
      case "for":
        return this.parseFor();
      case "while":
        return this.parseWhile();
      case "local": {
        this.advance();
        const nameTok = this.expectName("a local name");
        this.expect("eq");
        const value = this.parseExpr();
        return { type: "local", name: nameTok.text, value };
      }
      case "return": {
        this.advance();
        // §1: `return` takes a value only from its own line; these tokens end it with no value (Nil).
        const stopsHere = ["newline", "eof", "end", "else", "elseif", "rbrace", "comment"] as TokenKind[];
        const value = stopsHere.includes(this.peek().kind) ? null : this.parseExpr();
        return { type: "return", value };
      }
      case "fn":
        return this.parseFnDef();
      case "include": {
        // §1: `include string_literal` -- a quoted or bare string, never an
        // expression, so `include p` means the file "p" even if `p` is bound.
        this.advance();
        const tok = this.peek();
        if (tok.kind === "string") {
          this.advance();
          return { type: "include", path: { type: "str", lit: { kind: "quoted", text: tok.stringValue! } } };
        }
        if (tok.kind === "barestr") {
          this.advance();
          return { type: "include", path: { type: "str", lit: { kind: "bare", parts: tok.bareParts! } } };
        }
        if (tok.kind === "eof") this.fail("scorium::parse::unexpected_eof: expected an include path", tok);
        this.fail(`scorium::parse::unexpected_token: expected an include path, found ${tok.kind} (${JSON.stringify(tok.text)}) at offset ${tok.pos}`, tok);
      }
      case "script": {
        this.advance();
        const bodyTok = this.expect("rawscript");
        return { type: "script", raw: bodyTok.scriptRaw! };
      }
    }

    const nameTok = this.expectName("a key or node name");
    const next = this.peek();

    if (next.kind === "eq") {
      this.advance();
      const value = this.parseExpr();
      return { type: "leaf", key: nameTok.text, value };
    }
    if (next.kind === "lparen") {
      return { type: "exprstmt", expr: this.parseCallArgs({ type: "ident", name: nameTok.text }) };
    }

    let header: HeaderValue | null = null;
    if (next.kind !== "lbrace" && next.kind !== "newline" && next.kind !== "eof") {
      header = this.parseHeader();
    }
    this.expect("lbrace");
    const { items: body, closing } = this.parseBodyUntil(["rbrace"]);
    this.expect("rbrace");
    return { type: "node", name: nameTok.text, header, body, closing };
  }

  private parseIf(): Item {
    this.expect("if");
    const cond = this.parseExpr();
    this.expect("then");
    const { items: thenBody, closing: thenClosing } = this.parseBodyUntil(["elseif", "else", "end"]);
    const elifs: Array<{ cond: Expr; body: Item[]; closing?: ClosingTrivia }> = [];
    while (this.peek().kind === "elseif") {
      this.advance();
      const c = this.parseExpr();
      this.expect("then");
      const { items: body, closing } = this.parseBodyUntil(["elseif", "else", "end"]);
      elifs.push({ cond: c, body, closing });
    }
    let elseBody: Item[] | null = null;
    let elseClosing: ClosingTrivia | undefined;
    if (this.peek().kind === "else") {
      this.advance();
      ({ items: elseBody, closing: elseClosing } = this.parseBodyUntil(["end"]));
    }
    this.expect("end");
    return { type: "if", cond, thenBody, elifs, elseBody, thenClosing, elseClosing };
  }

  private parseFor(): Item {
    this.expect("for");
    const varTok = this.expectName("a loop variable");
    this.expect("eq");
    const start = this.parseExpr();
    this.expect("comma");
    const stop = this.parseExpr();
    let step: Expr | null = null;
    if (this.peek().kind === "comma") {
      this.advance();
      step = this.parseExpr();
    }
    this.expect("do");
    const { items: body, closing } = this.parseBodyUntil(["end"]);
    this.expect("end");
    return { type: "for", varName: varTok.text, start, stop, step, body, closing };
  }

  private parseWhile(): Item {
    this.expect("while");
    const cond = this.parseExpr();
    this.expect("do");
    const { items: body, closing } = this.parseBodyUntil(["end"]);
    this.expect("end");
    return { type: "while", cond, body, closing };
  }

  private parseFnDef(): Item {
    this.expect("fn");
    const nameTok = this.expectName("a function name");
    this.expect("lparen");
    const params: string[] = [];
    if (this.peek().kind !== "rparen") {
      params.push(this.expectName("a function parameter").text);
      while (this.peek().kind === "comma") {
        this.advance();
        params.push(this.expectName("a function parameter").text);
      }
    }
    this.expect("rparen");
    this.expect("lbrace");
    const { items: body, closing } = this.parseBodyUntil(["rbrace"]);
    this.expect("rbrace");
    return { type: "fndef", name: nameTok.text, params, body, closing };
  }

  /** Assumes `lparen` is the next token (the callee has already been parsed). */
  private parseCallArgs(callee: Expr): Expr {
    return this.nested(() => this.parseCallArgsInner(callee));
  }

  private parseCallArgsInner(callee: Expr): Expr {
    this.expect("lparen");
    const args: Expr[] = [];
    if (this.kindAfterComments() !== "rparen") {
      args.push(this.parseExpr());
      while (this.kindAfterComments() === "comma") {
        this.skipComments();
        this.advance();
        args.push(this.parseExpr());
      }
    }
    this.expect("rparen");
    return { type: "call", callee, args };
  }

  private parseHeader(): HeaderValue {
    const tok = this.peek();
    if (tok.kind === "string") {
      this.advance();
      return { kind: "quoted", text: tok.stringValue! };
    }
    this.advance();
    return { kind: "bare", text: tok.text };
  }

  private parseExpr(): Expr {
    if (this.inExpr) return this.parseOr();
    const start = this.peek();
    this.inExpr = true;
    try {
      const expr = this.parseOr();
      if (this.depth + this.exprDepth(expr) > this.maxDepth) this.failTooDeep(start);
      return expr;
    } finally {
      this.inExpr = false;
    }
  }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.kindAfterComments() === "or") {
      this.skipComments();
      this.advance();
      this.rejectDollarBare(left);
      const right = this.nested(() => this.parseAnd());
      this.rejectDollarBare(right);
      left = { type: "binary", op: "or", left, right };
    }
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseCmp();
    while (this.kindAfterComments() === "and") {
      this.skipComments();
      this.advance();
      this.rejectDollarBare(left);
      const right = this.nested(() => this.parseCmp());
      this.rejectDollarBare(right);
      left = { type: "binary", op: "and", left, right };
    }
    return left;
  }

  private parseCmp(): Expr {
    let left = this.parseAdd();
    const op = CMP_OPS[this.kindAfterComments()];
    if (op) {
      this.skipComments();
      this.advance();
      this.rejectDollarBare(left);
      const right = this.nested(() => this.parseAdd());
      this.rejectDollarBare(right);
      left = { type: "binary", op, left, right };
    }
    return left;
  }

  private parseAdd(): Expr {
    let left = this.parseMul();
    for (;;) {
      const op = ADD_OPS[this.kindAfterComments()];
      if (!op) break;
      this.skipComments();
      this.advance();
      this.rejectDollarBare(left);
      const right = this.nested(() => this.parseMul());
      this.rejectDollarBare(right);
      left = { type: "binary", op, left, right };
    }
    return left;
  }

  private parseMul(): Expr {
    let left = this.parseUnary();
    for (;;) {
      const op = MUL_OPS[this.kindAfterComments()];
      if (!op) break;
      this.skipComments();
      this.advance();
      this.rejectDollarBare(left);
      const right = this.nested(() => this.parseUnary());
      this.rejectDollarBare(right);
      left = { type: "binary", op, left, right };
    }
    return left;
  }

  private parseUnary(): Expr {
    this.skipComments(); // an operand is required here, so a comment cannot be item trivia
    if (this.peek().kind === "minus") {
      this.advance();
      const operand = this.nested(() => this.parseUnary());
      this.rejectDollarBare(operand);
      return { type: "unary", op: "neg", operand };
    }
    if (this.peek().kind === "not") {
      this.advance();
      const operand = this.nested(() => this.parseUnary());
      this.rejectDollarBare(operand);
      return { type: "unary", op: "not", operand };
    }
    return this.parsePrimary();
  }

  /** primary { call_suffix | member_suffix } -- postfix chain on top of one atom. */
  private parsePrimary(): Expr {
    let expr = this.parseAtom();
    for (;;) {
      const next = this.kindAfterComments();
      if (next === "dot") {
        this.skipComments();
        this.advance();
        this.skipComments();
        const field = this.expectName("a member name").text;
        expr = { type: "member", base: expr, field };
        continue;
      }
      if (next === "lparen") {
        expr = this.parseCallArgs(expr);
        continue;
      }
      break;
    }
    return expr;
  }

  private parseAtom(): Expr {
    const tok = this.peek();
    switch (tok.kind) {
      case "int":
        this.advance();
        return { type: "int", value: tok.intValue! };
      case "float":
        this.advance();
        return { type: "float", value: tok.floatValue! };
      case "bool":
        this.advance();
        return { type: "bool", value: tok.boolValue! };
      case "nil":
        this.advance();
        return { type: "nil" };
      case "color":
        this.advance();
        return { type: "color", hex: tok.colorHex! };
      case "duration":
        this.advance();
        return { type: "duration", amount: tok.durationAmount!, unit: tok.durationUnit! };
      case "string":
        this.advance();
        return { type: "str", lit: { kind: "quoted", text: tok.stringValue! } };
      case "barestr":
        this.advance();
        return { type: "str", lit: { kind: "bare", parts: tok.bareParts! } };
      case "ident":
        this.advance();
        return { type: "ident", name: tok.text };
      case "lbracket":
        return this.nested(() => this.parseList());
      case "lparen":
        return this.nested(() => {
          this.advance();
          const inner = this.parseExpr();
          this.expect("rparen");
          this.parens.set(inner, (this.parens.get(inner) ?? 0) + 1);
          return inner;
        });
      case "at":
        this.fail(
          `scorium::parse::at_in_expression: \`@${this.tokens[this.i + 1]?.text ?? ""}\` only defines a variable on its own line; in an expression use the plain name`,
          tok,
        );
      default:
        this.fail(`scorium::parse::unexpected_token: expected a value, found ${tok.kind} at offset ${tok.pos}`, tok);
    }
  }

  private parseList(): Expr {
    this.expect("lbracket");
    const items: Expr[] = [];
    if (this.kindAfterComments() !== "rbracket") {
      items.push(this.parseExpr());
      while (this.kindAfterComments() === "comma") {
        this.skipComments();
        this.advance();
        items.push(this.parseExpr());
      }
    }
    this.expect("rbracket");
    return { type: "list", items };
  }
}
