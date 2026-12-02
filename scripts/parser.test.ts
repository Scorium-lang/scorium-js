import assert from "node:assert/strict";
import test from "node:test";
import { evaluate } from "../src/eval.ts";
import { format } from "../src/format.ts";
import { parse } from "../src/parser.ts";
import type { Value } from "../src/value.ts";

function values(src: string): Array<Value | null> {
  return evaluate(parse(src)).map((e) => (e.kind === "leaf" ? e.value : null));
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

const int = (n: number): Value => ({ kind: "int", value: BigInt(n) });

test("comments inside expressions, lists and calls are skipped", () => {
  const src = [
    "fn f(a, b) {",
    "    return a + b",
    "}",
    "x = 1 + --[[ c ]] 2",
    "y = [1, -- c",
    "2]",
    "z = 1 --[[ c ]] + 2",
    "w = f(--[[ a ]] 1 --[[ b ]], 2)",
    "v = (--[[ a ]] 3 --[[ b ]])",
  ].join("\n");
  assert.deepEqual(values(src), [int(3), { kind: "list", value: [int(1), int(2)] }, int(3), int(3), int(3)]);
});

test("the formatter drops comments inside expressions but keeps item comments", () => {
  assert.equal(format(parse("x = 1 + --[[ c ]] 2\ny = [1, -- c\n2]\n")), "x = 1 + 2\ny = [1, 2]\n");
  assert.equal(format(parse("x = 1 -- tail\n# lead\ny = 2\n")), "x = 1 # tail\n# lead\ny = 2\n");
});

test("a # after a complete value is a comment, even before hex digits", () => {
  assert.deepEqual(values("x = 1 #ffffff"), [int(1)]);
  assert.equal(format(parse("x = 1 #ffffff\n")), "x = 1 # ffffff\n");
});

test("a bare return has no value, also before else, elseif, } and end", () => {
  const src = "fn f(a) {\n    if a then return else return 2 end\n}\nfn g() {\n    return\n}\nfn h() {\n    if true then\n        return\n    end\n}\nx = f(true)\ny = f(false)\nz = g()\nw = h()";
  assert.deepEqual(values(src), [{ kind: "nil" }, int(2), { kind: "nil" }, { kind: "nil" }]);
});

test("return never reads its value from the next line", () => {
  const doc = parse("fn f() {\n    return\n    g()\n}\n");
  const fn = doc.items[0]!;
  if (fn.type !== "fndef") throw new Error("expected fn");
  assert.deepEqual(fn.body.map((item) => item.type), ["return", "exprstmt"]);
  assert.equal(fn.body[0]!.type === "return" ? fn.body[0]!.value : undefined, null);
});

test("comparison operators are non-associative", () => {
  for (const src of ["x = 1 < 2 < 3", "x = a == b == c", "x = 1 ~= 2 ~= 3"]) {
    assert.equal(codeOf(() => parse(src)), "scorium::parse::unexpected_token", src);
  }
  assert.deepEqual(values("x = (1 < 2) == true"), [{ kind: "bool", value: true }]);
});

test("postfix chains work on any primary", () => {
  const src = "@c = #808080\na = c.darken(0.5).lighten(0.5)\nb = (c).darken(1)\nd = [1] == [1]\ne = [1] ~= nil";
  assert.deepEqual(values(src), [
    { kind: "color", r: 160, g: 160, b: 160, a: 255 },
    { kind: "color", r: 0, g: 0, b: 0, a: 255 },
    { kind: "bool", value: true },
    { kind: "bool", value: true },
  ]);
});

test("one item per line, but one-line bodies are fine", () => {
  assert.equal(codeOf(() => parse("a = 1 b = 2")), "scorium::parse::unexpected_token");
  assert.equal(codeOf(() => parse("f() f()")), "scorium::parse::unexpected_token");
  assert.deepEqual(values("if true then x = 1 end"), [int(1)]);
  const [node] = evaluate(parse("n { x = 1 }"));
  assert.equal(node?.kind === "node" ? node.children.length : -1, 1);
});

test("$name takes the longest identifier, dashes included", () => {
  assert.deepEqual(values("@a-b = 5\nx = $a-b"), [{ kind: "string", value: "5" }]);
  assert.deepEqual(values("@mod = M\nx = $mod+Return"), [{ kind: "string", value: "M+Return" }]);
  assert.equal(codeOf(() => evaluate(parse("@a = 1\nx = $a-b"))), "scorium::eval::undefined_interpolation");
});
