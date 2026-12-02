import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { BinOp, Document, Expr, FnDef, Item, UnOp } from "./ast.ts";
import type { Entry } from "./entry.ts";
import { EvalError, ScoriumError } from "./errors.ts";
import { DEFAULT_MAX_NESTING_DEPTH, parse } from "./parser.ts";
import type { SourceFile, SourceSpan } from "./source.ts";
import { formatFloatPlain } from "./float-format.ts";
import { durationToString, makeInt, type Value } from "./value.ts";

export { EvalError };

/** `include` behavior (scorium-spec §6). Matches scorium-rust's `IncludePolicy` defaults. */
export interface IncludePolicy {
  enabled: boolean;
  /** Permits textual `..` components that stay inside the include root. Absolute paths and escapes from the root stay denied. */
  allowParentTraversal: boolean;
}

/**
 * The result of resolving one `include "path"` against a base: a
 * canonical `key` identifying the target (used for cycle detection and
 * as the `include` entry's resolved path) and the `base` that nested
 * includes found inside it should resolve against next. For the
 * built-in filesystem resolution these are the resolved file's path and
 * its containing directory, respectively -- a custom resolver is free
 * to give both any meaning suited to its own address space.
 */
export interface ResolvedInclude {
  key: string;
  base: string;
}

/**
 * A host-supplied alternative to filesystem-backed `include "..."`
 * resolution, for content that isn't (only) on local disk -- content
 * addressed by URL, stored in a database, or held as unsaved editor
 * buffers. Overrides `IncludePolicy`'s containment/traversal checks
 * entirely: a custom resolver owns its own path-safety policy. Throw to
 * signal failure: `resolve` throwing raises
 * `scorium::eval::include_path_denied`, `load` throwing raises
 * `scorium::eval::include_io`.
 *
 * When `EvalOptions.includeResolver` is unset (the default), `include`
 * resolves against the local filesystem exactly as it always has,
 * honoring `IncludePolicy`.
 */
export interface IncludeResolver {
  resolve(base: string, path: string): ResolvedInclude;
  load(key: string): string;
}

/**
 * Required-but-defaults-open resource limits (scorium-spec §3/§6):
 * existence, configurability, and the error path are normative; these
 * default values are scorium-rust's own, not independently justified.
 * Script instruction/memory limits aren't included -- no Lua VM is
 * embedded, so they don't apply yet.
 */
export interface SandboxOptions {
  /** Total `for`/`while` iterations per evaluation: `scorium::eval::loop_budget_exceeded`. */
  maxLoopIterations: number;
  /** Nested Scorium `fn` calls: `scorium::eval::call_depth_exceeded`. */
  maxFunctionCallDepth: number;
  /** Loop iterations plus Scorium and host function calls per evaluation, includes included: `scorium::eval::step_budget_exceeded`. */
  maxEvalSteps: number;
  /** UTF-8 bytes of any one string value produced while evaluating: `scorium::eval::string_size_exceeded`. */
  maxStringBytes: number;
  /** Items in any one list value: `scorium::eval::list_size_exceeded`. */
  maxListItems: number;
  /** Syntax nesting depth for files parsed by `include` (see `ParseOptions.maxNestingDepth`). */
  maxNestingDepth: number;
}
const DEFAULT_SANDBOX: SandboxOptions = {
  maxLoopIterations: 1_000_000,
  maxFunctionCallDepth: 256,
  maxEvalSteps: 10_000_000,
  maxStringBytes: 16 * 1024 * 1024,
  maxListItems: 1_000_000,
  maxNestingDepth: DEFAULT_MAX_NESTING_DEPTH,
};

/**
 * A host function reachable from expressions (`f(a, b)`) exactly like a
 * Scorium `fn` -- "one registry, multiple surfaces" (scorium-spec §6).
 * A user-defined `fn` of the same name takes priority (matches
 * scorium-rust: it checks its own `functions` map before falling back
 * to the host registry). Throwing inside one is wrapped as
 * `scorium::eval::type_error`, matching scorium-rust's
 * `Result<Value, String>` host-function contract.
 */
export type HostFunction = (args: Value[]) => Value;

export interface EvalOptions {
  /** Directory relative `include "..."` paths resolve from. Defaults to the current working directory, matching a source with no file of its own. */
  baseDir?: string;
  includePolicy?: Partial<IncludePolicy>;
  /** Overrides filesystem-backed `include` resolution when set. See `IncludeResolver`. */
  includeResolver?: IncludeResolver;
  sandbox?: Partial<SandboxOptions>;
  /** Reachable via `f(args)` calls -- identifier-resolution step 4 is host *values*, not functions; see `hostValues`. */
  hostFunctions?: Record<string, HostFunction>;
  /** Identifier resolution step 4 (scorium-spec §1): reachable as a plain identifier in expressions, after locals/`@`-vars/sibling-leaves and before the fallback-to-string. */
  hostValues?: Record<string, Value>;
}

const I64_MIN_AS_F64 = -9223372036854775808.0;
const I64_MAX_PLUS_ONE_AS_F64 = 9223372036854775808.0;
const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;
const NIL: Value = { kind: "nil" };

/**
 * A lexical binding. `reassignable` distinguishes a genuine `local`
 * declaration (updatable via a later `name = expr` leaf, scorium-spec
 * §1 "Reassignment") from a function parameter or `for`-loop variable,
 * which is NOT reassignable this way -- confirmed by scorium-rust's own
 * test: a leaf named the same as a fn parameter still emits a leaf, it
 * doesn't silently vanish into a no-op self-reassignment.
 */
interface Binding {
  value: Value;
  reassignable: boolean;
}
type Frame = Map<string, Binding>;

