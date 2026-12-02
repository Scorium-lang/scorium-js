import assert from "node:assert/strict";
import test from "node:test";
import { EvalError, evaluate } from "../src/eval.ts";
import { parse } from "../src/parser.ts";

test("return outside a function is rejected", () => {
  assert.throws(
    () => evaluate(parse("return 1")),
    (error) => error instanceof EvalError && error.code === "scorium::eval::return_outside_function",
  );
});

test("return propagates through a nested node body", () => {
  const entries = evaluate(
    parse(`fn choose() {
    wrapper {
        return 7
    }
    return 9
}
answer = choose()`),
  );

  assert.equal(entries.length, 1);
  const answer = entries[0];
  assert.equal(answer?.kind, "leaf");
  if (answer?.kind !== "leaf") throw new Error("expected answer leaf");
  assert.equal(answer.key, "answer");
  assert.deepEqual(answer.value, { kind: "int", value: 7n });
  assert.ok(answer.span);
});

test("a standalone host-function call emits a hostCall entry, matching scorium-rust", () => {
  const entries = evaluate(parse('log("hi", 1)'), {
    hostFunctions: {
      log: (args) => ({ kind: "string", value: `logged ${args.length} args` }),
    },
  });

  assert.equal(entries.length, 1);
  const call = entries[0];
  assert.equal(call?.kind, "hostCall");
  if (call?.kind !== "hostCall") throw new Error("expected hostCall entry");
  assert.equal(call.name, "log");
  assert.deepEqual(call.args, [
    { kind: "string", value: "hi" },
    { kind: "int", value: 1n },
  ]);
  assert.deepEqual(call.result, { kind: "string", value: "logged 2 args" });
});

test("a standalone call to a Scorium fn emits no hostCall entry, only what the fn body emits", () => {
  const entries = evaluate(
    parse(`fn announce() {
    said = true
}
announce()`),
  );

  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.kind, "leaf");
});

test("a custom includeResolver reads from a non-filesystem source", () => {
  const docs: Record<string, string> = { child: "value = 1\n" };
  const entries = evaluate(parse('include "child"\n'), {
    includeResolver: {
      resolve: (_base, path) => {
        if (!(path in docs)) throw new Error(`no such virtual document \`${path}\``);
        return { key: path, base: path };
      },
      load: (key) => docs[key]!,
    },
  });

  assert.equal(entries.length, 2);
  const value = entries[1];
  assert.equal(value?.kind, "leaf");
  if (value?.kind !== "leaf") throw new Error("expected value leaf");
  assert.deepEqual(value.value, { kind: "int", value: 1n });
});

test("includeResolver denial is scorium::eval::include_path_denied", () => {
  assert.throws(
    () =>
      evaluate(parse('include "missing"\n'), {
        includeResolver: {
          resolve: () => {
            throw new Error("denied");
          },
          load: () => "",
        },
      }),
    (error) => error instanceof EvalError && error.code === "scorium::eval::include_path_denied",
  );
});

test("includeResolver cycle is scorium::eval::include_cycle", () => {
  const docs: Record<string, string> = { a: 'include "a"\n' };
  assert.throws(
    () =>
      evaluate(parse('include "a"\n'), {
        includeResolver: {
          resolve: (_base, path) => ({ key: path, base: path }),
          load: (key) => docs[key]!,
        },
      }),
    (error) => error instanceof EvalError && error.code === "scorium::eval::include_cycle",
  );
});

test("string ordering compares Unicode code points, not UTF-16 units", () => {
  const value = (src: string) => {
    const [leaf] = evaluate(parse(src));
    return leaf?.kind === "leaf" ? leaf.value : undefined;
  };
  // U+1F600 is above U+FB00, but its UTF-16 lead surrogate (0xD83D) sorts below 0xFB00.
  assert.deepEqual(value('x = "😀" > "ﬀ"'), { kind: "bool", value: true });
  assert.deepEqual(value('x = "ﬀ" < "😀"'), { kind: "bool", value: true });
  assert.deepEqual(value('x = "a😀" < "a😁"'), { kind: "bool", value: true });
  assert.deepEqual(value('x = "ab" < "abc"'), { kind: "bool", value: true });
  assert.deepEqual(value('x = "b" > "abc"'), { kind: "bool", value: true });
  assert.deepEqual(value('x = "😀" <= "😀"'), { kind: "bool", value: true });
});

