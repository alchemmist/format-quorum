# Configuration and persistence

## Formatter configs

Base formatter configs live in `backend/configs/`. They seed a new instance;
the active version is served by the API and shown in the config drawer.

Versioned formatters keep a separate config for each installed version. A newly
installed version starts with a copy of the default version's config. Requests
without an explicit version use the formatter default.

A shadow config is a named alternative that reuses an installed formatter
binary. It behaves like a version in the playground, tests, impact preview, and
matrix, but carries its own configuration and history.

## Drafts and publishing

Edits to configs, tests, and shadow configs first enter a browser-local draft.
The shared server remains unchanged until the draft is published. The impact
preview runs the live and draft configs against the suite and reports tests that
change status.

## Config history

Published config changes are append-only. The repository config is version 0;
every publication stores the full content, a patch, author, and message. A
rollback appends another version that restores old content, so rollback itself
can be undone.

The current content is materialized to the formatter config path used by the
runtime. History endpoints and rollback are documented in the
[API reference](api.md).

## Persistent data

The production Compose file stores mutable state in named volumes:

- `config_data` contains config history, shadow configs, and custom formatter
  metadata;
- `tests_data` contains tests created or edited through the UI;
- `clang_versions` contains installed formatter versions and uploaded binaries.

On a fresh instance, tests are copied from the image snapshot in
`backend/tests/`. Base configs are seeded from `backend/configs/`. Existing
volume data is not overwritten during deployment.

The local Compose file uses equivalent `format-quorum-local_*` volumes and bind
mounts `backend/configs/` so config materialization is visible in the checkout.

## Upgrading existing installations

Run **one Uvicorn process per writable set of volumes**. File locks here are
thread locks, not distributed locks. Stop writes and take a verified backup of
all three volumes before upgrading. Include hidden files. Resume on a separate
copy first and check the number of cases, histories, shadows and installed builds.

- A nonempty pre-marker test volume is adopted, not merged with the image.
  A fresh volume is seeded once. `.initialized` prevents reseeding even if
  all tests are later deleted. A deliberately empty legacy volume has no way
  to signal this: create an empty `.initialized` there **before** first start.
  An interrupted first copy has a `.seeding` manifest. Restart with the same
  image; mismatching files are never replaced automatically.
- `.pending-move` records a language transfer. The next store operation
  recovers it. Avoid editing either path by hand while a journal exists.
- Corrupt registries, histories and test files should be restored from backup,
  not deleted to force reseeding. A broken custom formatter registry blocks
  startup. An unreadable history prevents operations on its key. Inspect the
  server logs and preserve a copy of the damaged file before recovery.
- Uploaded formatters use `.default` to select the most recent upload. The
  fallback for old volumes is the most recently modified installed version.
  Histories under `config_history/archive/` are for manual recovery and are
  not loaded into new formatters. Archive retention is an operator decision.
- Local Compose publishes on loopback by default. Change `FORMAT_QUORUM_BIND`
  only on trusted networks. Production publishing and binary upload settings
  remain independent; do not enable them on an untrusted public endpoint.

Browser drafts remain in `fq-draft-v1`. Old shadow drafts need an explicit
formatter assignment in the UI. When drafts cannot be saved locally, export
them before reloading. Publishing consists of independent operations, not a
transaction: already accepted items stay published if another operation fails.
