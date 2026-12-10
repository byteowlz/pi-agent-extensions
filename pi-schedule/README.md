# pi-schedule

## Timed follow-ups: `/lazy`

```text
/lazy for 2h -- Continue the cleanup and run the tests.
/lazy until 18:30 -- Keep reviewing the changes.
/lazy status
/lazy stop
```

Starts immediately when idle, otherwise waits for the current run to finish.
After each normally completed run, Pi posts the same prompt with a fresh
countdown (for example, **You have 1 hour 35 minutes left.**). It never posts
at or after the deadline and does not interrupt work already running.
`until` uses today's local 24-hour clock on the Pi host; past times are rejected.

One active plan per live session, up to 24 hours and 100 prompts.
`/lazy stop`, a new user message, an aborted or failed run, a terminating
tool such as sleep, or a session/branch change or reload ends the plan.
Follow-ups are attributed extension messages, not new human messages. No
subagents are spawned or permissions changed, and no background job survives
closing Pi. Available in TUI and RPC via the same command.

## Guarded error recovery

`pi-error-recovery` can request a one-shot wait through the internal `pi-schedule:recovery-wake` bus. This uses the same store, timers, `sleep.mode`, duration bounds and pending cap as the sleep tool; print/json sessions cannot arm it. Automatic recovery fails closed on malformed policy and revalidates session/guard/policy after approval and before firing. Requests contain live guard/resume callbacks, not model-supplied actions.

Recovery-owned wakes have an explicit token. Cancellation matches that token, never an ID alone. Reload/resume discards these waits because the original live guard is gone; ordinary sleep wakes still resume normally. `/sleep` lists/cancels both. This integration grants no permission to change models, credentials or user settings.


Recurring prompts delivered **into a live pi session** — `/schedule` — plus the
agent-facing `sleep` tool for one-shot wake-ups.

```
/schedule hourly "check the board"            session scope (this session)
/schedule 30m "review intake" --project       project scope (project captain runs it)
/schedule                                     list both scopes + next run
/schedule pause|resume [n|id] [--project]     pause/resume one (or all)
/schedule run [n|id] [--project]              fire one now
/schedule remove <n|id> [--project]           delete
/schedule export                              print headless skdlr equivalents
/sleep                                        list pending agent wake-ups
/sleep cancel <n|id> | clear                  cancel one / all
```

Intervals: `30m`, `2h`, `1d`, `every 15 minutes`, `hourly`, `daily`, `weekly`.
Minimum 10s (a CLI guard; the store stays authoritative for hand edits).

## Sleep (agent wake-ups)

The `sleep` tool lets the MODEL set a one-shot wake-up instead of running a
long `sleep <n>` bash command: the tool arms a timer and returns with
`terminate: true`, so the agent's turn ends immediately — nothing is blocked,
no tool-timeout budget is burned — and when the timer fires a wake-up is
delivered into the same session, which starts a new run with full context.

A wake-up is **not** a user prompt. It is delivered as a `custom_message`
(`pi-schedule:wake`, `display: true`) with structured `details` (`id`,
`durationMs`, `fireAt`, `wokeAt`, `lateMs`, `note`, `pending`, `nextFireAt`),
so it renders as its own `Wake-up` block — header with the timings, note as the
body — instead of impersonating the human with a "You" bubble. Transcript
consumers see `role: "custom"`; the model still receives the content as a user
turn (that is the only role a provider accepts), formatted as a header plus an
indented note:

```text
[wake-up] sleep-1 · your 20m sleep is over.
Due 13:41, woke 13:41.

Your note (what to check or continue):
  check run B ~07:45; QA ETA 18:35
```

The **note is a resume cue, not a status dump**: it is capped at 280 characters
(`NOTE_MAX_CHARS`), trimmed on a clause boundary, and the truncation is reported
in the tool result. The model's context survives the sleep, and the note is also
read by the human, so restating state, ids or plans only adds a wall of text.
Late delivery is labelled (`ended 35m ago (the session was not running)`), and
the next pending wake is named in the header line.

- Who may call it is config (`pi-schedule.json` → `sleep.mode`, searched `./`,
  `./.pi/`, `~/.pi/agent/`; schema in `pi-schedule.schema.json`):

| mode | behaviour |
|---|---|
| `allow` (default) | the agent calls it freely; caps are the guardrails |
| `ask` | every call is confirmed through the UI; declined calls are blocked, and sessions without a UI fail closed |
| `off` | the tool is deactivated; the model never sees it |

- Caps (also in the config): `minDurationMs` 10s, `maxDurationMs` 24h,
  `maxPending` 3. Config is read at session start; changes apply after
  `/reload` or resume.
- Wakes are stored per session (`~/.pi/agent/schedule/wakes/<sessionId>.json`),
  so resume re-arms them; one that passed while the session was closed is
delivered late on the next start, labelled with its delay. Forks do not inherit
  wakes (new session id), and firing removes the entry — the delivered message
  is the record.
- `/sleep` lists pending wake-ups with countdowns and their set-time
  (`sleep-1 · in 14m · set 15:22 · 20m sleep — note`), `/sleep cancel <n|id>`
  and `/sleep clear` cancel them; the footer shows a live `zzz <remaining>/<total>`
  segment (e.g. `zzz 12m/20m`, re-published every 30s) while one is pending.
