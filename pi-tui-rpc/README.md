# pi-tui-rpc

Drive **one** pi session from the TUI and external RPC clients at the same time.

pi's `--mode rpc` and the interactive TUI are mutually exclusive process modes, and two
processes on one session file diverge. This extension runs inside a **TUI-mode** pi process,
opens a Unix-socket JSONL server, and bridges external frontends (oqto) onto the same live
session — the TUI stays fully usable throughout.

> **Spike status (piext-6j02).** This is the bridge-era mechanism for dual frontends. pi 2's
> multiple presentation attachments per Session replace it; keep it disposable behind the
> runner's PiTranslator.

## How it works

```text
herdr pane                     oqto runner                  oqto frontend
┌────────────────┐   unix sock  ┌───────────────────┐        ┌──────────────┐
│ pi (TUI mode) ─┼──────────────┤ PiTranslator      ├─canonical─► rich UI     │
│ + pi-tui-rpc   │              │ (transport choice)│        └──────────────┘
│  input lease:  │              └───────────────────┘
│  TUI ⇄ remote  │
└────────────────┘
```

- **Outbound**: pi extension events (`agent_start/end`, `turn_start/end`,
  `message_start/update/end`, `tool_execution_*`, `model_select`, `thinking_level_select`,
  compaction events, `input`, `session_start/shutdown`) are fanned out to every connected
  client as JSONL frames.
- **Inbound**: a small command set (below). Prompts are injected with
  `pi.sendUserMessage`, so they appear in the TUI as user messages and vice versa — both
  surfaces always show the same conversation.
- **Input lease**: the TUI owns input by default. A connected client that asks gets input at
  once (`PI_TUI_RPC_LEASE_CONFIRM=1` asks the terminal first); the TUI takes it back instantly
  by just typing. Lease changes are broadcast and shown in the TUI status bar.

## Protected human input (draft)

`private_human_ui_v1` adds negotiated, live-controller-bound secret/choice
presentations. Answers go only to the requesting extension; observer frames,
state, history and errors never contain the answer. See
[the shared interaction contract](../runtime-interactions/README.md). This is
personal bridge presentation, not Core permission authority or completed managed-client
support. `private_human_ui_control_v1` exposes the same domain request/status/revoke
operations; kyz custody is bound to host-only live controller identity, never inherited
by another UI or inferred from a client-supplied owner string. Raw TUI typing reclaims
input before submission. Check with `just --working-directory pi-tui-rpc check`.

## Quick start

```bash
pi -e ./pi-tui-rpc/index.ts --no-session
# in another shell:
node pi-tui-rpc/test-client.mjs "$PI_TUI_RPC_SOCKET" \
  --send '{"id":"1","type":"prompt","message":"Reply with exactly: PONG"}' --wait-settled
```

### RPC parity

Command names, arguments and response shapes mirror pi's RPC mode: session
(new_session, switch_session, fork, set_session_name), observation
(get_entries, get_tree, get_fork_messages, get_last_assistant_text,
get_session_stats, get_commands), models and thinking (incl. cycle_model,
cycle_thinking_level, get_available_thinking_levels), bash/abort_bash, and
compact. The `hello` frame lists every supported type (`commands`). Commands
pi's extension API cannot back (clear_queue, queue modes, auto-compaction /
auto-retry settings, export_html on some installs, extension_ui_response)
answer `success: false` with an `unsupported:` error.

### Install

This extension imports the host-neutral consumer package at
`../runtime-interactions` and the `ajv` runtime dependency. Deploy both with the
extension; `just install` / `just install-all` copy them into
`~/.pi/agent/extensions/` automatically. Copying only this directory leaves Pi
failing to load with `Cannot find module '../runtime-interactions/wire.js'`.
`just verify-install` simulates the deploy and checks relative imports, `ajv`
resolution and the pinned protocol manifest.

### Model commands

