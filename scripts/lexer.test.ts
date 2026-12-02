import assert from "node:assert/strict";
import test from "node:test";
import { evaluate } from "../src/eval.ts";
import { format } from "../src/format.ts";
import { parse } from "../src/parser.ts";
import type { Value } from "../src/value.ts";

function leafValue(src: string): Value {
  const entries = evaluate(parse(src));
  const leaf = entries[0];
  if (leaf?.kind !== "leaf") throw new Error("expected a leaf");
  return leaf.value;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

for (const word of ["1920x1080", "10.0.0.1", "2024-01-15", "3270Medium", "1st", "1h", "1.5e3", "1+2", "1-2", "1.", "2min"]) {
  test(`digit-led word ${word} is a bare string`, () => {
    assert.deepEqual(leafValue(`x = ${word}`), { kind: "string", value: word });
    assert.equal(format(parse(`x = ${word}`)), `x = ${word}\n`);
  });
}

test("a digit-led word may be a node header", () => {
  const [node] = evaluate(parse("display 1920x1080 {\n}"));
  assert.equal(node?.kind === "node" ? node.header : null, "1920x1080");
});

test("a digit-led word interpolates $name", () => {
  assert.deepEqual(leafValue("@n = 2\nx = 1$n"), { kind: "string", value: "12" });
});

test("spaced arithmetic on numbers still evaluates", () => {
  assert.deepEqual(leafValue("x = 1 - 2"), { kind: "int", value: -1n });
  assert.deepEqual(leafValue("x = 1 + 2"), { kind: "int", value: 3n });
});

for (const src of ["x = 1*2", "x = 1==2", "x = base*2", "x = a/b", "x = 1<2", "x = 2%3"]) {
  test(`squeezed operator stays an error: ${src}`, () => {
    assert.equal(codeOf(() => parse(src)), "scorium::lex::squeezed_operator");
  });
}

test("numbers keep their types", () => {
  assert.deepEqual(leafValue("x = 42"), { kind: "int", value: 42n });
  assert.deepEqual(leafValue("x = 1.5"), { kind: "float", value: 1.5 });
  assert.deepEqual(leafValue("x = 1.5s"), { kind: "duration", amount: 1.5, unit: "s" });
  assert.deepEqual(leafValue("x = 600ms"), { kind: "duration", amount: 600, unit: "ms" });
});

test("a leading-dot number is a float or duration", () => {
  assert.deepEqual(leafValue("x = .5"), { kind: "float", value: 0.5 });
  assert.deepEqual(leafValue("x = .5s"), { kind: "duration", amount: 0.5, unit: "s" });
  assert.deepEqual(leafValue("x = -.5"), { kind: "float", value: -0.5 });
  assert.deepEqual(leafValue("x = [.5, .25]"), {
    kind: "list",
    value: [
      { kind: "float", value: 0.5 },
      { kind: "float", value: 0.25 },
    ],
  });
});

test("the largest i64 literal is accepted", () => {
  assert.deepEqual(leafValue("x = 9223372036854775807"), { kind: "int", value: 9223372036854775807n });
});

for (const src of ["x = 9223372036854775808", "x = -9223372036854775808", "x = 99999999999999999999999"]) {
  test(`integer literal outside i64 is rejected: ${src}`, () => {
    assert.equal(codeOf(() => parse(src)), "scorium::lex::integer_out_of_range");
  });
}

test("the i64 minimum is reachable with arithmetic", () => {
  assert.deepEqual(leafValue("x = -9223372036854775807 - 1"), { kind: "int", value: -9223372036854775808n });
});
