# Changelog

## Unreleased

- Ship a standalone read-only visibility reader so History Search loads without the private-session extension. Optional host visibility only narrows persisted marker policy; missing or newly hidden files never back remote decision cards.

- Enforce search-only repo/session privacy before FTS candidate limits, literal/regex scans, recent lists, branch metadata, direct-ID resolution/read/grep and decision-model cards. Recheck live privacy files even for already indexed history; pass host caller identity through the isolated worker rather than accepting query filters as scope.

- HistorySearch `decide: true` reranks candidate sessions with a decision model
  (TypeSafe System One: hosted Jev or a local dcsnmkr engine) instead of matching
  words, for memory-style queries like "the session where I did X". Hits gain a
  calibrated match probability, rubric strength and the evidence the model picked;
  the envelope reports the model and whether the ranking degraded. Lexical order is
  preserved with a warning whenever the model is disabled, unreachable or too slow,
  and sessions below `minProbability` are withheld while the best candidate is
  still returned. Same question schema as `hstry find`.
- `decision` config block (enabled, endpoint, model, token as literal/`env:`/
  `file:`, timeout, candidates, snippets, min probability).

## 3.1.0 (extension bundle)

- Keep tool descriptions focused on finding sessions and expanding source
  anchors. Leave parameter defaults in schemas and search-engine troubleshooting
  in documentation, not permanent prompt guidance.
- Preserve branch scope and incomplete-store warnings. Describe current-session
  exclusion as the configurable default, not a per-call tool argument.

## 2.13.0

- Move searches, reads, grep, branch enumeration, SQLite/index work and overlay
  previews into bounded cancellable process workers. Async handlers alone no
  longer leave synchronous history work on the Pi TUI event loop.
- Two active/eight queued requests, execution deadlines, bounded JSON IPC,
  session/shutdown cancellation and explicit worker errors. Preserve recall
  semantics and provenance; this is not a new retrieval engine or a sandbox.
- Open overlay without awaiting indexing; debounce and cancel obsolete queries.
- Ship a self-contained generated Node/Bun worker with freshness/copied-folder
  tests and responsiveness/CPU-bound cancellation/UTF-8 IPC regressions.
- Add isolated synthetic PTY startup probe. Fresh regular/fullscreen startup
  responds; large resumed-session rendering is measured separately. No claim
  that an affected user's unspecified startup hang is resolved.