- `get_available_models` → `{ models: [...] }` in pi RPC shape (session-scoped models when configured).
- `set_model { provider, modelId }` → switches the live session's model.
- `set_thinking_level { level }`.

### Lease

Remote lease requests are granted immediately; the terminal revokes on any interactive keystroke. A lease belongs to one socket connection and lasts until that connection releases it, disconnects, the terminal types or the session changes; there is no time limit. Set `PI_TUI_RPC_LEASE_CONFIRM=1` to require a TUI confirmation (shared terminals); without a terminal to ask, that setting refuses. When the terminal is asked, the dialog auto-denies after 120 seconds so an unattended session cannot wedge on it; set `PI_TUI_RPC_TAKEOVER_TIMEOUT_S` (seconds; `0` = wait indefinitely) to tune it.

### Socket path

- `PI_TUI_RPC_SOCKET` env var (set by the oqto runner per session), else
- `${TMPDIR}/pi-tui-rpc-<pid>.sock` on macOS (a private per-user directory).
- `${XDG_RUNTIME_DIR}/pi-tui-rpc-<pid>.sock` on Linux when that directory is owned by
  the user with mode 0700 (systemd: `/run/user/<uid>`); otherwise `${TMPDIR:-/tmp}`.
  The shared `/tmp` is refused by an Oqto Runner as a socket root.

### Runtime interaction adapter (provisional)

`interaction-port.ts` and `interaction-adapter.ts` add capability-gated ports for
commands, queue, permission presentation and error projection. They are **not
wired** into the socket yet: dispatch and queue return honest `unavailable`
results until a public Pi SDK seam exists, and permission presentation waits for
Core's generated DTOs. See `docs/runtime-interaction-adapter.md`.

### One placement-neutral contract

`interaction-runtime.ts` exposes `createInteractionRuntime(ports, admission)`, a
socket-free dispatcher over the vendored DTOs. The personal bridge and a managed
runner producer satisfy the same ports, so Oq/oqt/CLI surfaces use one dialect:
commands, queue snapshot/actions, permission decisions and receipts, errors and
events. Absent ports stay unavailable, decisions are deny-by-default and
one-shot, and a presenter answer is never a grant. See
`docs/runtime-interaction-adapter.md`.

Terminal consumers get the same contract as plain text: `interaction-terminal.ts`
renders the command palette, permission prompt (expiry/cancel, deny-by-default),
queue state/actions with CAS, error list and event/status notices, and builds the
canonical requests from a terminal choice. oqt TUI/CLI, Oq and a managed runner
all use one dialect.

### Session announce (oqto-0dfq)

On `session_start` (start/new/switch/fork/resume, not `reload`) the bridge sends
one fire-and-forget hint to the personal Runner over a private Unix stream
socket: `$OQTO_SESSION_ANNOUNCE_SOCKET`, else
`<socketDirectory()>/pi-session-announce.sock`; if that is missing,
`<socketDirectory()>/oqto-session-announce.path` (0600 same-uid one-line pointer
written by a Runner whose configured socket root differs) is tried once. The v1 JSONL payload is
`{v,kind:"session_announce",reason,session_file,session_id,cwd,pid,live_socket,previous_session_file}`
with canonical absolute paths (`previous_session_file` is the canonical fork parent
or null); the Runner still performs its own header/
ownership/root/pin checks, so the hint is never authority. Sends are detached,
retry at most three times over ~1 s, and are silent when no Runner listens; the
5-minute discovery sweep remains the fallback. The Core v1 bundle is vendored at
`pi-tui-rpc/protocol/session-announce/` (Core `aca578c0`, manifest
`1b64d257…`, fixtures `f3ee5d03…`) with fixture-parity tests and a gate check.

### Native source-result frames