interface EvalCtx {
  source: SourceFile;
  /** `@`-variables: one flat scope, global to the whole evaluation, never reassignable. */
  atVars: Map<string, Value>;
  /** Locals/params/loop-vars: a stack of block scopes, innermost last. */
  locals: Frame[];
  /** `locals.length` at the entry of each currently open node body, innermost last: a reassignment boundary (scorium-spec §1). */
  nodeBoundaries: number[];
  /** `fn` definitions: one flat scope (scorium-rust's own model is flat too), each with the source file it was defined in so errors in its body point at that file. */
  functions: Map<string, { def: FnDef; source: SourceFile }>;
  hostFunctions: Map<string, HostFunction>;
  /** Identifier resolution step 4 (scorium-spec §1). */
  hostValues: Map<string, Value>;
  /** Where node/leaf/include entries produced right now are appended -- shared across nested control flow, swapped only when entering a node body. */
  sink: Entry[];
  /** Where relative `include` paths resolve from -- changes to the included file's own directory inside its evaluation (scorium-rust does the same). */
  baseDir: string;
  /** The absolute include root every include target must stay inside (scorium-spec §6); fixed for the whole evaluation. */
  includeRoot: string;
  includePolicy: IncludePolicy;
  includeResolver?: IncludeResolver;
  /** Canonical paths of includes currently in progress, for cycle detection (scorium-spec §3). */
  includeStack: string[];
  maxLoopIterations: number;
  maxFunctionCallDepth: number;
  limits: SandboxOptions;
  /**
   * Mutable sandbox counters. A plain object, not top-level EvalCtx
   * fields, so it stays shared by reference through every `{...ctx,
   * sink: ... }` copy (node bodies, includes) -- the loop budget is
   * one counter across the *whole* evaluation (scorium-spec §3), not
   * per-scope.
   */
  budget: { loopIterationsUsed: number; callDepth: number; steps: number };
}

type Flow = { kind: "normal" } | { kind: "return"; value: Value; span?: SourceSpan };
const NORMAL: Flow = { kind: "normal" };

/**
 * One piece of trampolined evaluation. A task never calls another task
 * directly: it yields it to `drive` and receives its result (or its
 * error) back. Items and any expression containing a call run as tasks,
 * so Scorium recursion lives on the heap and is bounded only by
 * `maxFunctionCallDepth`, never by the host stack (scorium-spec §3).
 * Call-free expressions take the plain recursive path, which syntax
 * nesting (`maxNestingDepth`) already bounds.
 */
type Task<T> = Generator<Task<unknown>, T, unknown>;

function drive<T>(root: Task<T>): T {
  const stack: Task<unknown>[] = [root];
  let input: unknown;
  let pending: { error: unknown } | null = null;
  for (;;) {
    const top = stack[stack.length - 1]!;
    let step: IteratorResult<Task<unknown>, unknown>;
    try {
      if (pending) {
        const { error } = pending;
        pending = null;
        step = top.throw(error);
      } else {
        step = top.next(input);
      }
    } catch (error) {
      stack.pop();
      if (stack.length === 0) throw error;
      pending = { error };
      continue;
    }
    if (step.done) {
      stack.pop();
      if (stack.length === 0) return step.value as T;
      input = step.value;
    } else {
      stack.push(step.value);
      input = undefined;
    }
  }
}

const HAS_CALL = new WeakMap<Expr, boolean>();

/** Whether evaluating `expr` can run a function: only those expressions need a task. */
function hasCall(expr: Expr): boolean {
  const cached = HAS_CALL.get(expr);
  if (cached !== undefined) return cached;
  let result: boolean;
  switch (expr.type) {
    case "call":
      result = true;
      break;
    case "list":
      result = expr.items.some(hasCall);
      break;
    case "unary":
      result = hasCall(expr.operand);
      break;
    case "binary":
      result = hasCall(expr.left) || hasCall(expr.right);
      break;
    case "member":
      result = hasCall(expr.base);
      break;
    default:
      result = false;
  }
  HAS_CALL.set(expr, result);
  return result;
}

/** The value of a call-free expression, or `undefined` when `expr` needs `evalExprTask`. Use as `quick(e, ctx) ?? ((yield evalExprTask(e, ctx)) as Value)`. */
function quick(expr: Expr, ctx: EvalCtx): Value | undefined {
  return hasCall(expr) ? undefined : evalExpr(expr, ctx);
}

/**
 * Evaluates the full language core (scorium-spec §1-3, §6) except
 * `script {}` -- see README.md "Current scope".
 */
export function evaluate(doc: Document, options: EvalOptions = {}): Entry[] {
  const sandbox = { ...DEFAULT_SANDBOX, ...options.sandbox };
  const ctx: EvalCtx = {
    source: doc.source ?? { name: "<input>", text: "" },
    atVars: new Map(),
    locals: [new Map()],
    nodeBoundaries: [],
    functions: new Map(),
    hostFunctions: new Map(Object.entries(options.hostFunctions ?? {})),
    hostValues: new Map(Object.entries(options.hostValues ?? {})),
    sink: [],
    baseDir: options.baseDir ?? process.cwd(),
    includeRoot: resolve(options.baseDir ?? process.cwd()),
    includePolicy: { enabled: true, allowParentTraversal: false, ...options.includePolicy },
    includeResolver: options.includeResolver,
    includeStack: [],
    maxLoopIterations: sandbox.maxLoopIterations,
    maxFunctionCallDepth: sandbox.maxFunctionCallDepth,
    limits: sandbox,
    budget: { loopIterationsUsed: 0, callDepth: 0, steps: 0 },
  };
  let flow: Flow;
  try {
    flow = drive(evalItems(doc.items, ctx));
  } catch (error) {
    // Defense in depth: no program should reach this, but a host stack
    // overflow must never escape as a raw RangeError (scorium-spec §3).
    if (error instanceof RangeError && /call stack/i.test(error.message)) {
      throw new EvalError(
        `scorium::eval::call_depth_exceeded: evaluation nested too deeply for the host stack (limit ${ctx.maxFunctionCallDepth})`,
      );
    }
    throw error;
  }
  if (flow.kind === "return") {
    throw new EvalError("scorium::eval::return_outside_function: `return` is only valid inside a Scorium function", {
      source: ctx.source,
      span: flow.span ?? { start: 0, end: 1 },
    });
  }
  return ctx.sink;
}

/** Runs `items` in order, inside `scope` when given (pushed before, popped after). */
function* evalItems(items: Item[], ctx: EvalCtx, scope?: Frame): Task<Flow> {
  if (scope) ctx.locals.push(scope);
  try {
    for (const item of items) {
      // Most items run no function at all; only the others need a task of their own.
      const flow = evalSimpleItem(item, ctx) ?? ((yield evalItem(item, ctx)) as Flow);
      if (flow.kind === "return") return flow;
    }
    return NORMAL;
  } finally {
    if (scope) ctx.locals.pop();
  }
}

/**
 * Runs `body` with a fresh, popped-after block scope (node bodies, if/while
 * bodies) -- so a `local` declared inside doesn't leak to siblings evaluated
 * afterward. Needs no task of its own when the body runs no function; use
 * with `yield*`.
 */
function* evalBlock(body: Item[], ctx: EvalCtx): Task<Flow> {
  const scope: Frame = new Map();
  return runSimpleBody(body, ctx, scope) ?? ((yield evalItems(body, ctx, scope)) as Flow);
}

