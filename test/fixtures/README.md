# Fixtures

Real bundles of `main.source.js`, never edited by hand (excluded from Biome and Oxlint). `total()` throws on purpose: the runtime test checks that the debug ID is registered before the error.

| Directory  | Built with                                                              | Source map                                 |
| ---------- | ----------------------------------------------------------------------- | ------------------------------------------ |
| `vite/`    | Vite 8.4.1, `build.sourcemap: 'hidden'`                                 | `assets/*.js.map`, no `sourceMappingURL`   |
| `webpack/` | webpack 5.113.0, `mode: 'production'`, `devtool: 'source-map'`, ES module | `main.js.map`, named by `sourceMappingURL` |

`sourcemap inject` was compared with `sentry` 4.2.0 on these bundles on 2026-12-05: same lines, same source maps byte for byte, apart from the debug IDs and the registration snippet (errilo-cli writes its own).

`pino-demo.log`: a pino log for `ingest` (9 lines: 6 errors that make 3 issues, grouped by stack trace, and 3 lines below the error level).

`fastapi.log`: uvicorn output of a FastAPI app with 3 tracebacks (one with a chained exception); the first and the third have the same frames. `laravel.log`: `storage/logs/laravel.log` with 3 errors and their `[stacktrace]` (the backslashes of class names doubled, as in the JSON context), plus a `PHP Fatal error: Uncaught` with its `Stack trace:`. Trailing spaces are part of Monolog's format.
