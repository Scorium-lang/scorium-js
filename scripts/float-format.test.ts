import assert from "node:assert/strict";
import test from "node:test";
import { evaluate } from "../src/eval.ts";
import { formatFloatLiteral, formatFloatPlain, formatFloatTagged } from "../src/float-format.ts";
import { parse } from "../src/parser.ts";
import { portableAst } from "../src/portable.ts";

test("plain float spelling never uses exponent notation", () => {
  const cases: Array<[number, string]> = [
    [0, "0"],
    [-0, "-0"],
    [1, "1"],
    [1.5, "1.5"],
    [-2.25, "-2.25"],
    [1e21, "1000000000000000000000"],
    [1.5e22, "15000000000000000000000"],
    [1e-7, "0.0000001"],
    [1.25e-8, "0.0000000125"],
    [123456789012345680000, "123456789012345680000"],
    [0.1, "0.1"],
    [NaN, "NaN"],
    [Infinity, "inf"],
    [-Infinity, "-inf"],
  ];
  for (const [n, want] of cases) assert.equal(formatFloatPlain(n), want, `formatFloatPlain(${n})`);
});

test("plain float spelling round-trips", () => {
  for (const n of [1e21, 1e-7, 5e-324, 1.7976931348623157e308, 0.1 + 0.2, 123.456]) {
    assert.equal(Number(formatFloatPlain(n)), n);
  }
});

test("literal and tagged spellings", () => {
  assert.equal(formatFloatLiteral(1), "1.0");
  assert.equal(formatFloatLiteral(-0), "-0.0");
  assert.equal(formatFloatLiteral(1e21), "1000000000000000000000.0");
  assert.equal(formatFloatLiteral(0.5), "0.5");
  assert.equal(formatFloatTagged(NaN), "nan");
  assert.equal(formatFloatTagged(-0), "-0");
});

function interp(src: string): string {
  const entries = evaluate(parse(src));
  const last = entries[entries.length - 1];
  if (last?.kind !== "leaf" || last.value.kind !== "string") throw new Error("expected a string leaf");
  return last.value.value;
}

test("float and duration interpolation uses plain digits", () => {
  assert.equal(interp("@f = 1000000000000000000000.0\nx = v$f"), "v1000000000000000000000");
  assert.equal(interp("@f = 0.0000001\nx = v$f"), "v0.0000001");
  assert.equal(interp("@z = -0.0\nx = v$z"), "v-0");
  assert.equal(interp("@f = 2.0\nx = v$f"), "v2");
  assert.equal(interp("@d = 10000000000000000000000ms\nx = v$d"), "v10000000000000000000000ms");
  assert.equal(interp("@d = 1.5s\nx = v$d"), "v1.5s");
});

test("parse --json floats use plain digits", () => {
  const tree = portableAst(parse("x = 1000000000000000000000.0")) as { items: Array<{ value: { value: string } }> };
  assert.equal(tree.items[0]!.value.value, "1000000000000000000000");
});