test("a NaN colour-method amount counts as 0", () => {
  const entries = evaluate(
    // A float literal past f64's range is Infinity; Infinity - Infinity is NaN.
    parse(`@inf = 1${"0".repeat(310)}.0\n@nan = inf - inf\n@p = #FF8000\nc = p.darken(nan)\nd = p.alpha(nan)\ne = p.lighten(nan)`),
  ).map((entry) => (entry.kind === "leaf" ? entry.value : null));
  assert.deepEqual(entries, [
    { kind: "color", r: 255, g: 128, b: 0, a: 255 },
    { kind: "color", r: 255, g: 128, b: 0, a: 0 },
    { kind: "color", r: 255, g: 128, b: 0, a: 255 },
  ]);
});

test("$name interpolation sees host values", () => {
  const [leaf] = evaluate(parse("x = v$version"), { hostValues: { version: { kind: "int", value: 3n } } });
  assert.deepEqual(leaf?.kind === "leaf" ? leaf.value : null, { kind: "string", value: "v3" });
});

test("$name interpolation prefers locals and @-variables over host values", () => {
  const entries = evaluate(parse("@a = at\nx = $a\nlocal b = loc\ny = $b"), {
    hostValues: { a: { kind: "string", value: "host" }, b: { kind: "string", value: "host" } },
  });
  assert.deepEqual(
    entries.map((e) => (e.kind === "leaf" ? e.value : null)),
    [
      { kind: "string", value: "at" },
      { kind: "string", value: "loc" },
    ],
  );
});

function leafInts(src: string): bigint[] {
  return evaluate(parse(src)).map((e) => {
    if (e.kind !== "leaf" || e.value.kind !== "int") throw new Error("expected Int leaves");
    return e.value.value;
  });
}

test("an all-Int for loop steps in exact integers above 2^53", () => {
  assert.deepEqual(leafInts("for i = 9007199254740993, 9007199254740993 do\n    x = i\nend"), [9007199254740993n]);
  assert.deepEqual(leafInts("for i = 9007199254740993, 9007199254740997, 2 do\n    x = i\nend"), [
    9007199254740993n,
    9007199254740995n,
    9007199254740997n,
  ]);
});

test("an all-Int for loop ends before the next value would overflow", () => {
  assert.deepEqual(leafInts("for i = 9223372036854775806, 9223372036854775807 do\n    x = i\nend"), [
    9223372036854775806n,
    9223372036854775807n,
  ]);
  assert.deepEqual(leafInts("for i = -9223372036854775807, -9223372036854775807 - 1, -1 do\n    x = i\nend"), [
    -9223372036854775807n,
    -9223372036854775808n,
  ]);
});

test("a for loop with a Float bound still yields Int for whole values", () => {
  const values = evaluate(parse("for i = 1, 2, 0.5 do\n    x = i\nend")).map((e) => (e.kind === "leaf" ? e.value : null));
  assert.deepEqual(values, [
    { kind: "int", value: 1n },
    { kind: "float", value: 1.5 },
    { kind: "int", value: 2n },
  ]);
});

test("a host function returning null or undefined is a type error", () => {
  for (const result of [null, undefined]) {
    const hostFunctions = { f: () => result as never };
    for (const src of ["x = f()", "f()"]) {
      assert.throws(
        () => evaluate(parse(src), { hostFunctions }),
        (error) => error instanceof EvalError && error.code === "scorium::eval::type_error",
      );
    }
  }
});

test("a host function may return nil explicitly", () => {
  const [leaf] = evaluate(parse("x = f()"), { hostFunctions: { f: () => ({ kind: "nil" }) } });
  assert.deepEqual(leaf?.kind === "leaf" ? leaf.value : null, { kind: "nil" });
});

test("a dotted word with an unbound first part is one literal string, however many dots", () => {
  const value = (src: string) => {
    const entries = evaluate(parse(src));
    const last = entries[entries.length - 1];
    return last?.kind === "leaf" ? last.value : null;
  };
  assert.deepEqual(value("x = a.b.c"), { kind: "string", value: "a.b.c" });
  assert.deepEqual(value("x = a-b.c.d"), { kind: "string", value: "a-b.c.d" });
  assert.deepEqual(value("@f = theme\nx = $f.scor"), { kind: "string", value: "theme.scor" });
  assert.deepEqual(value("@f = theme\nx = $f.tar.gz"), { kind: "string", value: "theme.tar.gz" });
  assert.throws(() => evaluate(parse("@a = 1\nx = a.b.c")), { code: "scorium::eval::type_error" });
  assert.throws(() => evaluate(parse('x = "q".b')), { code: "scorium::eval::type_error" });
});
