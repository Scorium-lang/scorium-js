import assert from "node:assert/strict";
import test from "node:test";
import { evaluate } from "../src/eval.ts";
import { format } from "../src/format.ts";
import { parse } from "../src/parser.ts";

function fmt(src: string): string {
  return format(parse(src));
}

/** Formatting must be stable and must not change what the document evaluates to. */
function assertStable(src: string, want: string): void {
  const once = fmt(src);
  assert.equal(once, want);
  assert.equal(fmt(once), once, "formatting is idempotent");
}

test("fmt spells floats in plain digits that re-parse as the same float", () => {
  assertStable("x = 100000000000000000000000.0\n", "x = 100000000000000000000000.0\n");
  assertStable("x = 0.0000001\n", "x = 0.0000001\n");
  assertStable("x = 1.50\n", "x = 1.5\n");
  assertStable("x = 2.0\n", "x = 2.0\n");
  const value = (src: string) => evaluate(parse(src)).map((e) => (e.kind === "leaf" ? e.value : null));
  for (const src of ["x = 100000000000000000000000.0", "x = 0.0000001", "x = 123456789.125"]) {
    assert.deepEqual(value(fmt(src)), value(src));
  }
});

test("fmt never clamps or exponent-formats duration amounts", () => {
  assertStable("a = 10000000000000000000ms\n", "a = 10000000000000000000ms\n");
  assertStable("a = 10000000000000000000000ms\n", "a = 10000000000000000000000ms\n");
  assertStable("a = 0.0000001s\n", "a = 0.0000001s\n");
  assertStable("a = 1.50s\n", "a = 1.5s\n");
  assertStable("a = 600ms\n", "a = 600ms\n");
});

test("fmt parenthesizes a unary operand that is itself unary", () => {
  assertStable("a = -(-1)\n", "a = -(-1)\n");
  assertStable("x = - -y\n", "x = -(-y)\n");
  assertStable("x = not (not true)\n", "x = not (not true)\n");
  assertStable("x = -(1 + 2)\n", "x = -(1 + 2)\n");
  assertStable("x = -c.darken(1)\n", "x = -c.darken(1)\n");
  const value = (src: string) => evaluate(parse(src)).map((e) => (e.kind === "leaf" ? e.value : null));
  assert.deepEqual(value(fmt("x = - -1")), value("x = - -1"));
});

test("fmt keeps parentheses around a comparison operand of a comparison", () => {
  assertStable("x = (1 == 1) == true\ny = 1 == (1 == true)\n", "x = (1 == 1) == true\ny = 1 == (1 == true)\n");
  assertStable("x = (1 < 2) and true\n", "x = 1 < 2 and true\n");
  assertStable("x = (1 + 2) == 3\n", "x = 1 + 2 == 3\n");
});
