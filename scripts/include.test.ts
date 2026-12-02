import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { evaluate, type EvalOptions } from "../src/eval.ts";
import { format } from "../src/format.ts";
import { parse } from "../src/parser.ts";
import type { Entry } from "../src/entry.ts";

function withDir<T>(files: Record<string, string>, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "scorium-js-include-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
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

/**
 * Layout: `<tmp>/root` is the include root; `<tmp>/root2` is a sibling
 * whose name shares the root's prefix; `<tmp>/outside` holds a secret.
 * `root/link.scor` and `root/linkdir` are symlinks escaping the root.
 */
function withContainmentLayout(fn: (root: string, tmp: string) => void): void {
  withDir(
    {
      "root/main.scor": "",
      "root/theme.scor": "accent = teal\n",
      "root/sub/a.scor": 'include "../theme.scor"\n',
      "root/sub/escape.scor": 'include "../../outside/secret.scor"\n',
      "root2/x.scor": "x = sibling\n",
      "outside/secret.scor": "secret = yes\n",
    },
    (tmp) => {
      symlinkSync(join(tmp, "outside", "secret.scor"), join(tmp, "root", "link.scor"));
      symlinkSync(join(tmp, "outside"), join(tmp, "root", "linkdir"));
      fn(join(tmp, "root"), tmp);
    },
  );
}

function includeCode(root: string, src: string, allowParentTraversal = false): string | undefined {
  return codeOf(() => evaluate(parse(src), { baseDir: root, includePolicy: { allowParentTraversal } }));
}

test("absolute include paths are denied even with parent traversal allowed", () => {
  withContainmentLayout((root, tmp) => {
    const abs = join(tmp, "root", "theme.scor");
    assert.equal(includeCode(root, `include "${abs}"`), "scorium::eval::include_path_denied");
    assert.equal(includeCode(root, `include "${abs}"`, true), "scorium::eval::include_path_denied");
  });
});

test("symlink escapes are denied even with parent traversal allowed", () => {
  withContainmentLayout((root) => {
    for (const allow of [false, true]) {
      assert.equal(includeCode(root, 'include "link.scor"', allow), "scorium::eval::include_path_denied");
      assert.equal(includeCode(root, 'include "linkdir/secret.scor"', allow), "scorium::eval::include_path_denied");
      // A missing file behind an escaping symlinked directory is checked through its existing ancestor.
      assert.equal(includeCode(root, 'include "linkdir/missing.scor"', allow), "scorium::eval::include_path_denied");
    }
  });
});

test("with parent traversal allowed, .. moves inside the root but never out of it", () => {
  withContainmentLayout((root) => {
    const entries = evaluate(parse('include "sub/a.scor"'), { baseDir: root, includePolicy: { allowParentTraversal: true } });
    assert.deepEqual(leaves(entries), ["accent=teal"]);
    assert.equal(includeCode(root, 'include "../outside/secret.scor"', true), "scorium::eval::include_path_denied");
    assert.equal(includeCode(root, 'include "sub/escape.scor"', true), "scorium::eval::include_path_denied");
    assert.equal(includeCode(root, 'include "../root2/x.scor"', true), "scorium::eval::include_path_denied");
  });
});

test("a missing include inside the root is include_io, not a denial", () => {
  withContainmentLayout((root) => {
    assert.equal(includeCode(root, 'include "missing.scor"'), "scorium::eval::include_io");
    assert.equal(includeCode(root, 'include "nope/missing.scor"'), "scorium::eval::include_io");
  });
});

test("a root that cannot be canonicalized denies includes", () => {
  withContainmentLayout((root) => {
    assert.equal(includeCode(join(root, "does-not-exist"), 'include "theme.scor"'), "scorium::eval::include_path_denied");
  });
});

test("a relative include root is resolved against the current directory", () => {
  withContainmentLayout((root) => {
    const entries = evaluate(parse('include "theme.scor"'), { baseDir: relative(process.cwd(), root) });
    assert.deepEqual(leaves(entries), ["accent=teal"]);
  });
});

test("a root of / contains every relative path", () => {
  withContainmentLayout((root) => {
    const rel = relative("/", join(root, "theme.scor"));
    assert.deepEqual(leaves(evaluate(parse(`include "${rel}"`), { baseDir: "/" })), ["accent=teal"]);
  });
});
