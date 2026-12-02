import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, type EvalOptions, type SandboxOptions } from "../src/eval.ts";
import { parse } from "../src/parser.ts";
import type { Value } from "../src/value.ts";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

function run(src: string, sandbox: Partial<SandboxOptions>, options: EvalOptions = {}) {
  return evaluate(parse(src, { maxNestingDepth: sandbox.maxNestingDepth }), { ...options, sandbox });
}

const nested = (open: string, close: string, n: number) => `x = ${open.repeat(n)}1${close.repeat(n)}`;

test("nesting depth counts parentheses, lists, unary and binary operands", () => {
  const depth = (src: string, max: number) => codeOf(() => parse(src, { maxNestingDepth: max }));
  assert.equal(depth(nested("(", ")", 8), 8), undefined);
  assert.equal(depth(nested("(", ")", 9), 8), "scorium::parse::nesting_too_deep");
  assert.equal(depth(nested("[", "]", 9), 8), "scorium::parse::nesting_too_deep");
  assert.equal(depth("x = - - - 1", 3), undefined);
  assert.equal(depth("x = - - - 1", 2), "scorium::parse::nesting_too_deep");
  assert.equal(depth("x = 1 + 2 + 3", 2), undefined);
  assert.equal(depth("x = 1 + 2 + 3", 1), "scorium::parse::nesting_too_deep");
  assert.equal(depth("x = f(g(1))", 2), undefined);
  assert.equal(depth("x = f(g(1))", 1), "scorium::parse::nesting_too_deep");
});

test("nesting depth counts bodies, and the default stops deep input before the host stack", () => {
  assert.equal(codeOf(() => parse("a {\n b {\n  c = 1\n }\n}", { maxNestingDepth: 2 })), undefined);
  assert.equal(codeOf(() => parse("a {\n b {\n  c {\n  }\n }\n}", { maxNestingDepth: 2 })), "scorium::parse::nesting_too_deep");
  assert.equal(codeOf(() => parse("if true then\n if true then\n  x = 1\n end\nend", { maxNestingDepth: 1 })), "scorium::parse::nesting_too_deep");
  assert.equal(codeOf(() => parse(nested("(", ")", 100_000))), "scorium::parse::nesting_too_deep");
  assert.equal(codeOf(() => parse("x = " + "1 + ".repeat(100_000) + "1")), "scorium::parse::nesting_too_deep");
  assert.equal(codeOf(() => parse(nested("(", ")", 256))), undefined);
});

test("included files are parsed with the configured nesting depth, starting again at 0", () => {
  const options: EvalOptions = {
    includeResolver: { resolve: (path) => ({ key: path, base: "" }), load: () => nested("(", ")", 5) },
  };
  const src = "a {\n    include \"deep.scor\"\n}";
  assert.equal(codeOf(() => run(src, { maxNestingDepth: 5 }, options)), undefined);
  // Any parse failure inside an included file surfaces as include_parse (§3), with the cause in the message.
  try {
    run(src, { maxNestingDepth: 4 }, options);
    assert.fail("expected an error");
  } catch (error) {
    assert.equal((error as { code?: string }).code, "scorium::eval::include_parse");
    assert.match((error as Error).message, /nesting_too_deep/);
  }
});

test("the step budget counts loop iterations and function calls", () => {
  const src = "fn f() {\n    return 1\n}\nfor i = 1, 3 do\n    x = f()\nend";
  assert.equal(codeOf(() => run(src, { maxEvalSteps: 6 })), undefined);
  assert.equal(codeOf(() => run(src, { maxEvalSteps: 5 })), "scorium::eval::step_budget_exceeded");
  const host: EvalOptions = { hostFunctions: { h: () => ({ kind: "nil" }) } };
  assert.equal(codeOf(() => run("a = h()\nb = h()", { maxEvalSteps: 2 }, host)), undefined);
  assert.equal(codeOf(() => run("a = h()\nb = h()", { maxEvalSteps: 1 }, host)), "scorium::eval::step_budget_exceeded");
  // Colour methods are not calls in this sense.
  assert.equal(codeOf(() => run("@c = #808080\nx = c.darken(0.1).lighten(0.1)", { maxEvalSteps: 1 })), undefined);
});

