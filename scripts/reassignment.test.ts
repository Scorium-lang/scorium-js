import assert from "node:assert/strict";
import test from "node:test";
import type { Entry } from "../src/entry.ts";
import { evaluate } from "../src/eval.ts";
import { parse } from "../src/parser.ts";

/** Renders entries compactly: `key=value` for Int leaves, `name{...}` for nodes. */
function show(entries: Entry[]): string {
  return entries
    .map((e) => {
      if (e.kind === "leaf") return `${e.key}=${e.value.kind === "int" ? e.value.value : e.value.kind}`;
      if (e.kind === "node") return `${e.name}{${show(e.children)}}`;
      return e.kind;
    })
    .join(" ");
}

function run(src: string): string {
  return show(evaluate(parse(src)));
}

test("a local declared outside a node is not reassigned inside it", () => {
  assert.equal(run("local port = 1\nserver {\n    port = port\n}"), "server{port=1}");
});

test("a nested node body is a new boundary for its parent's locals", () => {
  assert.equal(
    run("outer {\n    local m = 1\n    inner {\n        m = 2\n    }\n    m = m + 10\n    total = m\n}"),
    "outer{inner{m=2} total=11}",
  );
});

test("a local declared in a node body is reassigned in that body, also from its control flow", () => {
  assert.equal(run("server {\n    local n = 0\n    while n < 3 do\n        n = n + 1\n    end\n    count = n\n}"), "server{count=3}");
});

test("a local is reassigned from if and loop bodies outside any node", () => {
  assert.equal(run("local n = 0\nif true then\n    n = 5\nend\nfor i = 1, 2 do\n    n = n + i\nend\nx = n"), "x=8");
});

test("a parameter copied into a node leaf of the same name emits the leaf", () => {
  assert.equal(run("fn svc(port) {\n    service {\n        port = port\n    }\n}\nsvc(8080)"), "service{port=8080}");
});

test("parameters and loop variables are never reassigned", () => {
  assert.equal(run("fn f(a) {\n    a = a + 1\n    return a\n}\nx = f(1)"), "a=2 x=1");
  assert.equal(run("for i = 1, 2 do\n    i = i * 10\nend"), "i=10 i=20");
});
