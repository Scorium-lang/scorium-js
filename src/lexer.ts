import type { BarePart } from "./ast.ts";
import { LexError } from "./errors.ts";
import type { Token, TokenKind } from "./token.ts";

export { LexError };

/**
 * Lexer for scorium-spec §1. Two context-sensitive rules, both tracked
 * as internal state derived from the previously emitted token (no
 * external parser feedback needed for this grammar):
 *
 * - `#` is a color-literal prefix only where a value is expected
 *   (right after `=`, `[`, or `,`); everywhere else it starts a line
 *   comment.
 * - `+`/`-` are embeddable unspaced inside a bare word (`SUPER+Return`,
 *   `node-1`) and never trigger a lex error; every other binary
 *   operator (`* / % == ~= < > <= >=`) is a `squeezed_operator` lex
 *   error when it has no whitespace on either side (`base*2`).
 */
const INT_RE = /^[0-9]+$/;
const FLOAT_RE = /^[0-9]*\.[0-9]+$/;
const DURATION_RE = /^([0-9]+(?:\.[0-9]+)?|\.[0-9]+)(ms|s|m)$/;
const I64_MAX = 2n ** 63n - 1n;

/** Characters that always end a word: whitespace aside, these are scorium-rs's hard delimiters. */
const HARD_DELIMS = "()[]{},\"'@=#";

function isWordContinue(ch: string | undefined): boolean {
  return ch !== undefined && !/\s/.test(ch) && !HARD_DELIMS.includes(ch);
}

/** The binary operator starting at `pos`, if any. `+`/`-` are absorbable into a word when squeezed; the rest are squeeze errors. */
function operatorAt(src: string, pos: number): { text: string; len: number; absorbable: boolean } | null {
  const c = src[pos];
  const two = src.slice(pos, pos + 2);
  if (two === "<=" || two === ">=" || two === "~=") return { text: two, len: 2, absorbable: false };
  if (c === "+" || c === "-") return { text: c, len: 1, absorbable: true };
  if (c === "*" || c === "/" || c === "%" || c === "<" || c === ">") return { text: c, len: 1, absorbable: false };
  return null;
}

function isIdentStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_]/.test(ch);
}
function isIdentContinue(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_-]/.test(ch);
}
function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}
function isSqueezeBoundary(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return !/\s/.test(ch) && !",{}[]".includes(ch);
}

/** Tokens after which a value/expression follows next, so `#` means color and a value-position bare run is used. */
const VALUE_FOLLOWS = new Set<TokenKind>([
  "eq",
  "lbracket",
  "comma",
  "lparen",
  "plus",
  "minus",
  "star",
  "slash",
  "percent",
  "eqeq",
  "noteq",
  "lt",
  "gt",
  "lte",
  "gte",
  "and",
  "or",
  "not",
  "if",
  "elseif",
  "while",
  "return",
  "include",
]);
/** Tokens after which a key/node/param name or a new statement follows, so `#` means comment and a plain-ident scan is used. */
const VALUE_ENDS = new Set<TokenKind>([
  "ident",
  "barestr",
  "int",
  "float",
  "bool",
  "nil",
  "color",
  "duration",
  "string",
  "rbracket",
  "rparen",
  "newline",
  "then",
  "do",
  "end",
  "else",
  "for",
  "local",
  "fn",
  "dot",
  "rawscript",
]);

export class Lexer {
  private readonly src: string;
  private readonly sourceName: string;
  private pos = 0;
  private expectValue = false;
  private bracketDepth = 0;
  /** Set right after emitting a `script` token; the next `next()` call raw-captures the `{ ... }` body instead of tokenizing normally. */
  private pendingScriptBody = false;
  /** Set right after emitting an `include` token; an unquoted path that follows is read as one bare word. */
  private pendingIncludePath = false;

  constructor(src: string, sourceName = "<input>") {
    this.src = src;
    this.sourceName = sourceName;
  }

  private fail(message: string, start: number, end = Math.max(start + 1, this.pos)): never {
    throw new LexError(message, { source: { name: this.sourceName, text: this.src }, span: { start, end } });
  }

  tokenize(): Token[] {
    const tokens: Token[] = [];
    for (;;) {
      const tok = this.next();
      tokens.push(tok);
      if (tok.kind === "eof") break;
    }
    return tokens;
  }