/** Whether `item` is a binding, definition or `return` whose expression runs no function. */
function isSimpleItem(item: Item): boolean {
  switch (item.type) {
    case "vardef":
    case "local":
    case "leaf":
      return !hasCall(item.value);
    case "return":
      return item.value === null || !hasCall(item.value);
    case "fndef":
      return true;
    default:
      return false;
  }
}

/** Evaluates a simple item (see `isSimpleItem`) directly, returning null (having done nothing) for any other item. */
function evalSimpleItem(item: Item, ctx: EvalCtx): Flow | null {
  if (!isSimpleItem(item)) return null;
  try {
    switch (item.type) {
      case "vardef":
        ctx.atVars.set(item.name, evalExpr(item.value, ctx));
        break;
      case "local":
        currentFrame(ctx).set(item.name, { value: evalExpr(item.value, ctx), reassignable: true });
        break;
      case "leaf":
        emitLeaf(item.key, evalExpr(item.value, ctx), item.span, ctx);
        break;
      case "fndef":
        ctx.functions.set(item.name, { def: item, source: ctx.source });
        break;
      case "return":
        return { kind: "return", value: item.value ? evalExpr(item.value, ctx) : NIL, span: item.span };
    }
  } catch (error) {
    if (error instanceof ScoriumError && item.span) error.attachContext({ source: ctx.source, span: item.span });
    throw error;
  }
  return NORMAL;
}

const SIMPLE_BODY = new WeakMap<Item[], boolean>();

/** Runs a body whose items all run no function (see `evalSimpleItem`) without a task, inside `scope`; null when the body needs a task. */
function runSimpleBody(items: Item[], ctx: EvalCtx, scope: Frame): Flow | null {
  let simple = SIMPLE_BODY.get(items);
  if (simple === undefined) {
    simple = items.every(isSimpleItem);
    SIMPLE_BODY.set(items, simple);
  }
  if (!simple) return null;
  ctx.locals.push(scope);
  try {
    for (const item of items) {
      const flow = evalSimpleItem(item, ctx)!;
      if (flow.kind === "return") return flow;
    }
  } finally {
    ctx.locals.pop();
  }
  return NORMAL;
}

/** A leaf item: reassigns a `local` in reach (scorium-spec §1), or emits the leaf. */
function emitLeaf(key: string, value: Value, span: SourceSpan | undefined, ctx: EvalCtx): void {
  if (!setLocalIfExists(ctx, key, value)) ctx.sink.push({ kind: "leaf", key, value, span });
}

function currentFrame(ctx: EvalCtx): Frame {
  return ctx.locals[ctx.locals.length - 1]!;
}

function resolveLocal(ctx: EvalCtx, name: string): Value | undefined {
  for (let idx = ctx.locals.length - 1; idx >= 0; idx--) {
    const binding = ctx.locals[idx]!.get(name);
    if (binding) return binding.value;
  }
  return undefined;
}

/** §1 resolution step 3: a leaf emitted earlier in the *same* body (ctx.sink is swapped per node body, so this never reaches into an enclosing/ancestor body). Most recent match wins if a key repeats. */
function resolveSiblingLeaf(ctx: EvalCtx, name: string): Value | undefined {
  for (let idx = ctx.sink.length - 1; idx >= 0; idx--) {
    const entry = ctx.sink[idx]!;
    if (entry.kind === "leaf" && entry.key === name) return entry.value;
  }
  return undefined;
}

/** Whether `name` resolves to anything bindable (steps 1-4 of §1). Used to decide the uncalled-member fallback-to-string rule. */
function isBound(ctx: EvalCtx, name: string): boolean {
  return (
    resolveLocal(ctx, name) !== undefined ||
    ctx.atVars.get(name) !== undefined ||
    resolveSiblingLeaf(ctx, name) !== undefined ||
    ctx.hostValues.get(name) !== undefined
  );
}

/**
 * §1's leaf-reassignment rule: only a `local` binding is updated in place;
 * a param/loop-var binding of the same name is NOT reassigned (the leaf
 * still emits). Stops at the first (innermost) match either way --
 * lexical shadowing. Inside a node body only frames opened within that
 * body are searched, so `server { port = port }` emits a `port` leaf even
 * when an outer `local port` exists.
 */
function setLocalIfExists(ctx: EvalCtx, name: string, value: Value): boolean {
  const boundary = ctx.nodeBoundaries[ctx.nodeBoundaries.length - 1] ?? 0;
  for (let idx = ctx.locals.length - 1; idx >= boundary; idx--) {
    const binding = ctx.locals[idx]!.get(name);
    if (binding) {
      if (!binding.reassignable) return false;
      binding.value = value;
      return true;
    }
  }
  return false;
}

function* evalItem(item: Item, ctx: EvalCtx): Task<Flow> {
  try {
    return yield* evalItemInner(item, ctx);
  } catch (error) {
    if (error instanceof ScoriumError && item.span) {
      error.attachContext({ source: ctx.source, span: item.span });
    }
    throw error;
  }
}

