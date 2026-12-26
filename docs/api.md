# API reference

The API supports the web UI, scripts, and agent integrations. Format and test
run requests may include an ad hoc `config` string, allowing an experiment to run
without changing stored state.

`POST /api/tests/whatif` accepts either a complete config or a top-level
clang-format patch. It compares the candidate with the live config and returns
tests that become passing, failing, or passing despite being muted.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/formatters` | List formatters and deployment capabilities |
| `POST` | `/api/format` | Format code with a selected formatter, version, and config |
| `GET`, `POST` | `/api/formatters/{id}/versions` | List or install formatter versions |
| `DELETE` | `/api/formatters/{id}/versions/{version}` | Remove a formatter version |
| `GET`, `POST` | `/api/custom-formatters` | List or upload custom formatter binaries |
| `DELETE` | `/api/custom-formatters/{id}` | Remove a custom formatter |
| `GET` | `/api/custom-formatters/{id}/versions/{version}/binary` | Download an uploaded binary |
| `POST` | `/api/shadow-configs` | Create a shadow config |
| `DELETE` | `/api/shadow-configs/{id}` | Remove a shadow config |
| `GET`, `POST`, `PUT`, `DELETE` | `/api/tests` | Manage golden tests |
| `POST` | `/api/tests/run` | Run a test suite |
| `POST` | `/api/tests/{id}/run` | Run one test |
| `POST` | `/api/tests/whatif` | Compare a candidate config with the live config |
| `POST` | `/api/tests/matrix` | Run tests across formatter versions and shadows |
| `GET`, `PUT` | `/api/config/{formatter}` | Read or publish a formatter config |
| `GET` | `/api/config/{formatter}/history` | List config versions and patches |
| `GET` | `/api/config/{formatter}/history/{seq}` | Read a historical config |
| `POST` | `/api/config/{formatter}/rollback` | Restore a historical config as a new version |
| `GET` | `/clang-format`, `/ruff.toml` | Read selected raw config files |

The legacy `/api/clang-versions` routes remain available for clang-format.

The API has no built-in authentication. Binary upload executes user-supplied
programs on the server and must only be enabled in a trusted environment.
Publishing and binary uploads are controlled independently by deployment
settings.

## Snapshot and concurrency contract

- `GET /api/config/{formatter}` returns `content` and its `head` together. Send
  that number as `expected_seq` with PUT. Changed content against a stale head
  returns 409. A retry of the currently published text is a no-op.
- `POST /api/tests` accepts an optional stable `creation_id` (1–128 characters).
  Keep it across retries of the same draft. The response is the stored test,
  including its server `id` and `revision`. A repeat returns the existing record,
  not a second creation. Send further edits to that ID. A deleted ID is not a
  permanent tombstone; do not reuse creation tokens for new tests.
- `PUT /api/tests/{id}` accepts `revision`; DELETE accepts `?revision=N`. Use
  zero for legacy files with no revision. A stale change returns 409. Missing
  concurrency fields preserve legacy unconditional writes. Re-read before
  explicitly rebasing; don't retry a conflict with the guard removed.
- `POST /api/tests/{run,whatif,matrix}` accepts optional `cases`: an array of
  test records, each with a unique ID. Omission selects persisted tests; `[]`
  selects none. Provided cases are an ephemeral snapshot, never persisted.
  They let read-only clients preview unpublished edits. A mixed `/run` uses
  published defaults per language: select a language or formatter to override
  a version or config. Failures to read the persisted suite fail the request.
- `/whatif` exposes `baseline_error` and `patched_error` per row. `compared`
  excludes failed executions; `errors` counts affected cases. These do not
  appear in `flips`. For a published shadow, pass its own ID as `version`.
- `/matrix` accepts `overrides` (version ID → draft text) and `hidden_shadows`
  (IDs pending deletion). Each row includes `expected`; each cell includes
  `actual` and `error` as captured during that run. Do not recompute on click.
- Always send `formatter` when creating a shadow. Removing a version with
  dependent shadows is a conflict. Removing a custom formatter, custom version
  or shadow archives the corresponding history, rather than silently reusing it.

The default per-process budget is four concurrent suites, four batch workers,
six formatter processes total, 120 seconds per suite, 2,000 formatter calls and
32 MiB of accumulated string result data. Per invocation: 30 seconds, 2 MiB of
input code and 4 MiB of combined stdout/stderr. These are execution limits,
not HTTP request-body limits. Large runs should be split by language/cases.
Budget exhaustion and unavailable storage return 503 with an `error` field.
Check the cause before retrying. A disconnected client stops further batch work.