  private push(kind: TokenKind, extra: Partial<Token> = {}, start = this.pos): Token {
    if (VALUE_FOLLOWS.has(kind)) {
      this.expectValue = true;
    } else if (VALUE_ENDS.has(kind)) {
      this.expectValue = false;
    }
    if (kind === "lbracket") this.bracketDepth++;
    if (kind === "rbracket") this.bracketDepth = Math.max(0, this.bracketDepth - 1);
    return { kind, text: this.src.slice(start, this.pos), pos: start, ...extra };
  }

  /** Emits a possibly-squeeze-checked operator token. `+`/`-` never pass `checkSqueeze: true`. */
  private pushOperator(kind: TokenKind, len: number, start: number, checkSqueeze: boolean): Token {
    this.pos = start + len;
    if (checkSqueeze) {
      const before = this.src[start - 1];
      const after = this.src[this.pos];
      if (isSqueezeBoundary(before) && isSqueezeBoundary(after)) {
        const suggestion = `${before} ${this.src.slice(start, this.pos)} ${after}`;
        this.fail(
          `scorium::lex::squeezed_operator: operators in expressions require spaces around them; write "${suggestion}"`,
          start,
          this.pos,
        );
      }
    }
    return this.push(kind, {}, start);
  }

  private next(): Token {
    if (this.pendingScriptBody) {
      this.pendingScriptBody = false;
      return this.lexScriptBody();
    }
    this.skipTrivia();
    const start = this.pos;
    if (this.pos >= this.src.length) return this.push("eof", {}, start);

    const ch = this.src[start]!;
    if (this.pendingIncludePath) {
      this.pendingIncludePath = false;
      const startsWord = isWordContinue(ch) && !(ch === "-" && this.src[start + 1] === "-") && operatorAt(this.src, start) === null;
      // A digit-led path goes through lexNumber so `include 1` stays an Int (a parse error), as in scorium-rs.
      if (startsWord && !isDigit(ch)) return this.lexIncludePath(start);
    }

    if (ch === "\n") {
      this.pos++;
      if (this.bracketDepth > 0) return this.next();
      return this.push("newline", {}, start);
    }
    // Comments must be checked before `#` (color) and `-` (minus) so a
    // real `--comment` or a `#`-as-comment isn't split into operator/
    // color tokens. Emitted as real tokens (not skipped) so the parser
    // can attach them as formatter trivia.
    if (ch === "#" && !this.expectValue) return this.lexLineComment(start, 1);
    if (ch === "-" && this.src[start + 1] === "-") {
      if (this.src[start + 2] === "[" && this.src[start + 3] === "[") return this.lexBlockComment(start);
      return this.lexLineComment(start, 2);
    }
    if (ch === "=" && this.src[start + 1] === "=") return this.pushOperator("eqeq", 2, start, true);
    if (ch === "=") {
      this.pos++;
      return this.push("eq", {}, start);
    }
    if (ch === "~" && this.src[start + 1] === "=") return this.pushOperator("noteq", 2, start, true);
    if (ch === "<" && this.src[start + 1] === "=") return this.pushOperator("lte", 2, start, true);
    if (ch === "<") return this.pushOperator("lt", 1, start, true);
    if (ch === ">" && this.src[start + 1] === "=") return this.pushOperator("gte", 2, start, true);
    if (ch === ">") return this.pushOperator("gt", 1, start, true);
    if (ch === "*") return this.pushOperator("star", 1, start, true);
    if (ch === "/") return this.pushOperator("slash", 1, start, true);
    if (ch === "%") return this.pushOperator("percent", 1, start, true);
    if (ch === "+") return this.pushOperator("plus", 1, start, false);
    if (ch === "-") return this.pushOperator("minus", 1, start, false);
    if (ch === "{") {
      this.pos++;
      return this.push("lbrace", {}, start);
    }
    if (ch === "}") {
      this.pos++;
      return this.push("rbrace", {}, start);
    }
    if (ch === "[") {
      this.pos++;
      return this.push("lbracket", {}, start);
    }
    if (ch === "]") {
      this.pos++;
      return this.push("rbracket", {}, start);
    }
    if (ch === "(") {
      this.pos++;
      return this.push("lparen", {}, start);
    }
    if (ch === ")") {
      this.pos++;
      return this.push("rparen", {}, start);
    }
    if (ch === ",") {
      this.pos++;
      return this.push("comma", {}, start);
    }
    if (ch === "." && this.expectValue && isDigit(this.src[start + 1])) return this.lexNumber(start); // `.5`, `.5s` (§1 float)
    if (ch === ".") {
      this.pos++;
      return this.push("dot", {}, start);
    }
    if (ch === "@") {
      this.pos++;
      return this.push("at", {}, start);
    }
    if (ch === '"') return this.lexQuotedString(start);
    if (ch === "#" && this.expectValue) return this.lexColor(start);
    if (isDigit(ch)) return this.lexNumber(start);
    if (this.expectValue && (isIdentStart(ch) || (ch === "$" && isIdentStart(this.src[start + 1])))) {
      return this.lexValueBareRun(start);
    }
    if (isIdentStart(ch)) return this.lexPlainIdent(start);

    this.fail(`scorium::lex::unexpected_char: unexpected character ${JSON.stringify(ch)} at offset ${start}`, start);
  }