function* evalItemInner(item: Item, ctx: EvalCtx): Task<Flow> {
  switch (item.type) {
    case "vardef":
      ctx.atVars.set(item.name, quick(item.value, ctx) ?? ((yield evalExprTask(item.value, ctx)) as Value));
      return NORMAL;
    case "local": {
      const value = quick(item.value, ctx) ?? ((yield evalExprTask(item.value, ctx)) as Value);
      currentFrame(ctx).set(item.name, { value, reassignable: true });
      return NORMAL;
    }
    case "leaf": {
      emitLeaf(item.key, quick(item.value, ctx) ?? ((yield evalExprTask(item.value, ctx)) as Value), item.span, ctx);
      return NORMAL;
    }
    case "node": {
      const header = item.header === null ? null : item.header.text;
      const children: Entry[] = [];
      ctx.nodeBoundaries.push(ctx.locals.length);
      let flow: Flow;
      try {
        flow = yield* evalBlock(item.body, { ...ctx, sink: children });
      } finally {
        ctx.nodeBoundaries.pop();
      }
      if (flow.kind === "return") return flow;
      ctx.sink.push({ kind: "node", name: item.name, header, children, span: item.span });
      return NORMAL;
    }
    case "fndef":
      ctx.functions.set(item.name, { def: item, source: ctx.source });
      return NORMAL;
    case "script":
      // Explicit-error requirement (scorium-spec §1/§5): a build that
      // doesn't embed Lua must raise a clear diagnostic on script{},
      // never silently skip it or treat the body as a no-op.
      throw new EvalError("scorium::eval::script_error: script {} execution is not implemented in scorium-js (no Lua VM embedded; see scorium-spec §7, still unapproved)");
    case "include": {
      const pathVal = quick(item.path, ctx) ?? ((yield evalExprTask(item.path, ctx)) as Value);
      if (pathVal.kind !== "string") {
        throw new EvalError(`scorium::eval::type_error: an include path must be a string, found ${pathVal.kind}`);
      }
      return (yield execInclude(pathVal.value, ctx, item.span)) as Flow;
    }
    case "exprstmt":
      yield execCallStmt(item.expr, item.span, ctx);
      return NORMAL;
    case "if": {
      for (const branch of [{ cond: item.cond, body: item.thenBody }, ...item.elifs]) {
        const cond = quick(branch.cond, ctx) ?? ((yield evalExprTask(branch.cond, ctx)) as Value);
        if (isTruthy(cond)) return yield* evalBlock(branch.body, ctx);
      }
      if (item.elseBody) return yield* evalBlock(item.elseBody, ctx);
      return NORMAL;
    }
    case "for": {
      const start = quick(item.start, ctx) ?? ((yield evalExprTask(item.start, ctx)) as Value);
      const stop = quick(item.stop, ctx) ?? ((yield evalExprTask(item.stop, ctx)) as Value);
      const step: Value = item.step
        ? quick(item.step, ctx) ?? ((yield evalExprTask(item.step, ctx)) as Value)
        : { kind: "int", value: 1n };
      if (start.kind === "int" && stop.kind === "int" && step.kind === "int") {
        return yield* execIntFor(item.varName, start.value, stop.value, step.value, item.body, ctx);
      }
      const startN = requireNumber(start);
      const stopN = requireNumber(stop);
      const stepN = requireNumber(step);
      if (stepN === 0) throw new EvalError("scorium::eval::type_error: a `for` step of 0 is invalid");
      for (let i = startN; stepN > 0 ? i <= stopN : i >= stopN; i += stepN) {
        checkLoopBudget(ctx);
        const loopVal: Value = Number.isInteger(i) && i >= I64_MIN_AS_F64 && i < I64_MAX_PLUS_ONE_AS_F64
          ? makeInt(BigInt(i))
          : { kind: "float", value: i };
        const scope: Frame = new Map([[item.varName, { value: loopVal, reassignable: false }]]);
        const flow = runSimpleBody(item.body, ctx, scope) ?? ((yield evalItems(item.body, ctx, scope)) as Flow);
        if (flow.kind === "return") return flow;
      }
      return NORMAL;
    }
    case "while": {
      while (isTruthy(quick(item.cond, ctx) ?? ((yield evalExprTask(item.cond, ctx)) as Value))) {
        checkLoopBudget(ctx);
        const flow = yield* evalBlock(item.body, ctx);
        if (flow.kind === "return") return flow;
      }
      return NORMAL;
    }
    case "return": {
      const value = item.value ? quick(item.value, ctx) ?? ((yield evalExprTask(item.value, ctx)) as Value) : NIL;
      return { kind: "return", value, span: item.span };
    }
  }
}

/**
 * An all-Int `for` loop (scorium-spec §3): exact `bigint` stepping, never
 * through a float, so values above 2^53 are visited exactly. The loop ends
 * when the next value would leave the i64 range instead of overflowing.
 */
function* execIntFor(varName: string, start: bigint, stop: bigint, step: bigint, body: Item[], ctx: EvalCtx): Task<Flow> {
  if (step === 0n) throw new EvalError("scorium::eval::type_error: a `for` step of 0 is invalid");
  for (let i = start; step > 0n ? i <= stop : i >= stop; ) {
    checkLoopBudget(ctx);
    const scope: Frame = new Map([[varName, { value: { kind: "int", value: i }, reassignable: false }]]);
    const flow = runSimpleBody(body, ctx, scope) ?? ((yield evalItems(body, ctx, scope)) as Flow);
    if (flow.kind === "return") return flow;
    const next = i + step;
    if (next > I64_MAX || next < I64_MIN) break;
    i = next;
  }
  return NORMAL;
}

/**
 * A standalone call statement (always a `Call` expression -- the parser
 * doesn't accept any other shape at statement position). Matches
 * scorium-rust's `exec_call_stmt`: a call to a *host* function (not a
 * Scorium `fn`) emits a `hostCall` entry recording its name, arguments,
 * and result; anything else (a Scorium `fn` call, whose body already
 * emits its own entries) is just evaluated for its side effect.
 */
function* execCallStmt(expr: Expr, span: SourceSpan | undefined, ctx: EvalCtx): Task<void> {
  if (expr.type === "call" && expr.callee.type === "ident" && !ctx.functions.has(expr.callee.name)) {
    const hostFn = ctx.hostFunctions.get(expr.callee.name);
    if (hostFn) {
      const args = quickArgs(expr.args, ctx) ?? ((yield evalArgs(expr.args, ctx)) as Value[]);
      const result = callHost(expr.callee.name, hostFn, args, ctx);
      ctx.sink.push({ kind: "hostCall", name: expr.callee.name, args, result, span });
      return;
    }
  }
  yield evalExprTask(expr, ctx); // side effect only: any entries the callee's body produces land in ctx.sink
}

/** Call arguments that run no function, evaluated directly; undefined when one needs a task. */
function quickArgs(argExprs: Expr[], ctx: EvalCtx): Value[] | undefined {
  return argExprs.some(hasCall) ? undefined : argExprs.map((arg) => evalExpr(arg, ctx));
}

/** Evaluates call arguments left to right. */
function* evalArgs(argExprs: Expr[], ctx: EvalCtx): Task<Value[]> {
  const values: Value[] = [];
  for (const arg of argExprs) values.push(quick(arg, ctx) ?? ((yield evalExprTask(arg, ctx)) as Value));
  return values;
}

/**
 * Path containment (scorium-spec §6). An absolute path is always denied;
 * a textual `..` is denied unless the host allows parent traversal. Then,
 * whatever the traversal setting, the canonical target (all symlinks
 * resolved) must lie inside the canonical include root, which is fixed
 * for the whole evaluation. A target that does not exist yet is checked
 * through its nearest existing ancestor, so a missing file inside the root
 * still fails later as `include_io`. Any other canonicalization failure
 * denies the include (fail closed).
 */