`runtime_interactions_source_v1` is advertised separately from engine
availability. After the normal `interaction_negotiate`/v1 acceptance, a client
may send `{"type":"interaction_source","request":…}`; the bridge answers with a
generated-schema `interaction_source_response` or an `interaction_source_status`
(`invalid_request`, `not_negotiated`, `source_unavailable`, `source_changed`,
`authority_denied`, `unsupported_operation`). Source identity is only the native session id plus the
source runtime epoch; there is no public binding or host authority on this
boundary. Served to any negotiated connection: capabilities, command catalog
(registered extension commands, prompt templates and skills, plus the built-ins
the bridge performs as typed operations: name, thinking, model, compact, reload,
new; terminal-only built-ins are not listed, hence `partial` coverage), queue snapshot, error list and an unavailable receipt lookup.
Served only to the connection holding the input lease: `command_dispatch`, which
names a catalog command id for an issued generation and keeps arguments verbatim.
Its receipt says `started`, never `handled`; nothing replays, so a host must not
resend an uncertain request. Everything else refuses without effects. See
`docs/runtime-interaction-adapter.md`.

### Reloading every live Pi

`/reload-when-idle` (also behind the `reload` command) reloads a Pi now, or queues it until
its turn finishes. To reload every Pi on a machine:

```bash
just reload-all             # or: node pi-tui-rpc/reload-all.mjs [--dry-run] [--json]
just reload-all --legacy-herdr --wait
```

Pis that still run an older pi-tui-rpc (no `reload` in their hello) cannot reload over the
socket. `--legacy-herdr` types `/reload` into their herdr pane, only when the Pi is idle and its
input box is empty, so a draft is never submitted; `--wait` re-checks working ones until
`--timeout` seconds (default 1800). After one reload they carry the socket command. `--legacy-only` skips Pis that
already have it (a follow-up pass), `--pid <n>` targets one Pi.

## Protocol (v0)

Strict JSONL: LF (`\n`) is the only record delimiter; a single trailing `\r` is tolerated.

### Commands (client → extension)

| Command | Fields | Notes |
| --- | --- | --- |
| `prompt` | `message`, `streamingBehavior?` (`steer`\|`followUp`) | Error when streaming without `streamingBehavior`. While pi compacts: parked, replies `{delivered:"parked_compacting"}`, flushed in order when compaction ends (cap 50) |
| `steer` | `message` | Error when idle; error while compacting |
| `follow_up` | `message` | Error when idle; error while compacting |
| `abort` | — | Requires the lease |
| `get_state` | — | Mode, cwd, session ids/name, routing description, model, thinking level, streaming, `isCompacting`, lease, optional source-owned `interactionRuntimeGeneration` and current `contextUsage` |
| `get_messages` | — | Current branch entries |
| `lease` | `action: request\|release` | Granted at once; confirm dialog only with `PI_TUI_RPC_LEASE_CONFIRM=1` |
| `reload` | — | Reload extensions, skills and settings now when idle, or once the current turn and compaction finish. No lease; nothing reaches the model. Replies `{reload:"reloading"\|"queued"\|"already_pending"}`; broadcasts `reload` events (`queued`, `reloading`, `failed`). Hello capability `reload_when_idle_v1` |

Responses: `{"type":"response","id":…,"command":…,"success":…,"data"|"error":…}`.

### Events (extension → client)

- `{"type":"hello","v":0,"pid":…,"lease":…}` on connect
- `{"type":"event","event":"<pi event>","data":…,"ts":…}` for fanned-out pi events
- `{"type":"lease","owner":"tui"|"remote","reason":…}` on every ownership change

Event payloads are bounded so one event never disconnects clients:

- `turn_end` carries its documented fields (`message`, `toolResults`, ids,
  `outcome`) but not pi's handler plumbing (`context`, `entries`, `continue`);
  `context` is the whole conversation.
- Inline image `data` is replaced by `omittedBytes`; the image block, its type
  and MIME type stay.
- An event still over 512 KiB keeps only its small identity fields (for example
  `toolCallId`, `toolName`, `outcome`) plus `omitted: {reason, bytes}`.
