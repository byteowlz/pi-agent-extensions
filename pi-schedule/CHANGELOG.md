# Changelog

## 0.7.1

- Deny sleep when policy or approval cannot be verified. Treat unreadable or malformed sleep policy as disabled rather than allowing a fallback. Recheck the session and policy after approval.

## 0.7.0

- Add `/lazy` to repeat a user-supplied prompt with a refreshed countdown
  until a duration or today's local time expires. Start immediately when idle;
  otherwise use Pi's native completion boundary. Status and stop are available.
- Phrase follow-ups as extension-owned custom messages. End on new human input,
  abort/error, tool termination, session/branch change, reload, or the 100-prompt
  cap. Do not start a background scheduler or restore active plans on resume.

## 0.6.1

- Expose a read-only pending query on recovery handles; stale/cancelled handles are not evidence that a timer remains armed.

## 0.6.0

- Add guarded error-recovery requests over the in-process event bus, using the existing sleep store/timers and off/ask/allow policy, bounds, caps and headless rules. Automatic recovery treats malformed policy as disabled and rechecks after approval and before firing.
- Recovery wakes carry an owner token and require the original live guard. Reload/session resume discards them instead of replaying stale recovery; ordinary sleeps retain their existing resume behavior.
- Owner cancellation cannot disarm a normal wake that reused its ID. Session start disarms old timers before rearming the selected session.

## 0.5.0

- **Sleep timing is visible everywhere it matters**: the tool result records
  the fire time (`fires at 15:42`), the footer countdown ticks live
  (`zzz 12m/20m`, re-published every 30s instead of freezing after publish),
  `/sleep` lists each wake's set time, and the herdr notice carries when the
  sleep was started: `sleeping 20m (started 15:22) — sleep-1 wakes 15:42`.
- The herdr notice is absolute-clock only and sent once per change, so the
  periodic footer republish never re-sends it (no seq churn against the
  herdr ledger); the countdown removed from the notice was stale-prone.

## 0.4.0

- **herdr state reporting**: while a wake-up is pending in a herdr pane, the
  extension reports the pane `idle` with a notice (`sleeping 20m — sleep-1
  wakes 15:42 · note`) over the same `pane report-agent` contract as
  pi-sudo/pi-selection/pi-ssh-key. Deliberately never `blocked` (herdr's
  blocked means "needs you"), and the claim is released on any run start —
  the wake itself or a user prompt — and on shutdown, so a stale idle report
  can never mask real activity or outlive the session.
- `sleepNotice` builds the message (soonest wake, local clock, truncated note);
  pure and tested.

## 0.3.0

- **Agent wake-ups**: the `sleep` tool ends the agent's turn (`terminate: true`)
  and delivers a `[wake-up]` message into the same session after a delay — the
  replacement for long `sleep <n>` bash commands that only burn the tool-timeout
  budget. Durations reuse the schedule vocabulary (`20m`, `90s`, `1h`); an
  optional note is carried into the wake-up message.
- Permission modes via new `pi-schedule.json` (`sleep.mode`): `allow` (default,
  free use), `ask` (UI confirmation per call, fail-closed without a UI), `off`
  (tool deactivated). Caps: `minDurationMs` (10s), `maxDurationMs` (24h),
  `maxPending` (3). Schema and example files included.
- Wakes persist per session (`schedule/wakes/<sessionId>.json`, pending-only):
  resume re-arms them, a wake that passed while closed is delivered late and
  labelled, forks do not inherit, and firing removes the entry.
- `/sleep` lists pending wake-ups, `/sleep cancel <n|id>` / `clear` cancel them;
  a `zzz <soonest>` footer segment shows while one is pending.

## 0.2.0

- **skdlr integration**: `/schedule link <n|id> --schedule "<cron|natural>"`
  registers a real skdlr schedule whose command is this extension's self-contained
  deliverer (`node <agent-dir>/schedule/bin/deliver.mjs --session <id> --text …`),
  which hands the prompt to the running session over a private inbox socket
  (`schedule/inbox/<sessionId>.sock`, dir 0700, socket 0600). skdlr owns timing,
  the extension owns delivery into the live session.
- Linking is exclusive: a linked action stops using its in-session timer, so it
  cannot fire twice. `/schedule unlink <n|id>` removes the skdlr schedule and
  restores the timer; `/schedule skdlr` shows backend status and linked actions.
- `--queue` on link parks a run that finds no session in
  `schedule/queue/<sessionId>.jsonl` (max 20 entries, 24 h); the next start
  delivers them prefixed `[scheduled <age> ago]` and reports dropped stale ones.
  Without `--queue` a missed run fails visibly (deliverer exit 1).
- Quoted-argument parsing (`splitArgs`): cron expressions like
  `--schedule "0 9 * * 1-5"` and prompts with spaces now survive intact.
- Inbox socket lifecycle: created for long-lived sessions only, removed on
  shutdown, stale sockets cleared on start; oversized payloads and silent
  connections are rejected instead of buffered.

## 0.1.0

- Initial release: `/schedule <interval> "<prompt>"` delivers recurring prompts
  into the live session (normal user message, `followUp` while streaming), so a
  periodic check keeps the session's own context.
- Two scopes: session (`~/.pi/agent/schedule/sessions/<sessionId>.json`, follows
  resume/reload, not inherited by forks) and project
  (`.../projects/<encoded-cwd>.json`). Project actions arm in exactly one session
  — the one holding the project's captain claim — and stay dormant and explicit
  when no captain is claimed, so a project check never fires twice.
- Every tick re-reads the store and re-checks ownership: pause/resume/edit/remove
  and captain handover all take effect without a restart.
- Prompts refused during compaction are parked and flushed on
  `session_compact`/`_failed`; print/json sessions never arm timers.
- `/schedule list|pause|resume|run|remove|export`, plus the `/schedules` alias.
- `/schedule export` prints the equivalent headless `skdlr add …` command per
  action; skdlr is intentionally not a runtime dependency (a skdlr run is a
  separate `pi -p` with its own session and no access to live state).
- Publishes a `schedule` status segment (`<count>·<soonest>`, e.g. `2·14m`).