function checkIncludePath(pathStr: string, ctx: EvalCtx): string {
  if (!ctx.includePolicy.enabled) {
    throw new EvalError("scorium::eval::includes_disabled: `include` is disabled by the host application");
  }
  const denied = (why: string) =>
    new EvalError(`scorium::eval::include_path_denied: include path \`${pathStr}\` ${why}`);
  if (isAbsolute(pathStr)) throw denied("is absolute; include paths must be relative");
  const hasParentTraversal = pathStr.split(/[\\/]/).includes("..");
  if (!ctx.includePolicy.allowParentTraversal && hasParentTraversal) {
    throw denied("is not allowed by the host's path policy");
  }
  const resolved = resolve(ctx.baseDir, pathStr);
  let canonicalRoot: string;
  let canonicalTarget: string;
  try {
    canonicalRoot = realpathSync(ctx.includeRoot);
    canonicalTarget = canonicalOrNearestAncestor(resolved);
  } catch {
    throw denied("could not be checked against the include root");
  }
  if (!isWithin(canonicalTarget, canonicalRoot)) throw denied("escapes the include root");
  return resolved;
}

/** The canonical path of `path`, or of its nearest existing ancestor when it (or a parent directory) does not exist. */
function canonicalOrNearestAncestor(path: string): string {
  let current = path;
  for (;;) {
    try {
      return realpathSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const parent = dirname(current);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === current) throw err;
      current = parent;
    }
  }
}