- The tool result records the fire time (`fires at 15:42`), so the transcript
  shows both when the sleep was set and when it triggers; a note longer than the
  cue budget comes back flagged as trimmed.
- Status for external consumers: while a wake is pending inside a herdr pane,
  the extension reports the pane **idle** with a notice — `sleeping 20m
  (started 15:22) — sleep-1 wakes 15:42 · check the build` — via the same
  `pane report-agent` contract as pi-sudo/pi-selection/pi-ssh-key. Absolute
  clock times only, sent once per change: the notice cannot go stale and the
  periodic footer republish never re-sends it. It is never `blocked` (herdr's
  blocked means "needs you"; a sleep does not), and the claim is released on
  any run start (the wake itself, or a user prompt) and on shutdown, so a
  stale report can never mask real activity or outlive the session.
- Absolute calendar times and wake-ups that must reach a session across machines
  remain skdlr's job (`/schedule link`); `sleep` is the in-session nap.

## Why this is not part of the captain

A schedule is a *general* capability: any session may want a periodic nudge
("re-check the failing test", "summarize new issues"). The captain is a
*designation* about intake ownership. They meet at exactly one point — **who
runs the project-scoped checks** — so this extension reads the captain's claim
file and nothing else. There is no import, no dependency, and no captain
requirement: without a captain, project schedules are simply dormant.

## Scopes

| scope | store | arms in |
|---|---|---|
| `session` (default) | `~/.pi/agent/schedule/sessions/<sessionId>.json` | that session, on resume/reload |
| `project` (`--project`) | `~/.pi/agent/schedule/projects/<encoded-cwd>.json` | the session holding the project's captain claim |

`<encoded-cwd>` uses pi's own `--<path>--` session-directory encoding, and the
claim file read is `~/.pi/agent/captain/<encoded-cwd>.json` — the format
pi-session-tools' `/captain` writes.

Rules that prevent double-firing:

- A project action is **dormant** until a captain is claimed, and then runs in
  **exactly one** session — never in every session that happens to sit in the
  directory.
- Every tick re-checks: pausing, editing, removing, or a captain handover takes
  effect without a restart. A former captain stops on the next tick and says so.
- Forks get a new session id, so session-scoped schedules are **not** inherited
  (a fork must not double-fire the parent's checks).

## Delivery

A scheduled action becomes a normal user message (`deliverAs: "followUp"` while
streaming), so the session keeps its own context — that is the entire point
versus a headless run. A prompt refused during compaction is **parked** and
flushed when compaction ends instead of being dropped. Print/json sessions never
arm timers.

## skdlr (optional, first-class)

skdlr owns the **timing** (cron, "weekdays at 09:00"); this extension owns the
**delivery** (into the running session, with its context).

```
/schedule link 1 --schedule "0 9 * * 1-5"          link an action to skdlr
/schedule link 1 --schedule "0 9 * * 1-5" --queue  park a missed run instead of failing
/schedule unlink 1                                 remove it, timer comes back
/schedule skdlr                                    backend status + linked actions
```

Linking is **exclusive**: a linked action stops using its in-session timer, so it
can never fire twice. Unlinking restores the timer.

### Why the command is a deliverer, not `pi -p`

A skdlr schedule runs its own process. `pi -p "…"` there would open a *different*
session: no context, no compaction state, no queue — "check the board" would mean
something else. Instead, linking registers this command:

```
node <agent-dir>/schedule/bin/deliver.mjs --session <id> --text "<prompt>" [--queue]
```

`deliver.mjs` is written by the extension at session start: self-contained Node,
no imports, absolute paths, so a systemd user unit with a minimal environment can
run it. It hands the text to the session's **inbox socket**
(`<agent-dir>/schedule/inbox/<sessionId>.sock`, dir 0700, socket 0600, one JSON
line each way) and exits 0/1.

| situation | behaviour |
|---|---|
| session running | delivered into the session (parks across compaction) |
| session gone, no `--queue` | exit 1, skdlr records the failure — visible, not silent |
| session gone, `--queue` | parked in `schedule/queue/<sessionId>.jsonl` (max 20, 24 h) |
| queued and session returns | delivered on start, prefixed `[scheduled 5m ago]` |

So a link is a real integration rather than an exported snippet: cron timing, live
delivery, explicit failure, and bounded catch-up.

Everything else stays standalone — with no skdlr installed, `/schedule` is a
plain in-session timer and `/schedule skdlr` says the backend is unavailable.

### Export (still available)

`/schedule export` prints the *headless* `skdlr add … 'pi -p "<prompt>"'` command
per action, for checks that genuinely belong in their own session. Different
semantics on purpose: use `link` for a nudge to this session, `export` for a
standalone run.

## Limits

- Intervals are wall-clock from arming, not calendar-aligned (no "at 09:00") —
  that is exactly what `link` delegates to skdlr.
- A crashed session does not catch up on missed ticks of in-session timers;
  `next` reflects the last recorded run. `--queue` links are the catch-up path.
- The inbox is one-user-only by file permissions; it is not a network service.
