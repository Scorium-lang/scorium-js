<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/Scorium-lang/scorium-js/main/assets/brand/lockup-light.svg">
    <img src="https://raw.githubusercontent.com/Scorium-lang/scorium-js/main/assets/brand/lockup.svg" alt="Scorium - TypeScript and JavaScript implementation (JS)" width="480">
  </picture>
</p>

# Scorium

[![npm](https://img.shields.io/npm/v/scorium?style=flat-square&color=8EDDFF)](https://www.npmjs.com/package/scorium)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Status](https://img.shields.io/badge/status-pre--1.0-8EDDFF?style=flat-square)](./CHANGELOG.md)
[![Source Available](https://img.shields.io/badge/source-available-8EDDFF?style=flat-square)](./LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/Scorium-lang/scorium-js?style=flat-square&logo=github)](https://github.com/Scorium-lang/scorium-js/stargazers)
[![GitHub Issues](https://img.shields.io/github/issues/Scorium-lang/scorium-js?style=flat-square&logo=github)](https://github.com/Scorium-lang/scorium-js/issues)

**Readable on the surface. Programmable when you need it.**

Scorium is a readable, programmable configuration language. It keeps
ordinary configuration declarative while allowing expressions, conditions,
loops, and functions when static data is not enough. **scorium-js is its
native TypeScript/JavaScript implementation.** It exposes the shared,
versioned Scorium language contract through idiomatic APIs for JavaScript and
TypeScript applications.

```scor
@base_port = 8000

server {
    host = localhost
    port = base_port + 80
    timeout = 5s
    enabled = true
}

for i = 1, 3 do
    worker {
        name = worker-$i
        index = i
    }
end
```

A beginner writes ordinary data and never touches the programmable layer.
An advanced user adds logic without migrating to another file format --
see [Scorium's design principle](https://github.com/Scorium-lang/scorium-spec)
for why that's the language's whole point, not an incidental feature.

## Install

```bash
npm install scorium
```

Requires Node.js 22+.

## Usage

```ts
import { parse, evaluate, format } from "scorium";

const source = `
server {
    port = 8080
    timeout = 5s
    enabled = true
}
`;

const doc = parse(source);
const entries = evaluate(doc);
// [{ kind: "node", name: "server", header: null, children: [
//   { kind: "leaf", key: "port", value: { kind: "int", value: 8080n } },
//   { kind: "leaf", key: "timeout", value: { kind: "duration", amount: 5, unit: "s" } },
//   { kind: "leaf", key: "enabled", value: { kind: "bool", value: true } },
// ]}]

console.log(format(doc)); // canonical formatting, byte-identical to every other Scorium implementation
```

Handling errors -- every thrown error carries a real `.code`, not just a
message to pattern-match:

```ts
import { parse, evaluate, EvalError } from "scorium";

try {
  evaluate(parse("x = 1 / 0"));
} catch (err) {
  if (err instanceof EvalError && err.code === "scorium::eval::division_by_zero") {
    // handle it
  }
}
```

Registering host functions and values (identifier resolution step 4 --
"one registry, multiple surfaces"):

```ts
evaluate(parse("terminal = pick(kitty, alacritty)"), {
  hostFunctions: {
    pick: (args) => args[0] ?? { kind: "nil" },
  },
  hostValues: {
    environment: { kind: "string", value: "production" },
  },
});
```

Sandbox limits and `include` behavior are configurable the same way --
see the [embedding guide](./docs/EMBEDDING.md) for the complete API.

For the common file-loading path, `load` reads, parses, evaluates, retains the
source name, and resolves includes relative to the file:

```ts
import { load } from "scorium";

const { document, entries } = load("config.scor");
```

Validating an evaluated tree against a host-defined shape, with the same
`scorium::schema::*` diagnostic codes as `scorium-rs`'s `scorium-schema`:

```ts
import { Schema, evaluate, parse } from "scorium";

const schema = Schema.builder()
  .requiredKey("port", "integer")
  .key("host", "string")
  .build();

const result = schema.validate(evaluate(parse(source)));
if (!result.isValid()) {
  for (const error of result.errors) console.error(error.format());
}
```

## CLI

```bash
npx scorium check config.scor         # parse + evaluate; report diagnostics
npx scorium check config.scor --json  # stable diagnostic envelope
npx scorium parse config.scor         # print the parsed syntax tree
npx scorium parse config.scor --json  # portable cross-language syntax tree
npx scorium fmt config.scor           # format in place
npx scorium fmt --check config.scor   # exit non-zero + print a diff if unformatted
npx scorium eval config.scor          # print the evaluated configuration tree
npx scorium eval config.scor --json   # ...or as tagged-value JSON
```

`check` and `eval` run against a *generic* runtime -- no host functions or
schema attached, mirroring `scorium-cli`'s framing; an embedding
application supplies those itself. Try it against
[`examples/basic.scor`](./examples/basic.scor),
[`variables.scor`](./examples/variables.scor),
[`conditions.scor`](./examples/conditions.scor), or
[`loops.scor`](./examples/loops.scor). A complete embedding -- parse,
evaluate with a registered host value and function, validate against a
schema, inspect -- is in [`examples/embedding/`](./examples/embedding/);
run it with `node examples/embedding/main.ts`.

## Current scope

The entire non-Lua Scorium language core is implemented for stable language
version **`0.2.1`** and passes all **55 applicable fixtures** in
`scorium-spec`'s 56-fixture corpus (the Lua-required case is capability-skipped): the declarative
surface, variables and interpolation, full expressions (exact `Int`/
`Float` semantics -- `Int` is backed by `bigint`, not `number`, to
represent the full 64-bit signed range exactly), control flow, functions,
member/method calls, `include` (with real path-containment and cycle
detection), the canonical formatter, sandbox resource limits, schema
validation, and structured `.code`-bearing diagnostics with source spans,
line/column locations, and a `.format()` excerpt.

**Not implemented, and not currently planned:** `script { }` *execution*
-- no Lua VM is embedded. A document containing one still parses and
formats correctly; evaluating it raises a clear error rather than
silently doing nothing. `scorium-js` is deliberately frozen at
`scorium-spec` §7's "Core" scope (the full language minus `script { }`)
until there's real evidence Lua is worth the cost. AquaTTY now provides the
planned real-host evidence that the non-Lua core is useful on its own, so no
Lua VM is currently justified. If Lua is ever added here, it should ship as an optional
capability a consumer opts into, not a dependency this base package
always carries.

## Status

The language core and its conformance verification are done; this is a
real, working, embeddable implementation, but it is pre-1.0 and the
public API may change. See [docs/ROADMAP.md](./docs/ROADMAP.md) for what
exists and what is deferred, and [CHANGELOG.md](./CHANGELOG.md) for what
shipped and when.

## Documentation

- [Language guide](./docs/LANGUAGE.md) -- start here.
- [Grammar](./docs/GRAMMAR.md) -- the implemented grammar.
- [Embedding](./docs/EMBEDDING.md) -- the TypeScript API for hosts.
- [Diagnostics](./docs/DIAGNOSTICS.md) -- the diagnostic catalogue.
- [Security model](./docs/SECURITY.md) -- evaluator and host responsibility.
- [API stability](./docs/API_STABILITY.md) -- what's safe to depend on pre-1.0.
- [Roadmap](./docs/ROADMAP.md) -- what exists and what is deferred.

## Security

There is no `script { }` execution yet, so there is no Lua sandbox
surface to secure -- the threat model today is the native language core's
own resource limits (loop budget, call-depth limit) and `include` path
containment. See [docs/SECURITY.md](./docs/SECURITY.md) for the detailed
model and [SECURITY.md](./SECURITY.md) for private vulnerability reporting.

## Licensing

Logos and hero artwork by [Fi3w0](https://github.com/Fi3w0) are licensed
separately under [Creative Commons Attribution-NonCommercial-ShareAlike
4.0 International](./assets/brand/LICENSE) (CC BY-NC-SA 4.0). See the
[brand assets](./assets/brand/README.md) for variants and attribution.
This artwork license does not apply to implementation code or specification text.

Scorium is **source-available** under the
[PolyForm Strict License 1.0.0](./LICENSE). It is free for personal,
educational, hobby, and local noncommercial use, and for
contribution-focused forks. **Commercial use requires a written
agreement.**

Scorium is *not* OSI-approved open source. Only official releases
published by @fi3w0 (npm, GitHub Releases) are sanctioned distribution
channels; see [COMMERCIAL.md](./COMMERCIAL.md) and
[TRADEMARKS.md](./TRADEMARKS.md).

> The legal files are initial project terms that have not been reviewed
> by a lawyer. Obtain professional legal review before relying on them
> for commercial use.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md),
[CONTRIBUTION_PERMISSION.md](./CONTRIBUTION_PERMISSION.md), and
[CONTRIBUTOR_TERMS.md](./CONTRIBUTOR_TERMS.md) before opening a pull
request.
