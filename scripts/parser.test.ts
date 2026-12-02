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