test("a string over the byte limit fails, counted in UTF-8 bytes", () => {
  assert.equal(codeOf(() => run('x = "abcd"', { maxStringBytes: 4 })), undefined);
  assert.equal(codeOf(() => run('x = "abcde"', { maxStringBytes: 4 })), "scorium::eval::string_size_exceeded");
  assert.equal(codeOf(() => run('x = "éé"', { maxStringBytes: 4 })), undefined);
  assert.equal(codeOf(() => run('x = "ééé"', { maxStringBytes: 4 })), "scorium::eval::string_size_exceeded");
  assert.equal(codeOf(() => run("@a = abc\nx = $a$a", { maxStringBytes: 5 })), "scorium::eval::string_size_exceeded");
  assert.equal(codeOf(() => run("x = abcdef", { maxStringBytes: 5 })), "scorium::eval::string_size_exceeded");
  const host: EvalOptions = { hostFunctions: { big: (): Value => ({ kind: "string", value: "x".repeat(10) }) } };
  assert.equal(codeOf(() => run("x = big()", { maxStringBytes: 9 }, host)), "scorium::eval::string_size_exceeded");
});

test("a list over the item limit fails; nested items do not add up", () => {
  assert.equal(codeOf(() => run("x = [1, 2, 3]", { maxListItems: 3 })), undefined);
  assert.equal(codeOf(() => run("x = [1, 2, 3, 4]", { maxListItems: 3 })), "scorium::eval::list_size_exceeded");
  assert.equal(codeOf(() => run("x = [[1, 2, 3], [1, 2, 3]]", { maxListItems: 3 })), undefined);
  const items = (n: number): Value => ({ kind: "list", value: Array.from({ length: n }, () => ({ kind: "nil" }) as Value) });
  const host: EvalOptions = { hostFunctions: { big: () => ({ kind: "list", value: [items(4)] }) } };
  assert.equal(codeOf(() => run("x = big()", { maxListItems: 3 }, host)), "scorium::eval::list_size_exceeded");
});

test("recursion within a large configured call depth does not overflow the host stack", () => {
  const src = (n: number) =>
    `fn f(n) {\n    if n == 0 then\n        return 0\n    end\n    return f(n - 1) + 1\n}\nx = f(${n})`;
  const [entry] = run(src(50_000), { maxFunctionCallDepth: 100_000 });
  assert.deepEqual(entry?.kind === "leaf" ? entry.value : null, { kind: "int", value: 50_000n });
  assert.equal(codeOf(() => run(src(300), { maxFunctionCallDepth: 256 })), "scorium::eval::call_depth_exceeded");
});

test("deep recursion through loops, nodes, lists and calls in arguments stays on the heap", () => {
  const src = [
    "fn f(n) {",
    "    if n == 0 then",
    "        return [0]",
    "    end",
    "    for i = 1, 1 do",
    "        local r = [f(n - 1), n]",
    "    end",
    "    n {",
    "        while false do",
    "        end",
    "    }",
    "    return [g(f(n - 1))]",
    "}",
    "fn g(v) {",
    "    return v",
    "}",
    "x = f(12)",
  ].join("\n");
  assert.equal(codeOf(() => run(src, { maxFunctionCallDepth: 100_000 })), undefined);
  const deep = "fn f(n) {\n    if n == 0 then\n        return 0\n    end\n    local r = [f(n - 1)]\n    return r\n}\nx = f(20000)";
  assert.equal(codeOf(() => run(deep, { maxFunctionCallDepth: 100_000 })), undefined);
});