  /** Whitespace only (not newlines, not comments -- comments are real tokens, see `next()`). */
  private skipTrivia(): void {
    while (this.src[this.pos] === " " || this.src[this.pos] === "\t" || this.src[this.pos] === "\r") this.pos++;
  }

  /** `#...` or `--...` to end of line. `prefixLen` is 1 for `#`, 2 for `--`. Canonical rendering always normalizes to `#` (scorium-spec §4) -- that's the formatter's job, not the lexer's; this token just carries the raw text after the prefix. */
  private lexLineComment(start: number, prefixLen: number): Token {
    this.pos = start + prefixLen;
    while (this.pos < this.src.length && this.src[this.pos] !== "\n") this.pos++;
    return this.push("comment", { commentText: this.src.slice(start + prefixLen, this.pos), commentBlock: false }, start);
  }

  /**
   * `script { raw_lua_text }` -- captured verbatim from raw source
   * (never tokenized as Scorium, never reformatted; scorium-spec §1).
   * Braces are balanced while skipping Lua short strings (`"..."`,
   * `'...'`), line comments, and long-bracket strings/comments
   * (`[[...]]`, `--[==[...]==]`), so a `}` inside any of those never
   * closes the block early. Mirrors scorium-rs's `scan_script_body`.
   */
  private lexScriptBody(): Token {
    while (/\s/.test(this.src[this.pos] ?? "")) this.pos++;
    const start = this.pos;
    if (this.src[this.pos] !== "{") {
      this.fail(
        `scorium::parse::unexpected_token: expected '{' after 'script', found ${JSON.stringify(this.src[this.pos] ?? "eof")} at offset ${this.pos}`,
        this.pos,
      );
    }
    this.pos++;
    const bodyStart = this.pos;
    let depth = 1;
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === '"' || ch === "'") {
        this.skipLuaShortString();
      } else if (ch === "-" && this.src[this.pos + 1] === "-") {
        const commentStart = this.pos;
        this.pos += 2;
        const bracket = this.luaLongBracketAt(this.pos);
        if (bracket) this.skipLuaLongBracket(bracket, commentStart);
        else while (this.pos < this.src.length && this.src[this.pos] !== "\n") this.pos++;
      } else if (ch === "[") {
        const bracket = this.luaLongBracketAt(this.pos);
        if (bracket) this.skipLuaLongBracket(bracket, this.pos);
        else this.pos++;
      } else if (ch === "{") {
        depth++;
        this.pos++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const raw = this.src.slice(bodyStart, this.pos);
          this.pos++; // consume the closing '}'
          return this.push("rawscript", { scriptRaw: raw }, start);
        }
        this.pos++;
      } else {
        this.pos++;
      }
    }
    this.fail("scorium::parse::unexpected_eof: unterminated script block", start, this.pos);
  }

  /** Skips a Lua `"..."` or `'...'` string, honoring backslash escapes. An unterminated one runs to EOF. */
  private skipLuaShortString(): void {
    const quote = this.src[this.pos];
    this.pos++;
    while (this.pos < this.src.length) {
      const c = this.src[this.pos++];
      if (c === "\\") this.pos++;
      else if (c === quote) return;
    }
  }

  /** The `=` count and opener length of a Lua long bracket (`[[`, `[=[`, ...) starting at `pos`, if any. */
  private luaLongBracketAt(pos: number): { equals: number; openerLen: number } | null {
    if (this.src[pos] !== "[") return null;
    let cursor = pos + 1;
    while (this.src[cursor] === "=") cursor++;
    if (this.src[cursor] !== "[") return null;
    return { equals: cursor - pos - 1, openerLen: cursor + 1 - pos };
  }

  private skipLuaLongBracket(bracket: { equals: number; openerLen: number }, start: number): void {
    const closer = "]" + "=".repeat(bracket.equals) + "]";
    const close = this.src.indexOf(closer, this.pos + bracket.openerLen);
    if (close === -1) {
      this.fail("scorium::parse::unexpected_eof: unterminated Lua long bracket in a script block", start, this.src.length);
    }
    this.pos = close + closer.length;
  }

  private lexBlockComment(start: number): Token {
    const close = this.src.indexOf("]]", start + 4);
    if (close === -1) this.fail("scorium::lex::unterminated_comment: unterminated block comment", start, this.src.length);
    const text = this.src.slice(start + 4, close);
    this.pos = close + 2;
    return this.push("comment", { commentText: text, commentBlock: true }, start);
  }

  private lexQuotedString(start: number): Token {
    this.pos++; // opening quote
    let out = "";
    for (;;) {
      const ch = this.src[this.pos];
      if (ch === undefined || ch === "\n") {
        this.fail("scorium::lex::unterminated_string: unterminated string literal", start, this.pos);
      }
      if (ch === '"') {
        this.pos++;
        break;
      }
      if (ch === "\\") {
        const esc = this.src[this.pos + 1];
        const map: Record<string, string> = { '"': '"', "\\": "\\", n: "\n", t: "\t", r: "\r" };
        if (esc === undefined || !(esc in map)) {
          this.fail(`scorium::lex::unexpected_char: invalid escape \\${esc ?? ""}`, this.pos, this.pos + 2);
        }
        out += map[esc];
        this.pos += 2;
        continue;
      }
      out += ch;
      this.pos++;
    }
    return this.push("string", { stringValue: out }, start);
  }

  private lexColor(start: number): Token {
    this.pos++; // '#'
    const isHex = (c: string | undefined) => c !== undefined && /[0-9A-Fa-f]/.test(c);
    let hex = "";
    while (isHex(this.src[this.pos])) {
      hex += this.src[this.pos];
      this.pos++;
    }
    if (hex.length !== 6 && hex.length !== 8) {
      this.fail(
        `scorium::lex::unexpected_char: color literal must have 6 or 8 hex digits, got ${hex.length}`,
        start,
        this.pos,
      );
    }
    return this.push("color", { colorHex: hex.toUpperCase() }, start);
  }

  /**
   * A word starting with a digit (or `.digit`). The whole word is
   * scanned first, the way scorium-rs scans words, and only then
   * classified: an Int, a Float, or a duration if the complete word is
   * one, otherwise a bare string (`1920x1080`, `10.0.0.1`, `2024-01-15`,
   * `1st`, `1.5e3`). The word continues over identifier characters, `.`,
   * `$name` interpolations, and `+`/`-` squeezed between two word
   * characters; it ends at whitespace, a delimiter, `--`, or a spaced
   * operator. Any other operator squeezed inside it (`1*2`) is a
   * `squeezed_operator` error.
   */
  private lexNumber(start: number): Token {
    const { parts, hasDollar } = this.scanWord(start);
    if (hasDollar) return this.push("barestr", { bareParts: parts }, start);

    const text = this.src.slice(start, this.pos);
    if (INT_RE.test(text)) {
      const value = BigInt(text);
      if (value > I64_MAX) {
        this.fail(
          `scorium::lex::integer_out_of_range: integer literal ${text} is outside the 64-bit signed integer range`,
          start,
          this.pos,
        );
      }
      return this.push("int", { intValue: value }, start);
    }
    if (FLOAT_RE.test(text)) return this.push("float", { floatValue: Number(text) }, start);
    const duration = DURATION_RE.exec(text);
    if (duration) {
      return this.push("duration", { durationAmount: Number(duration[1]), durationUnit: duration[2] }, start);
    }
    return this.push("barestr", { bareParts: [{ kind: "lit", text }] }, start);
  }

  /**
   * A bare `include` path (`include base.scor`): one whole word, always
   * a string literal, never a variable reference (scorium-spec §1
   * `include ::= 'include' string_literal`). `$name` still interpolates.
   */
  private lexIncludePath(start: number): Token {
    const { parts } = this.scanWord(start);
    return this.push("barestr", { bareParts: parts }, start);
  }

  /** Scans one word from `start` (see `lexNumber`), returning its literal/interpolation parts. */
  private scanWord(start: number): { parts: BarePart[]; hasDollar: boolean } {
    const parts: BarePart[] = [];
    let lit = "";
    let hasDollar = false;
    for (;;) {
      const ch = this.src[this.pos];
      if (ch === undefined) break;
      if (ch === "-" && this.src[this.pos + 1] === "-") break; // a `--` comment ends the word
      const op = operatorAt(this.src, this.pos);
      if (op) {
        const after = this.src[this.pos + op.len];
        const squeezedRight =
          isWordContinue(after) && !(after === "-" && this.src[this.pos + op.len + 1] === "-");
        if (!squeezedRight) break;
        if (!op.absorbable) {
          const suggestion = `${this.src.slice(start, this.pos)} ${op.text} ${this.src.slice(this.pos + op.len).match(/^[^\s,()[\]{}]*/)![0]}`;
          this.fail(
            `scorium::lex::squeezed_operator: operators in expressions require spaces around them; write "${suggestion}"`,
            this.pos,
            this.pos + op.len,
          );
        }
        lit += ch;
        this.pos++;
        continue;
      }
      if (ch === "$" && isIdentStart(this.src[this.pos + 1])) {
        hasDollar = true;
        if (lit) parts.push({ kind: "lit", text: lit });
        lit = "";
        this.pos++;
        const nameStart = this.pos;
        while (isIdentContinue(this.src[this.pos])) this.pos++;
        parts.push({ kind: "interp", name: this.src.slice(nameStart, this.pos) });
        continue;
      }
      if (isIdentContinue(ch) || ch === ".") {
        lit += ch;
        this.pos++;
        continue;
      }
      break;
    }
    if (lit) parts.push({ kind: "lit", text: lit });
    return { parts, hasDollar };
  }

  /** Strict key/node-name identifier: letters/digits/`_`/`-` only -- no `+` embedding, no `$` interpolation (those are value-position `bare_str` extensions, §1). */
  private lexPlainIdent(start: number): Token {
    while (isIdentContinue(this.src[this.pos])) this.pos++;
    return this.finishIdentLike(start, this.src.slice(start, this.pos));
  }

  /**
   * Value-position bare run: a mixed sequence of ident-continue
   * characters, `$name` interpolations, and unspaced `+`/`-` chained
   * onto a continuing run. Produces a plain `ident` token if there was
   * no `$` anywhere (matching `ExprKind::Ident`, including any embedded
   * `+`/`-`), otherwise a `barestr` token carrying literal/interpolation
   * parts (matching `StrLit::Bare`).
   */
  private lexValueBareRun(start: number): Token {
    const parts: BarePart[] = [];
    let lit = "";
    let hasDollar = false;

    for (;;) {
      const ch = this.src[this.pos];
      if (isIdentContinue(ch)) {
        lit += ch;
        this.pos++;
        continue;
      }
      if (ch === "$" && isIdentStart(this.src[this.pos + 1])) {
        hasDollar = true;
        if (lit) {
          parts.push({ kind: "lit", text: lit });
          lit = "";
        }
        this.pos++; // '$'
        const nameStart = this.pos;
        while (isIdentContinue(this.src[this.pos])) this.pos++;
        parts.push({ kind: "interp", name: this.src.slice(nameStart, this.pos) });
        continue;
      }
      if (ch === "+" || ch === "-") {
        const next = this.src[this.pos + 1];
        if (isIdentContinue(next) || next === "$") {
          lit += ch;
          this.pos++;
          continue;
        }
      }
      break;
    }
    if (lit) parts.push({ kind: "lit", text: lit });

    if (!hasDollar && parts.length === 1 && parts[0]!.kind === "lit") {
      return this.finishIdentLike(start, parts[0]!.text);
    }
    return this.push("barestr", { bareParts: parts }, start);
  }

  private finishIdentLike(start: number, text: string): Token {
    if (text === "true") return this.push("bool", { boolValue: true }, start);
    if (text === "false") return this.push("bool", { boolValue: false }, start);
    if (text === "nil") return this.push("nil", {}, start);
    if (text === "and") return this.push("and", {}, start);
    if (text === "or") return this.push("or", {}, start);
    if (text === "not") return this.push("not", {}, start);
    if (text === "if") return this.push("if", {}, start);
    if (text === "then") return this.push("then", {}, start);
    if (text === "elseif") return this.push("elseif", {}, start);
    if (text === "else") return this.push("else", {}, start);
    if (text === "end") return this.push("end", {}, start);
    if (text === "for") return this.push("for", {}, start);
    if (text === "do") return this.push("do", {}, start);
    if (text === "while") return this.push("while", {}, start);
    if (text === "local") return this.push("local", {}, start);
    if (text === "return") return this.push("return", {}, start);
    if (text === "fn") return this.push("fn", {}, start);
    if (text === "include") {
      this.pendingIncludePath = true;
      return this.push("include", {}, start);
    }
    if (text === "script") {
      this.pendingScriptBody = true;
      return this.push("script", {}, start);
    }
    return this.push("ident", {}, start);
  }
}