/** Whole-component containment: `/srv/app2` is not inside `/srv/app`; a root of `/` contains everything. */
function isWithin(child: string, root: string): boolean {
  if (child === root) return true;
  return child.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** `include_parse`, located at the syntax error inside the included file (tooling contract: a diagnostic's source is the file where the problem originated). */
function includeParseError(pathStr: string, err: unknown, source: SourceFile): EvalError {
  const error = new EvalError(`scorium::eval::include_parse: include \`${pathStr}\` failed to parse: ${(err as Error).message}`);
  if (err instanceof ScoriumError && err.span) error.attachContext({ source, span: err.span });
  return error;
}

function* execIncludeViaResolver(resolver: IncludeResolver, pathStr: string, ctx: EvalCtx, span?: SourceSpan): Task<Flow> {
  if (!ctx.includePolicy.enabled) {
    throw new EvalError("scorium::eval::includes_disabled: `include` is disabled by the host application");
  }
  let resolved: ResolvedInclude;
  try {
    resolved = resolver.resolve(ctx.baseDir, pathStr);
  } catch {
    throw new EvalError(`scorium::eval::include_path_denied: include path \`${pathStr}\` was denied by the host resolver`);
  }
  if (ctx.includeStack.includes(resolved.key)) {
    const chain = [...ctx.includeStack, resolved.key].join(" -> ");
    throw new EvalError(`scorium::eval::include_cycle: include cycle detected: ${chain}`);
  }
  let content: string;
  try {
    content = resolver.load(resolved.key);
  } catch (err) {
    throw new EvalError(`scorium::eval::include_io: failed to read include \`${pathStr}\`: ${(err as Error).message}`);
  }
  let includedDoc: Document;
  try {
    includedDoc = parse(content, { sourceName: resolved.key, maxNestingDepth: ctx.limits.maxNestingDepth });
  } catch (err) {
    throw includeParseError(pathStr, err, { name: resolved.key, text: content });
  }
  ctx.sink.push({ kind: "include", path: pathStr, span });
  const childCtx: EvalCtx = {
    ...ctx,
    source: includedDoc.source ?? { name: resolved.key, text: content },
    baseDir: resolved.base,
    includeStack: [...ctx.includeStack, resolved.key],
  };
  return (yield evalItems(includedDoc.items, childCtx)) as Flow;
}

function* execInclude(pathStr: string, ctx: EvalCtx, span?: SourceSpan): Task<Flow> {
  if (ctx.includeResolver) {
    return yield* execIncludeViaResolver(ctx.includeResolver, pathStr, ctx, span);
  }
  const resolved = checkIncludePath(pathStr, ctx);
  // Diagnostics name the file the way the user did (relative to the entry's directory when that was
  // relative), not by its absolute path, as scorium-rs does. `resolved` is the absolute path for I/O.
  const displayPath = join(ctx.baseDir, pathStr);
  let canonical: string;
  try {
    canonical = realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  if (ctx.includeStack.includes(canonical)) {
    const chain = [...ctx.includeStack, canonical].join(" -> ");
    throw new EvalError(`scorium::eval::include_cycle: include cycle detected: ${chain}`);
  }
  let content: string;
  try {
    content = readFileSync(resolved, "utf8");
  } catch (err) {
    throw new EvalError(`scorium::eval::include_io: failed to read include \`${pathStr}\`: ${(err as Error).message}`);
  }
  let includedDoc: Document;
  try {
    includedDoc = parse(content, { sourceName: displayPath, maxNestingDepth: ctx.limits.maxNestingDepth });
  } catch (err) {
    throw includeParseError(pathStr, err, { name: displayPath, text: content });
  }
  ctx.sink.push({ kind: "include", path: pathStr, span });
  const childCtx: EvalCtx = {
    ...ctx,
    source: includedDoc.source ?? { name: displayPath, text: content },
    baseDir: dirname(displayPath),
    includeStack: [...ctx.includeStack, canonical],
  };
  // Shares sink/variables/functions by reference and propagates `return`
  // through an include reached from a Scorium function.
  return (yield evalItems(includedDoc.items, childCtx)) as Flow;
}

/** Total for/while iterations allowed across one whole evaluation (scorium-spec §3), not per-loop. */
function checkLoopBudget(ctx: EvalCtx): void {
  ctx.budget.loopIterationsUsed++;
  if (ctx.budget.loopIterationsUsed > ctx.maxLoopIterations) {
    throw new EvalError(
      `scorium::eval::loop_budget_exceeded: loop budget exceeded (${ctx.maxLoopIterations} iterations); this program may not terminate`,
    );
  }
  checkStep(ctx);
}

/** One evaluation step (scorium-spec §3): a loop iteration or a Scorium/host function call. `N` steps are allowed; step `N + 1` fails. */
function checkStep(ctx: EvalCtx): void {
  ctx.budget.steps++;
  if (ctx.budget.steps > ctx.limits.maxEvalSteps) {
    throw new EvalError(
      `scorium::eval::step_budget_exceeded: evaluation step budget exceeded (${ctx.limits.maxEvalSteps} loop iterations and function calls)`,
    );
  }
}

/** Enforces the string and list size limits on a value produced during evaluation, including inside a host function's list result. */
function checkSize(value: Value, ctx: EvalCtx): Value {
  if (value.kind === "string") {
    const max = ctx.limits.maxStringBytes;
    // UTF-8 needs at most 3 bytes per UTF-16 unit, so short strings skip the byte count.
    if (value.value.length * 3 > max && Buffer.byteLength(value.value, "utf8") > max) {
      throw new EvalError(`scorium::eval::string_size_exceeded: a string value is longer than ${max} UTF-8 bytes`);
    }
  } else if (value.kind === "list") {
    if (value.value.length > ctx.limits.maxListItems) {
      throw new EvalError(`scorium::eval::list_size_exceeded: a list value has more than ${ctx.limits.maxListItems} items`);
    }
  }
  return value;
}

/** `checkSize` over a whole host-supplied value tree (host results are not built through `evalExpr`). */
function checkSizeDeep(value: Value, ctx: EvalCtx): Value {
  checkSize(value, ctx);
  if (value.kind === "list") for (const item of value.value) checkSizeDeep(item, ctx);
  return value;
}

function requireNumber(v: Value): number {
  if (v.kind === "int") return Number(v.value);
  if (v.kind === "float") return v.value;
  throw new EvalError(`scorium::eval::type_error: expected a number, found ${v.kind}`);
}

function evalExpr(expr: Expr, ctx: EvalCtx): Value {
  switch (expr.type) {
    case "int":
      return makeInt(expr.value);
    case "float":
      return { kind: "float", value: expr.value };
    case "bool":
      return { kind: "bool", value: expr.value };
    case "nil":
      return NIL;
    case "str":
      if (expr.lit.kind === "quoted") return checkSize({ kind: "string", value: expr.lit.text }, ctx);
      return checkSize({ kind: "string", value: evalBareParts(expr.lit.parts, ctx) }, ctx);
    case "color":
      return parseColor(expr.hex);
    case "duration":
      if (expr.unit !== "ms" && expr.unit !== "s" && expr.unit !== "m") {
        throw new EvalError(`scorium::eval::type_error: unknown duration unit ${expr.unit}`);
      }
      return { kind: "duration", amount: expr.amount, unit: expr.unit };
    case "list":
      if (expr.items.length > ctx.limits.maxListItems) checkSize({ kind: "list", value: new Array(expr.items.length) }, ctx);
      return { kind: "list", value: expr.items.map((e) => evalExpr(e, ctx)) };
    case "ident": {
      // §1 resolution, all five steps: local/param/loop-var,
      // @-variable, sibling leaf, host value, fallback to a literal
      // string.
      const local = resolveLocal(ctx, expr.name);
      if (local !== undefined) return local;
      const at = ctx.atVars.get(expr.name);
      if (at !== undefined) return at;
      const sibling = resolveSiblingLeaf(ctx, expr.name);
      if (sibling !== undefined) return sibling;
      const host = ctx.hostValues.get(expr.name);
      if (host !== undefined) return host;
      return checkSize({ kind: "string", value: expr.name }, ctx);
    }
    case "unary":
      return evalUnary(expr.op, evalExpr(expr.operand, ctx));
    case "binary":
      return evalBinary(expr.op, expr.left, expr.right, ctx);
    case "member":
      return evalMember(expr.base, expr.field, ctx);
    case "call":
      return drive(evalCall(expr.callee, expr.args, ctx));
  }
}

/** `evalExpr` for an expression that contains a call: every sub-expression that can run a function is its own task. */
function* evalExprTask(expr: Expr, ctx: EvalCtx): Task<Value> {
  if (!hasCall(expr)) return evalExpr(expr, ctx);
  switch (expr.type) {
    case "list": {
      if (expr.items.length > ctx.limits.maxListItems) checkSize({ kind: "list", value: new Array(expr.items.length) }, ctx);
      return { kind: "list", value: (yield evalArgs(expr.items, ctx)) as Value[] };
    }
    case "unary":
      return evalUnary(expr.op, (yield evalExprTask(expr.operand, ctx)) as Value);
    case "binary": {
      const l = quick(expr.left, ctx) ?? ((yield evalExprTask(expr.left, ctx)) as Value);
      if (expr.op === "and" && !isTruthy(l)) return l;
      if (expr.op === "or" && isTruthy(l)) return l;
      const r = quick(expr.right, ctx) ?? ((yield evalExprTask(expr.right, ctx)) as Value);
      return expr.op === "and" || expr.op === "or" ? r : binaryValues(expr.op, l, r);
    }
    case "member": {
      // A base containing a call is never a bare identifier, so this is always the no-field error.
      const baseVal = (yield evalExprTask(expr.base, ctx)) as Value;
      throw noFieldError(baseVal, expr.field);
    }
    case "call":
      return yield* evalCall(expr.callee, expr.args, ctx);
    default:
      return evalExpr(expr, ctx);
  }
}

/**
 * `base.field`, uncalled. §1: if `base` isn't a real binding, the whole
 * `base.field` was always just a literal string (this is how dotted
 * bare strings like `cert.pem` work). If `base` *is* a real binding,
 * bare field access still isn't supported -- only a call
 * (`.field(...)`) is; see evalCall's member-callee branch.
 */
function evalMember(base: Expr, field: string, ctx: EvalCtx): Value {
  // The whole dotted word is the literal string (scorium-spec §3), however
  // many dots it has: `a.b.c`, and `$name.scor` after interpolation.
  const fields = [field];
  let root = base;
  while (root.type === "member") {
    fields.unshift(root.field);
    root = root.base;
  }
  if (root.type === "ident" && !isBound(ctx, root.name)) {
    return checkSize({ kind: "string", value: `${root.name}.${fields.join(".")}` }, ctx);
  }
  if (root.type === "str" && root.lit.kind === "bare") {
    return checkSize({ kind: "string", value: `${evalBareParts(root.lit.parts, ctx)}.${fields.join(".")}` }, ctx);
  }
  throw noFieldError(evalExpr(base, ctx), field);
}

function noFieldError(baseVal: Value, field: string): EvalError {
  return new EvalError(
    `scorium::eval::type_error: ${baseVal.kind} has no field \`${field}\` (only method calls like \`.${field}(...)\` are supported)`,
  );
}

function* evalCall(callee: Expr, argExprs: Expr[], ctx: EvalCtx): Task<Value> {
  if (callee.type === "member") {
    const baseVal = quick(callee.base, ctx) ?? ((yield evalExprTask(callee.base, ctx)) as Value);
    const argValues = quickArgs(argExprs, ctx) ?? ((yield evalArgs(argExprs, ctx)) as Value[]);
    return callMethod(baseVal, callee.field, argValues);
  }
  if (callee.type !== "ident") {
    throw new EvalError("scorium::eval::type_error: this expression is not callable");
  }
  const defined = ctx.functions.get(callee.name);
  if (!defined) {
    // A Scorium `fn` of the same name takes priority over a host
    // function -- matches scorium-rust checking its own `functions`
    // map first, falling back to the host registry.
    const hostFn = ctx.hostFunctions.get(callee.name);
    if (hostFn) {
      return callHost(callee.name, hostFn, quickArgs(argExprs, ctx) ?? ((yield evalArgs(argExprs, ctx)) as Value[]), ctx);
    }
    throw new EvalError(`scorium::eval::unknown_function: unknown function \`${callee.name}\``);
  }
  const fn = defined.def;
  const argValues = quickArgs(argExprs, ctx) ?? ((yield evalArgs(argExprs, ctx)) as Value[]);
  const frame: Frame = new Map();
  fn.params.forEach((p, i) => frame.set(p, { value: argValues[i] ?? NIL, reassignable: false }));

  checkStep(ctx);
  ctx.budget.callDepth++;
  if (ctx.budget.callDepth > ctx.maxFunctionCallDepth) {
    throw new EvalError(
      `scorium::eval::call_depth_exceeded: function call depth exceeded (${ctx.maxFunctionCallDepth}); this function may recurse forever`,
    );
  }
  ctx.locals.push(frame);
  try {
    // entries the body produces land in the caller's current ctx.sink, same as a for/while body would;
    // errors inside the body point at the file the fn was defined in
    const flow = (yield evalItems(fn.body, defined.source === ctx.source ? ctx : { ...ctx, source: defined.source })) as Flow;
    return flow.kind === "return" ? flow.value : NIL;
  } finally {
    ctx.locals.pop();
    ctx.budget.callDepth--;
  }
}

/**
 * Calls a host function. A throw becomes `scorium::eval::type_error`
 * (scorium-rs's `Result<Value, String>` contract), and so does a result
 * of `null` or `undefined` (scorium-spec §6): a host function must return
 * a Scorium value, `{ kind: "nil" }` included.
 */
function callHost(name: string, hostFn: HostFunction, args: Value[], ctx: EvalCtx): Value {
  checkStep(ctx);
  let result: Value | null | undefined;
  try {
    result = hostFn(args);
  } catch (err) {
    throw new EvalError(`scorium::eval::type_error: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (result === null || result === undefined) {
    throw new EvalError(`scorium::eval::type_error: host function \`${name}\` returned ${String(result)}, not a Scorium value`);
  }
  return checkSizeDeep(result, ctx);
}

const COLOR_METHODS = new Set(["darken", "lighten", "alpha"]);

/** Color's three methods (scorium-spec §2) -- the only value type with methods. */
function callMethod(base: Value, field: string, args: Value[]): Value {
  if (base.kind !== "color") {
    throw new EvalError(`scorium::eval::type_error: ${base.kind} has no method \`${field}\``);
  }
  if (!COLOR_METHODS.has(field)) {
    throw new EvalError(`scorium::eval::type_error: color has no method \`${field}\``);
  }
  if (args.length !== 1) {
    throw new EvalError(`scorium::eval::type_error: color.${field}() expects exactly one numeric argument`);
  }
  const amount = numberOf(args[0]!);
  if (amount === undefined) {
    throw new EvalError(`scorium::eval::type_error: color.${field}() expects a number, found ${args[0]!.kind}`);
  }
  // A NaN amount counts as 0, as in scorium-rs (it would otherwise survive
  // the clamp and turn every channel into NaN).
  const clamped = Number.isNaN(amount) ? 0 : Math.min(1, Math.max(0, amount));
  const round = (n: number) => Math.round(n);
  if (field === "darken") {
    const scale = 1 - clamped;
    return { kind: "color", r: round(base.r * scale), g: round(base.g * scale), b: round(base.b * scale), a: base.a };
  }
  if (field === "lighten") {
    const mix = (c: number) => round(c + (255 - c) * clamped);
    return { kind: "color", r: mix(base.r), g: mix(base.g), b: mix(base.b), a: base.a };
  }
  // alpha
  return { kind: "color", r: base.r, g: base.g, b: base.b, a: round(clamped * 255) };
}

function evalBareParts(parts: Array<{ kind: "lit"; text: string } | { kind: "interp"; name: string }>, ctx: EvalCtx): string {
  let out = "";
  for (const part of parts) {
    if (part.kind === "lit") {
      out += part.text;
      continue;
    }
    // Locals, then `@`-variables, then host values (scorium-rs's scope lookup); no sibling leaves and no fallback.
    const bound = resolveLocal(ctx, part.name) ?? ctx.atVars.get(part.name) ?? ctx.hostValues.get(part.name);
    if (bound === undefined) {
      throw new EvalError(`scorium::eval::undefined_interpolation: \`$${part.name}\` is not defined; define it first with \`@${part.name} = value\``);
    }
    out += displayValue(bound);
  }
  return out;
}

function displayValue(v: Value): string {
  switch (v.kind) {
    case "int":
      return v.value.toString();
    case "float":
      return formatFloatPlain(v.value);
    case "bool":
      return String(v.value);
    case "nil":
      return "nil";
    case "string":
      return v.value;
    case "color":
      return v.a !== 255 ? `#${hex(v.r)}${hex(v.g)}${hex(v.b)}${hex(v.a)}` : `#${hex(v.r)}${hex(v.g)}${hex(v.b)}`;
    case "duration":
      return durationToString(v);
    case "list":
      return `[${v.value.map(displayValue).join(", ")}]`;
  }
}
function hex(n: number): string {
  return n.toString(16).toUpperCase().padStart(2, "0");
}

function parseColor(hexDigits: string): Value {
  const byte = (s: string) => parseInt(s, 16);
  const r = byte(hexDigits.slice(0, 2));
  const g = byte(hexDigits.slice(2, 4));
  const b = byte(hexDigits.slice(4, 6));
  const a = hexDigits.length === 8 ? byte(hexDigits.slice(6, 8)) : 255;
  return { kind: "color", r, g, b, a };
}

function isTruthy(v: Value): boolean {
  return !(v.kind === "nil" || (v.kind === "bool" && v.value === false));
}

function evalUnary(op: UnOp, v: Value): Value {
  if (op === "not") return { kind: "bool", value: !isTruthy(v) };
  if (v.kind === "int") return makeInt(-v.value);
  if (v.kind === "float") return { kind: "float", value: -v.value };
  throw new EvalError(`scorium::eval::type_error: cannot negate a ${v.kind}`);
}

function evalBinary(op: BinOp, leftExpr: Expr, rightExpr: Expr, ctx: EvalCtx): Value {
  if (op === "and") {
    const l = evalExpr(leftExpr, ctx);
    return isTruthy(l) ? evalExpr(rightExpr, ctx) : l;
  }
  if (op === "or") {
    const l = evalExpr(leftExpr, ctx);
    return isTruthy(l) ? l : evalExpr(rightExpr, ctx);
  }
  return binaryValues(op, evalExpr(leftExpr, ctx), evalExpr(rightExpr, ctx));
}

/** A non-short-circuit binary operator applied to two evaluated operands. */
function binaryValues(op: Exclude<BinOp, "and" | "or">, l: Value, r: Value): Value {
  if (op === "eq" || op === "noteq") {
    const eq = valuesEqual(l, r);
    return { kind: "bool", value: op === "eq" ? eq : !eq };
  }
  if (op === "lt" || op === "gt" || op === "lte" || op === "gte") {
    return { kind: "bool", value: compare(op, l, r) };
  }
  return arith(op, l, r);
}

function numberOf(v: Value): number | undefined {
  if (v.kind === "int") return Number(v.value);
  if (v.kind === "float") return v.value;
  return undefined;
}

/** Exact Int/Float ordering (scorium-spec §2): never casts the integer to f64 first. Returns undefined for an incomparable pair (NaN). */
function compareIntFloat(i: bigint, f: number): number | undefined {
  if (Number.isNaN(f)) return undefined;
  if (f < I64_MIN_AS_F64) return 1;
  if (f >= I64_MAX_PLUS_ONE_AS_F64) return -1;
  const truncated = BigInt(Math.trunc(f));
  if (i === truncated) {
    const fract = f - Math.trunc(f);
    if (fract > 0) return -1;
    if (fract < 0) return 1;
    return 0;
  }
  return i < truncated ? -1 : 1;
}

function ordering(l: Value, r: Value): number | undefined | "incomparable" {
  if (l.kind === "int" && r.kind === "int") return l.value < r.value ? -1 : l.value > r.value ? 1 : 0;
  if (l.kind === "float" && r.kind === "float") {
    if (Number.isNaN(l.value) || Number.isNaN(r.value)) return undefined;
    return l.value < r.value ? -1 : l.value > r.value ? 1 : 0;
  }
  if (l.kind === "int" && r.kind === "float") return compareIntFloat(l.value, r.value);
  if (l.kind === "float" && r.kind === "int") {
    const o = compareIntFloat(r.value, l.value);
    return o === undefined ? undefined : -o;
  }
  if (l.kind === "string" && r.kind === "string") return compareCodePoints(l.value, r.value);
  return "incomparable";
}

/** Orders strings by Unicode code point (the same order as their UTF-8 bytes), never by UTF-16 code unit (scorium-spec §2). */
function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  if (j < b.length) return -1;
  return 0;
}

function compare(op: "lt" | "gt" | "lte" | "gte", l: Value, r: Value): boolean {
  const o = ordering(l, r);
  if (o === "incomparable") {
    throw new EvalError(`scorium::eval::type_error: cannot compare ${l.kind} and ${r.kind}`);
  }
  if (o === undefined) return false; // NaN: every ordered comparison is false
  if (op === "lt") return o < 0;
  if (op === "gt") return o > 0;
  if (op === "lte") return o <= 0;
  return o >= 0;
}

/** Runtime equality per scorium-spec §2: exact for Int/Float pairs, false for other mismatched-type pairs (not an error), NaN unequal to itself. */
function valuesEqual(l: Value, r: Value): boolean {
  if (l.kind === "int" && r.kind === "float") return compareIntFloat(l.value, r.value) === 0;
  if (l.kind === "float" && r.kind === "int") return compareIntFloat(r.value, l.value) === 0;
  if (l.kind !== r.kind) return false;
  switch (l.kind) {
    case "int":
      return l.value === (r as typeof l).value;
    case "float":
      return l.value === (r as typeof l).value;
    case "bool":
      return l.value === (r as typeof l).value;
    case "nil":
      return true;
    case "string":
      return l.value === (r as typeof l).value;
    case "color": {
      const rc = r as typeof l;
      return l.r === rc.r && l.g === rc.g && l.b === rc.b && l.a === rc.a;
    }
    case "duration": {
      const rd = r as typeof l;
      return l.amount === rd.amount && l.unit === rd.unit;
    }
    case "list": {
      const rl = (r as typeof l).value;
      return l.value.length === rl.length && l.value.every((v, i) => valuesEqual(v, rl[i]!));
    }
  }
}

function bigIntEuclidMod(a: bigint, b: bigint): bigint {
  let r = a % b;
  if (r < 0n) r += b < 0n ? -b : b;
  return r;
}
function numberEuclidMod(a: number, b: number): number {
  let r = a % b;
  if (r < 0) r += Math.abs(b);
  return r;
}

function arith(op: "add" | "sub" | "mul" | "div" | "mod", l: Value, r: Value): Value {
  if (l.kind === "int" && r.kind === "int") {
    switch (op) {
      case "add":
        return makeInt(l.value + r.value);
      case "sub":
        return makeInt(l.value - r.value);
      case "mul":
        return makeInt(l.value * r.value);
      case "mod":
        if (r.value === 0n) throw new EvalError("scorium::eval::division_by_zero");
        if (r.value === -1n) return makeInt(0n); // mirrors scorium-rust: avoids the i64::MIN / -1 overflow case
        return makeInt(bigIntEuclidMod(l.value, r.value));
      case "div":
        if (r.value === 0n) throw new EvalError("scorium::eval::division_by_zero");
        return { kind: "float", value: Number(l.value) / Number(r.value) };
    }
  }
  const ln = numberOf(l);
  const rn = numberOf(r);
  if (ln !== undefined && rn !== undefined) {
    switch (op) {
      case "add":
        return { kind: "float", value: ln + rn };
      case "sub":
        return { kind: "float", value: ln - rn };
      case "mul":
        return { kind: "float", value: ln * rn };
      case "div":
        if (rn === 0) throw new EvalError("scorium::eval::division_by_zero");
        return { kind: "float", value: ln / rn };
      case "mod":
        if (rn === 0) throw new EvalError("scorium::eval::division_by_zero");
        return { kind: "float", value: numberEuclidMod(ln, rn) };
    }
  }
  throw new EvalError(`scorium::eval::type_error: cannot apply arithmetic to ${l.kind} and ${r.kind}`);
}