- A client that falls behind receives only the newest pending `message_update`
  (each one repeats the whole partial message), delivered before the next frame
  so order holds. A client that falls more than 1 MiB behind on other frames is
  still disconnected.

### Lease rules

- `tui` is the default owner; observation commands (`get_state`, `get_messages`) never need it.
- Input commands (`prompt`, `steer`, `follow_up`, `abort`) require `owner === "remote"`,
  otherwise they fail with `lease_denied:tui_owns_input`.
- Remote takeover is granted at once. The socket is private to this OS user, so a prompt
  would not stop that user's own processes; it only interrupts. `PI_TUI_RPC_LEASE_CONFIRM=1`
  asks the TUI user first.
- Any TUI-typed input instantly reverts ownership (`reason: "tui_input"`).

## Limitations (spike)

- **No authentication.** The socket shares the pi process's trust domain (same user).
  The oqto runner must place it in a session-scoped directory; never expose it on TCP.
- **Single writer.** One lease, no multi-writer arbitration.
- **TUI-only interactions stay TUI-only.** Built-in interactive commands, `ctx.ui.custom()`
  components, and tool approval dialogs render in the TUI; remote clients observe
  compaction/status but answer dialogs at the terminal.
- **pi 0.74 extension API.** The fanout list matches the pinned API; `agent_settled` is
  registered forward-compatibly (silently unused on 0.74, delivered on 0.85+). Idle detection
  uses `ctx.isIdle()`. Re-check the fanout list when oqto bumps its pi pin.
- Fork/tree navigation and session switching are intentionally out of scope (command-context
  only, idle-restricted; defer to the runner).

## Tests

```bash
bun test pi-tui-rpc          # unit tests (lease, dispatch, protocol, hub)
bun run check                # lint + typecheck
```

Live E2E is driven with `test-client.mjs` inside tmux against a real pi TUI; see
piext-6j02 for the scripted proof. Verified on pi 0.85.1 (2026-09-07):

- Remote prompt streamed the full event stream; the TUI showed the same exchange.
- TUI-typed input streamed to a connected observer while it stayed idle-safe (simultaneity).
- Lease: remote takeover via TUI confirm dialog; TUI typing reverted ownership
  (`tui_input`); remote prompt without the lease failed with `lease_denied:tui_owns_input`.
- Streaming: mid-turn prompt without `streamingBehavior` errored; `steer` was accepted and
  its text delivered into the conversation (final answer contained the steer marker).
- Session-file run: 8/8 JSONL lines valid; both the remote and the TUI user messages plus
  both assistant replies persisted by the single writer.

### Current context observation

`get_state.contextUsage`, when available, is `{ "tokens": 42, "contextWindow": 100 }`
from Pi's `ctx.getContextUsage()`. It is a current-context estimate, independent of
`get_session_stats.tokens` lifetime totals. Only the token count and its paired,
possibly routed window are forwarded, not provider configuration. Explicit null
tokens mean unknown (for example after compaction); missing usage is omitted.
Known zero and over-window counts are preserved. Replace the entire observation
on every snapshot; never substitute a catalog model's window or keep old usage
when the next state omits it. No extra RPC or input lease is needed.

### Session routing description

`get_state` includes `sessionDescription` (or `null`) — routing metadata written
by pi-auto-rename as a custom session entry (`pi-auto-rename:description/v1`):

```json
{
  "description": "Reviewing Herdr socket title-sync; needs a second pair of eyes",
  "topics": ["herdr", "pi-agent-extensions"],
  "by": "agent",
  "updatedAt": "2026-10-20T19:00:00.000Z",
  "revision": 3
}
```

When pi-auto-rename appends a new description it emits
`pi-auto-rename:described/v1`; the hub broadcasts it as a
`session_described` event, so routing clients can update without polling the
session file. Treat it as an untrusted hint: it is metadata, never authority.
