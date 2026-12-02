import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { evaluate, type EvalOptions } from "../src/eval.ts";
import { format } from "../src/format.ts";
import { parse } from "../src/parser.ts";
import type { Entry } from "../src/entry.ts";

function withDir<T>(files: Record<string, string>, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "scorium-js-include-"));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function leaves(entries: Entry[]): string[] {
  return entries.flatMap((e) => (e.kind === "leaf" && e.value.kind === "string" ? [`${e.key}=${e.value.value}`] : []));
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

const files = { "p": 'which = "p"\n', "p.scor": 'which = "p.scor"\n', "other.scor": 'which = "other.scor"\n' };

test("a bare include path is a literal, not a variable", () => {
  withDir(files, (dir) => {
    const run = (src: string, options: EvalOptions = {}) => leaves(evaluate(parse(src), { baseDir: dir, ...options }));
    assert.deepEqual(run('local p = "other.scor"\ninclude p'), ["which=p"]);
    assert.deepEqual(run('@p = "other.scor"\ninclude p.scor'), ["which=p.scor"]);
    assert.deepEqual(run("p = other.scor\ninclude p", { hostValues: { p: { kind: "string", value: "other.scor" } } }), [
      "p=other.scor",
      "which=p",
    ]);
  });
});

test("a bare include path still interpolates $name", () => {
  withDir(files, (dir) => {
    assert.deepEqual(leaves(evaluate(parse("@f = other\ninclude $f.scor"), { baseDir: dir })), ["which=other.scor"]);
  });
});

test("an include path must be a string literal", () => {
  assert.equal(codeOf(() => parse("include 1")), "scorium::parse::unexpected_token");
  assert.equal(codeOf(() => parse("include [1]")), "scorium::parse::unexpected_token");
  assert.equal(codeOf(() => parse("include")), "scorium::parse::unexpected_eof");
});

test("bare and quoted include paths format unchanged", () => {
  assert.equal(format(parse("include base.scor\ninclude \"x y.scor\"\n")), 'include base.scor\ninclude "x y.scor"\n');
});
