import assert from "node:assert/strict";
import test from "node:test";
import { EvalError, evaluate } from "../src/eval.ts";
import { format } from "../src/format.ts";
import { parse } from "../src/parser.ts";

const bodies = [
  'local s = "}"',
  "local s = '}'",
  'local s = "\\"}"',
  "-- a } in a line comment",
  "--[[ a } in a block comment ]]",
  "--[==[ a ]] } still inside ]==]",
  "local s = [[ } ]]",
  "local s = [=[ ]] } ]=]",
  "local t = { a = { 1 } }",
];

for (const body of bodies) {
  test(`script body keeps Lua syntax raw: ${body}`, () => {
    const src = `script {\n  ${body}\n}\nafter = 1\n`;
    const doc = parse(src);
    assert.equal(doc.items.length, 2);
    const script = doc.items[0]!;
    assert.equal(script.type, "script");
    if (script.type !== "script") throw new Error("expected script");
    assert.equal(script.raw, `\n  ${body}\n`);
    assert.equal(format(doc), src);
    assert.throws(
      () => evaluate(doc),
      (error) => error instanceof EvalError && error.code === "scorium::eval::script_error",
    );
  });
}

test("an unterminated Lua long bracket in a script body is an unexpected EOF", () => {
  assert.throws(
    () => parse("script {\n  local s = [[ }\n}\n"),
    (error: any) => error.code === "scorium::parse::unexpected_eof",
  );
});
