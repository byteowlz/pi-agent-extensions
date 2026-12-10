# pi-session-tools

Session ownership and terminal presentation are separate. `/side` and `/btw`
validate the current backend: Herdr wins inside tmux; plain tmux opens a detached
window with `pi --fork`. Failed active-context validation never falls through.
Oqto-managed sessions block local spawning until an authorized runner adapter is
bound. Subagent lifecycle, navigation and messaging currently remain Herdr-only;
tmux side-window support does **not** imply those capabilities are implemented.

Optional introspection contributes route owner/presentation/reason and effective
spawn policy to `self_reflection { info: "all" }` through a versioned event query.
No credentials, prompts or private transcripts are contributed. The snapshot
includes `spawnEnabled`, effective `allowMode`, allowance, selected loadout,
allowlist source/patterns, kinds, timeout policy and `availableSubagentModels`
(provider/model identifiers with registry credentials and effective allowlist).
Lists are bounded; counts and truncation flags report omissions. Model eligibility
is not a claim that the current backend can launch it.

Settings changed through `/subagent` send a compact, hidden agent-context hint
without starting an extra model turn or adding a JSON dump to the transcript.
Full diagnostic details remain available through introspection. External policy
changes are detected before the next model request. Registry refreshes, model
availability/count/order changes, equivalent policy-list ordering and no-op/invalid
commands do not produce notices. Policy checks do not enumerate the model registry. Choosing
`mode auto`, `noconfirm`, or applying an auto-mode loadout also enables spawning;
explicit `off` still disables it until you enable it again. Other spawn gates
remain enforced.

This source rename does not migrate existing live extension installs. The
`subagent-config.json` and persisted session-state locations are retained because
they describe the feature rather than a backend. Update explicit extension paths
and manifests when deploying; do not load both the old and renamed entry points.

Spawned Pi sessions receive `[sub] Title [readable-id]` immediately via explicit
`--name` and a fresh `--session-id`. The spawning agent provides the title with
`tabLabel` (otherwise a bounded task excerpt is used). The readable id belongs to
the child session: it is always part of the Pi session name (so `pi -r` and
side-by-side children stay distinguishable), while the Herdr **tab label**
leaves it out by default (`[sub] Title`). Set `"tabLabelStyle": "session"` in
`subagent-config.json` to give the tab the full session name instead. Canonical
naming is supplied by the collection's `pi-auto-rename` module; include that
directory when deploying. `pi-auto-rename`'s own `readableIdSuffix` setting does
not govern subagent names, and `syncTabTitle` is off unless you enable it.

Every confirmed `pi` launch also records an explicit delegation edge: the child
Session id the launcher generated, the authoring Session id and herdr's start
confirmation. It is additive in `~/.pi/agent/subagent-state/<parent>.json` and
projected as a bounded, owner-only sidecar next to the exact parent Session file
(`<session-file>.relations.json`) so a reader confined to a native session root
needs no other path. Cancelled, failed, ambiguous and non-Pi launches claim
nothing; older rows keep no edge and are never reconstructed from names, cwd or
time. See `docs/session-delegation-contract.md`.

Subagent tabs target the live calling pane's workspace explicitly, never the
workspace currently focused by the user. Missing or changed calling-workspace
identity fails closed. No worktree is needed. This is workspace membership, not
native parent-agent subtree nesting (unsupported by the installed Herdr API).
Non-Pi kinds get the Herdr label but not unsupported Pi session-name flags.

Herdr-flavored tools for pi: delegate a task to a new pi subagent in a fresh
herdr tab, and fork the current session into its own named tab to steer it in a
different direction. (Both capabilities are herdr-specific — they drive the
herdr CLI to create tabs/agents.)

You (the user) stay the decider: spawning is gated by a config file (kill
switch, model allowlist, concurrent allowance), and an approval prompt is shown
before each spawn unless you turn it off.

## Install

The extension lives in the global auto-discovery directory:

```
~/.pi/agent/extensions/pi-session-tools/index.ts
```

Reload pi (`/reload`) to pick it up. It works in any herdr-managed pi session.

(The published source lives in the `pi-agent-extensions` repo under
`pi-session-tools/`; `~/.pi/agent/extensions/pi-session-tools` is a deployed copy
of it.)

## Tool

### `subagent`

A single consolidated tool with an `action` enum, so it stays light in the
agent's context. Default is `spawn`.

| action | description |
|--------|-------------|
| `spawn` (default) | Delegate a task to a NEW subagent in a fresh herdr tab |
| `list` | List the subagents this session spawned + status |
| `info` | Return the compute / data-residency / cost catalog + loadouts |

`spawn` parameters:

| param | required | description |
|-------|----------|-------------|
| `task` | yes | What to delegate to the subagent |
| `kind` | no | herdr agent kind, e.g. `pi` (default), `claude`, `codex` |
| `model` | no | pi model id (for `kind=pi`). Defaults to the current model |
| `loadout` | no | Named loadout that gates/chooses the model (see "Model catalog") |
| `tabLabel` | no | Title for the new herdr tab (task excerpt if omitted) |
| `cwd` | no | Working directory. Defaults to the current directory |

`spawn` flow (via the herdr CLI):

1. `herdr tab create --label <label> --cwd <cwd> --no-focus`
2. `herdr agent start <name> --kind <kind> --pane <pane> [-- --model <model>]`
   (`--model` is passed only when `kind=pi`)
3. `herdr agent prompt <name> "<task>"` (async — no `--wait`). The task is
   prefixed with a one-line notice stating that this session is a subagent whose
   final message the parent reads, so the child never mistakes itself for the parent.

The subagent is named `sub-<random>`, so it is counted and listed.

## Model catalog

The extension reads a byteowlz **model catalog** (independent of eavs/pi) at
`~/.pi/agent/model-catalog.json` (configurable via `catalogPath` in
subagent-config.json). It carries per-provider/model metadata
(`dataResidency`, `zdr`, `costType`, `spawnKind`, `tags`) + named `loadouts`
+ `policy`. It is layered, most-specific wins:

1. global `catalogPath`
2. `<cwd>/.pi/model-catalog.json`
3. `<cwd>/model-catalog.json`

Loadouts resolve to a set of allowed model ids + spawn kinds, which gates
`subagent` spawning (e.g. `local`, `data-privacy`, `fixed-cost`,
`per-token`). `subagent` with `action=info` surfaces the catalog to the agent.

> Keys are never stored in the catalog — only references (`env:VAR` /
> `keychain:<name>`), resolved against the system keychain by eavs or by the
> extension when eavs is absent.

## Commands

### Main-work handoff

- `/handoff` — the current agent writes a focused brief, then starts a **fresh
  session in this tab and cwd**. The old session remains saved for resume.
- `/handoff <dirname>` — write the brief, then start a **fresh selected CLI
  (Pi by default) in a new Herdr tab** in that directory. The old tab stays open but stops working on the task.
- `/handoff --agent agy` — hand off to AGY in a **new Herdr tab in this cwd**.
  `--agent claude`, `--agent codex` and other kinds supported by the installed
  Herdr work the same way. A non-Pi CLI cannot replace Pi inside its process.
- `/handoff --continue <dirname> -- <instructions>` — brief a separate workstream
  in a **fresh Herdr tab**, and keep the main work in the source session. If no
  directory is given, the new tab uses the current cwd; it never replaces this tab.
- `/handoff cancel` — cancel a pending request; cannot undo an already-dispatched
  launch.

Absolute paths, `~/...`, explicit relative paths and existing sibling directory
names work. Quote paths with spaces when adding options/instructions (old whole-path
commands still work). Ambiguous names are rejected; no new directories, worktrees
or checkouts are created.

```text
/handoff --agent agy -- Continue the main work here.
/handoff --agent agy --yolo -- Continue without native permission prompts.
/handoff repo --agent codex --yolo --model native-model-id -- Finish the tests.
/handoff repo --agent codex --model native-model-id -- Focus on tests.
/handoff repo --agent claude -- Review the current changes.
/handoff --continue ../docs-repo -- Review the installation guide for stale examples.
/handoff repo --model provider/model -- Focus on tests; do not deploy.
/handoff "repo with spaces" Focus on the CLI first.
/handoff --model provider/model -- Continue here with the selected model.
/handoff -- Preserve this extra instruction in the same-tab handoff.
```

Options must precede prompt prose; `--` makes everything after it literal prompt
text, including quotes, newlines and option-looking words. Extra instructions
are capped at 8 KiB UTF-8, included in composition, and appended verbatim to the
saved brief and successor prompt even if the composing model omits them. The
combined brief stays within the existing 32 KiB limit.

**For Pi**, `--model` accepts an exact registry `provider/model` ID, including model IDs with
slashes. It selects the successor, not the composing agent, and is pinned to the
human request rather than delegated to the model. No override retains the current
model. Unknown models fail rather than choosing a substitute. Current-tab mode
selects through the fresh extension instance before kickoff, without changing the
old session or global model defaults. Registry eligibility does not guarantee backend
availability or credentials. Its internal start requires a live fresh
session and is not replayable from saved metadata after resume/reload.

**For other CLIs**, omit `--model` to use their own configuration. AGY, Claude
and Codex accept an explicit native model ID/alias via `--model`; it is not looked
up or translated through Pi. Other kinds currently reject explicit model overrides
rather than silently dropping them. Receipt model `native-default` means the
CLI controls selection, **not** that Pi observed which model it chose.

`--yolo` is an explicit opt-in for **this successor process only**. It bypasses
native approval checks; Codex also disables its own command sandbox:

| Target | Native launch flag |
|--------|--------------------|
| AGY, Claude | `--dangerously-skip-permissions` |
| Codex | `--dangerously-bypass-approvals-and-sandbox` |
| Pi and other targets | Rejected until a corresponding mode is verified |

Omitting `--yolo` adds no bypass flag and leaves the CLI configuration unchanged.
Only the command option can enable it, not briefing text, prose after `--`, or
model-supplied tool parameters. Duplicates and `--yolo=...` forms are rejected. The explicit
mode appears in composition and the structured handoff receipt; cancellation,
replay protection, task scope and spawn limits still apply. No global config,
parent SSH/sudo grant or unrelated approval policy is changed. Old/unsupported
native flags fail normally; no weaker mode or retry is substituted.

This does **not** establish or weaken outer sandbox containment. Herdr-daemon
children do not automatically inherit the caller sandbox. Runner-owned Oqto
sessions remain blocked until an authorized, sandbox-bound Runner launch adapter
exists; `--yolo` never enables a host-Herdr fallback. Use native bypass modes only
within an appropriately controlled environment.

Mapping evidence: installed `agy --help` / `claude --help`; official Codex CLI
reference (YOLO bypasses approvals and sandboxing, unlike `--full-auto`):
https://developers.openai.com/codex/cli/reference/

Kinds are pinned to the human command and checked against bounded read-only
`herdr agent start --help` discovery before composition and dispatch. Unknown
kinds, malformed discovery and unsupported model options fail closed without a
substitute or arbitrary executable fallback. An `fx` kind works only if the installed
Herdr supports it; this extension does not install/add a Herdr adapter. Backend
startup/authentication may still fail after discovery. Other CLIs load their own
instructions, credentials and permission/sandbox settings: no Pi API keys, tool
policies, session IDs or native Pi delegation edges are copied or invented.

The current model composes the handoff from its context: goal, decisions,
constraints, source/uncommitted state, checks and next steps. Its `handoff` tool
accepts only the command's one-use `requestId` and a nonempty Markdown `briefing`
(up to 32 KiB UTF-8). The brief is saved outside repositories at
`~/.pi/agent/handoffs/<requestId>/handoff.md` (0700 directory, 0600 file), and is
also the successor's initial prompt. **Neither mode copies/forks the conversation
or transfers unrelated connections, cached sudo approvals or new authority.**
New-tab SSH access can share the current agent socket as described below. The destination's normal
context and instructions load as usual.

Current-tab replacement runs after the composing agent settles, through a fenced
internal `/handoff-apply` command and Pi's `newSession` API. It works without a
terminal supervisor. The explicit `/handoff` command is approval for its exact,
request-bound successor; there is **no second spawn-confirmation prompt**, even in
confirm/timeout mode. It does not change the allow mode for ordinary subagents.
New-tab handoff uses the **command-pinned CLI** and Pi model or native CLI selection,
without applying delegation-only kind/model/loadout allowlists or substituting a
different target. Pi without a current model or explicit override fails instead of
guessing; other CLIs do not require a selected Pi model. Ordinary subagents retain
their kind/model gates.
New-tab launches respect the existing spawn switch, allowance check and exact
start validation. They are labelled `[handoff]`, not given the side-task notice.
With `--continue`, the source doesn't track or supervise the new session: it
isn't listed as a subagent, doesn't occupy a subagent slot, and sends no automatic
results or completion notices back. The flag must be in the command, not in the
briefing or the instructions after `--`. Plain `/handoff` keeps its existing
transfer and tracking behavior.
New-tab mode is currently Herdr-only; tmux and Runner-owned sessions fail closed
rather than falling back to unsupervised execution.

The tool returns structured `ok`, `mode`, `kind`, `yolo`, `sourceContinues`, `status`, `requestId`, `cwd`,
`handoffFile`, and (for new tabs) the existing structured spawn receipt in
`launch`; failures include `error.code`/`message`. `queued` is preparation, **not**
a completed current-tab switch. An uncertain launch or failed prompt submission
is never reported as completed or retried automatically. Briefs are retained for
recovery; inspect the receipt and use the existing child before requesting another
handoff. Reload/session replacement invalidates unused requests.

Verification: `just test-handoff` exercises both modes, structured results,
permissions, cancellation, replay, target replacement, failed/uncertain launch and
prompt receipts with synthetic files and a fake Herdr CLI. Isolated native Pi RPC
fixtures additionally verify model selection after replacement with no inference,
real user history or live tabs. Cross-CLI argv/receipts use fake Herdr, not live
AGY/Claude/Codex processes. Actual live-session/UI operation remains a separate
deployment check.

`/captain` — per-project intake ownership + scheduled actions (see [Project captain](#project-captain)):
`/captain` · `claim [label]` · `release` · `who` · `route <text>` · `schedule <interval> "<prompt>"` · `actions` · `pause` · `resume` · `run` · `unschedule` · `export`

`/subagent` — config + **per-session** settings + lifecycle:

| command | effect |
|---------|--------|
| `/subagent status` | Show config + per-session state + active subagents |
| `/subagent on` / `off` | Enable / disable **agent-initiated** spawning (kill switch) |
| `/subagent mode <auto\|confirm\|timeout>` | Set **this session's** allow mode; `auto` also enables spawning |
| `/subagent decide <allow\|deny>` | What a timed prompt does when it times out |
| `/subagent timeout <ms>` | Timed prompt's auto-decide delay (default 60000) |
| `/subagent max <n>` | Set **this session's** concurrent allowance (`0` = unlimited, `default` = fall back to config) |
| `/subagent list` | List subagents this session spawned + their status (incl. done/closed) |
| `/subagent history` | Durable record of this session's finished/closed subagents (outcome + end time) |
| `/subagent close <name>` | Close a subagent's tab (kills it) |
| `/subagent reset <name> [task]` | Interrupt a subagent and (optionally) re-prompt it |
| `/subagent models` | Open the **fuzzy allowlist palette** (scoped view + loadouts + fuzzy search) |
| `/subagent models add <glob>` | Allow a model pattern (repeatable) |
| `/subagent models remove <glob>` | Remove an allowlisted pattern |
| `/subagent models list` | Show the allowlist + loadouts |
| `/subagent models clear` | Empty the allowlist (allow all) |
| `/subagent models loadout <save\|load\|delete\|list> [name] [local\|global]` | Manage named model presets (two scopes) |
| `/subagent models allow-global <on\|off>` | Let this session use/hold global loadouts |
| `/subagent models force <name\|off>` | Pin this session to a loadout |

### Allow mode (per session)

`/subagent mode` controls how a spawned subagent is approved:

- **`auto`** — no prompt; spawn immediately.
- **`confirm`** — ask the user; expiry auto-**denies**. The wait is bounded by
  `confirmTimeoutMs` (default 60 s; `0` restores the old wait-indefinitely
  behaviour). An unattended session can no longer wedge on a spawn prompt —
  the agent gets a "Spawn cancelled by the user." tool result and can continue
  or ask you to raise the allowance.
- **`timeout`** — ask the user, and after `confirmTimeoutMs` the session
  **auto-decides** to `allow` or `deny` (set with `/subagent decide`).

Both modes also deny immediately if the tool call is aborted (Esc during a
  run, `/subagent` retries after a session switch, etc.).

In `confirm` and `timeout` modes the prompt offers three actions:
**y/Enter** allow, **n/Esc** deny, and **m** change model — a fuzzy picker over
all available models that approves the spawn with the picked model for just this
spawn (shown when the kind consumes a model, i.e. `pi`). While the picker is
open the countdown is suspended; Esc returns to the prompt with a fresh countdown.

The mode, decision, timeout and allowance are stored **per session** (keyed by the
pi session id), so each session gets its own policy and it survives a resume/reload.

### Model allowlist palette + loadouts

`/subagent models` opens a **fuzzy allowlist palette** — no mega-list. The
empty view is scoped by default: it shows only what's allowed plus the
available **loadouts** (catalog tag scopes like `local`/`data-privacy`, plus
config/session pattern presets). **Type** to fuzzy-search the full model
catalog (name, `provider/id`, tags) — results are capped, and a
`provider/*` row appears when your query names a provider prefix.

Keys: **space**/**Enter** toggle a model without closing (Enter advances for
fast multi-add), **Enter on a loadout applies it** as the whole allowlist,
**Esc saves & closes**, **ctrl+r** reverts to what you started with.

```
/subagent models loadout save  cheap            # save current allowlist as a LOCAL loadout
/subagent models loadout save  cheap global     # save as a GLOBAL loadout
/subagent models loadout load  cheap           # apply (local first, then global if allowed)
/subagent models loadout delete cheap [local|global]
/subagent models loadout list                  # show local and global loadouts
```

Loadouts are named presets. There are **two scopes**: **global** (shared across
sessions, stored in `~/.pi/agent/subagent-config.json`) and **local** (per
session, stored in the session state file). A loadout is either a plain pattern
array (`["rtx6000/deepseek"]`) or a full preset object that also pins the allow
mode, concurrent cap and allowed kinds when applied:

```json
"loadouts": {
  "local":  ["rtx6000/deepseek"],
  "smart":  { "models": ["openai-codex/gpt-6.1-sol"], "mode": "auto", "max": 3, "kinds": ["pi"] },
  "claude": { "models": [], "mode": "auto", "max": 1, "kinds": ["claude"] }
}
```

`/subagent models loadout load <name>` (and `force`) applies the whole preset to
the session: the allowlist, plus `mode`/`max`/`kinds` if present. Fields a
preset omits are left at their current value. `models: []` means all models
allowed — rely on `kinds` to gate which agent kinds may spawn.

### Catalog derivation

`/subagent catalog derive [tag1,tag2]` bootstraps the model catalog from the
scoped allowlist: every registry model matching an allowlist pattern that
isn't cataloged yet gets a stub entry (label from the registry, optional
tags) appended to `model-catalog.json`. Existing entries — including ones
with hand-tuned tags — are never touched; patterns matching no registry
model are reported. Typical flow: scope models with `/subagent models`, then
`/subagent catalog derive local` and add more tags in the file as needed.

A session can opt in or out of global loadouts, and pin itself to a loadout:

```
/subagent models allow-global <on|off>    # this session may use global loadouts (default on)
/subagent models force <name>             # pin this session to a loadout (local first, then global)
/subagent models force off                # unpin (session uses its own allowlist)
```

The **effective allowlist** a session uses for spawning is resolved as:

1. **force** — the loadout pinned by `/subagent models force <name>`
   (resolved local-first, then global if allowed).
2. **session** — the session's own allowlist (set by the picker / `add` / `remove` / `clear` / `load`).
3. **global** — the default `allowedModels` in the global config file.

### SSH-agent inheritance

Ordinary subagent and new-tab handoff launches borrow the spawning Pi's current `SSH_AUTH_SOCK`
through Herdr's tab environment, not the daemon's potentially unrelated agent.
No private key, passphrase/cache or parent agent PID is copied. Proxy markers and
the trusted proxy grant-command path are preserved; broker restrictions still
apply. No parent socket means no inherited daemon agent, and a stale socket is
not replaced with an unrestricted fallback.

The child can use existing SSH/Git access directly. It shares the agent's current
identities and remaining lifetimes: spawning never reloads keys or renews TTL.
Parent revocation/expiry applies to the child; a parent-owned agent ends with its
owner. This is a shared socket, not an independent key lease or sign-only proxy.
Parent socket changes after launch are not pushed into existing children.
Same-tab handoff does not create a new process, but **pi-ssh-key currently stops
its own agent on session replacement**: an externally owned inherited agent can
survive, while extension-owned SSH access can be lost. This update does not change
that lifecycle or turn a shared socket into an independent successor lease.
Side-session connection semantics remain unchanged.

Verification: `just test-ssh-inheritance` uses generated encrypted keys, isolated
agents and fake Herdr transport, including real signing, original TTL and revoke.
Herdr must support `tab create --env`; shell startup must preserve that environment.
No real key or live-tab test is performed by this recipe.

### Completion notification

A pending `pi-schedule` wake means **waiting**, not finished, even if Herdr
reports the idle turn as `done`. Waiting children remain monitored and occupy
allowance; no completion message or terminal history entry is emitted. Overdue
wakes remain pending until consumed. Removing a wake alone is not completion:
the observer waits for resumed work or the child's own settled lifecycle snapshot.

Native children publish optional version-1 `work` metadata (session, instance,
PID and phase) in their existing `subagent-state/<sessionId>.json`. The observer
uses only its exact launch receipt to select node-local metadata; no transcript,
name/cwd inference, remote calls or permission transfer is involved. Missing or
corrupt metadata is handled conservatively. Legacy children without the producer
must be observed running again after a known sleep; a very short missed run can
leave them waiting rather than falsely report completion. Existing terminal ledger
entries are not retroactively rewritten. Non-Pi/receipt-less children retain the
existing supervisor behavior. Copy the whole extension directory when updating,
including `continuation.ts`; no scheduler extension import is required.

When a tracked subagent finishes, Pi shows a non-blocking notice labelled
`Subagent · <label> (<name>)`. It never inserts text into the composer, queues a
prompt, steers the current turn, or adds the result to model context. Missed the
notice? Use `/subagent history` for the completion record. To read the output
while the child is still available, run
`herdr agent read <name> --source recent-unwrapped --format text`. Output is
not copied into the parent session automatically.

### Durable history + push close events

`herdr agent list` is a **live** registry: a finished/closed subagent drops out
and vanishes from the fleet view. To never lose the fact that an agent ran and
how it ended, this extension records a terminal **outcome** for every subagent:

- **`done`** — observed finishing normally (supervisor status plus applicable continuation/lifecycle checks).
- **`closed`** — the tab was closed (via `/subagent close`, or the user closed the
  tab directly in herdr).
- **`error` / `unknown`** — reserved for future signals.

Every outcome is:

1. Written to an **append-only ledger** at `~/.pi/agent/subagent-history.jsonl`
   (node-local, survives anything).
2. Kept in the per-session state (via `/subagent history`).
3. **Emitted to the gvnr fleet-intake event log** if `GVNR_EVENT_URL` (and
   `GVNR_TOKEN`) are set — so the fleet has a durable trail of "what ran and how
   it ended", not a per-session file.

**How closes are detected:** the extension subscribes to the herdr socket's
`events.subscribe` stream for `tab.closed` / `pane.closed` / `pane.exited`
(framed as newline-delimited JSON over `HERDR_SOCKET_PATH`), so a tab you close
directly in herdr is recorded **on the next pushed event**, even without a re-poll.
The existing `herdr agent list` polling is kept as a **fallback** for events missed
while unsubscribed (e.g. the extension restarted before the agent closed).

> gvnr emission is best-effort and never blocks the session; the durable
> node-local ledger + `/subagent history` are always on. Set `GVNR_EVENT_URL`
> + `GVNR_TOKEN` to enable the fleet-side audit record.

### Close / reset

- `/subagent close <name>` — close the subagent's tab (it is killed).
- `/subagent reset <name>` — interrupt the running task (Ctrl+C) and return it to
  idle; add an optional task to re-prompt it immediately.

`/side` / `/btw` launch `[side] Title [readable-id]` with a fresh session UUID
and a separate forked file. A bootstrap system hint and one durable child-owned
message tell the agent that inherited conversation does not imply the parent's
live identity or resource ownership. Resumes preserve the message; subsequent
forks get a fresh marker. The child's xlatch starts detached; the parent remains
connected. Reconnect explicitly in the child if needed. Working-directory files
are still shared unless you choose a separate checkout.

`/side` / `/btw` — open the **current session** in its own new named tab, forked
so you can steer it another direction (like Claude `/btw` or Codex `/side`, own tab):

```
/side fix-bugs --model openai/gpt-5 "Fix the failing tests then report"
```

- first bare token = tab label; `--model M` optional; rest = optional steering instruction
- creates a new tab, forks the current session (`pi --fork <current file>`)
  into a brand-new session file, opens pi there
- the fork's header records `parentSession` → the file you came from

`/send` — forward this agent's last response to another herdr tab.
`/relay` — alias of `/send`.

Handy when an answer belongs in a sibling tab, or you want another agent to
pick up where this one left off:

```
/send
```

Flow:

1. grabs the most recent assistant output from the current session
2. gathers the other live herdr agents **fresh on every run** (agent, tab and
   workspace lists) and opens a **fuzzy picker** grouped by workspace/repo
   (`▾ kompressor`, `▾ govnr`, …; remote machines group as `machine/repo`),
   type to filter, ↑↓ to navigate, PgUp/PgDn to page, Enter to pick. Rows are
   labelled `tab label — terminal title` since terminal titles can go stale
   while tab labels are what you actually named them
3. shows a compose box with a preview of the output; type an optional note
4. sends `note + output` to the target via `herdr agent prompt <pane> "…"`

Remote targets: agents on **saved SSH machines** (`herdr machine add`) are listed
alongside local ones, prefixed with the machine label (`buildbox: π - repo`).
Sending routes through `herdr --machine <profile-id> …`, which needs herdr
>= 0.9.1 on this machine **and** on the remote; unreachable machines are skipped
with a warning and never fall back to Local.

Keybindings in the compose box:

- **Enter** — send to the target tab (fire-and-forget)
- **Ctrl+j** (or Ctrl+Enter) — **send and cross-inject**: waits for the target to
  settle, reads its recent output, and feeds that response back into *this* session
  as a follow-up (via `sendUserMessage`), so this agent can steer on what it replied
- **Esc** — cancel

Your own pane is excluded from the target list (via `HERDR_PANE_ID`).

## Project captain

The **working directory is the project**. One session per project can be
designated the **captain**: the thread responsible for intake, and the natural
lead for board/routing work.

```
/captain                    status: project, captain, claim liveness, other sessions
/captain claim [label]      designate this session as captain for this cwd
/captain release            release the claim (only the owning session may)
/captain who                sessions herdr reports inside this project
/captain route <text>       hand work to the captain (`herdr agent prompt`)

/captain schedule <interval> "<prompt>"   e.g. /captain schedule hourly "check board"
/captain actions            list scheduled actions + next run
/captain pause [n|id]       pause one action (or all)
/captain resume [n|id]      resume one action (or all)
/captain run [n|id]         run one now
/captain unschedule <n|id>  remove an action
/captain export             print the equivalent headless skdlr commands
```

### Scheduled actions

Actions are **per project**, not per session: they live in
`~/.pi/agent/captain/<encoded-cwd>.actions.json`, so a new captain adopts the
project's standing actions and the old one stops firing as soon as the claim
changes hands (every tick re-checks ownership).

They are delivered **into the live session** as a normal user message (`steer`
queueing while streaming), which is the point: the captain keeps its context.
Delivery parks across compaction instead of dropping the nudge.

Intervals: `30m`, `2h`, `1d`, `every 15 minutes`, `hourly`, `daily`, `weekly`;
the minimum is 10s. Actions run only while this session holds the claim and the
session is long-lived (TUI/RPC; print-mode never arms timers).

**skdlr**: not wired in, by design. A skdlr schedule runs a separate
`pi -p` process, which cannot share this session's live state (context,
compaction, message queue), so delegation would silently change semantics.
`/captain export` prints the exact `skdlr add …` command per action for work
that genuinely belongs headless; adopting skdlr for in-session nudges would need
a delivery bridge into the running session, which is a separate design.

### Status line

While this session is the captain, it publishes `ctx.ui.setStatus("captain", …)`
(`<project>` or `<project> ·<n actions>`); releasing clears it. Add the segment
to your statusline manifest with a Nerd Font glyph, e.g. the anchor
`\uf13d`:

```json
{ "id": "captain", "statusKey": "captain", "label": "\uf13d",
  "color": "accent", "colorValue": true, "position": "right", "order": 15 }
```

Claim state lives in `~/.pi/agent/captain/<encoded-cwd>.json` — the same
`--<path>--` encoding pi uses for session directories, so the claim follows
resume/reload and `/cwd`. Each claim is also appended to the session branch as a
`pi-session-tools:captain/v1` entry (inspectable history, never LLM context).

Deliberate properties:

- **Advisory, not enforced.** A claim is a visible designation with liveness
  evidence — not a lock. Exclusive *input* ownership already exists in
  pi-tui-rpc's lease; duplicating it here would fight that.
- **Liveness is judged, never assumed.** A claim is `live` only when its pane is
  in `herdr agent list`, `stale` when the pane or session file is gone, and
  `unknown` when there is no evidence. Stale claims never capture intake; route
  refuses and tells you to claim instead.
- **Visible where you already look.** Claiming renames the herdr pane/tab to
  `★ captain · <project>`; releasing clears it.
- **Project-scoped discovery.** `/captain who` reuses `herdr agent list` (which
  carries each pane's `cwd`), so it works for sessions that never loaded any
  messaging extension.
- **No auto-routing.** Intake moves only when you route it (`/captain route`,
  `/send`, `send_to_session`, or a board post). Auto-capturing every unattributed
  message would need an ownership rule for "no captain claimed"; not assumed here.

## Config file

`~/.pi/agent/subagent-config.json`

```json
{
  "enabled": true,
  "requireConfirmation": true,
  "allowedModels": [],
  "maxSubagents": 3,
  "allowMode": "confirm",
  "autoDecision": "deny",
  "confirmTimeoutMs": 60000,
  "tabLabelStyle": "title",
  "loadouts": {}
}
```

- `enabled` — kill switch for agent-initiated spawning. `false` ⇒ the tool refuses.
- `requireConfirmation` — legacy flag still read; `true` maps to `allowMode: confirm`,
  `false` to `allowMode: auto`.
- `allowedModels` — glob patterns, e.g. `["openai/*", "localvm/*"]`. Empty = all allowed.
- `maxSubagents` — **default** max concurrent subagents per session (`0` = unlimited).
  A session overrides it with `/subagent max <n>` (stored in the session state file).
- `allowMode` — default allow mode: `confirm` | `auto` | `timeout`.
- `autoDecision` — when `allowMode` is `timeout` and nobody answers: `allow` | `deny`.
- `confirmTimeoutMs` — upper bound for the spawn confirmation wait. `confirm`
  mode auto-denies on expiry, `timeout` mode follows `autoDecision`. `0` waits
  indefinitely (opt-out; capped at one hour otherwise, and `/subagent timeout <ms>`
  sets it per session).
- `loadouts` — named model-presets (globs), managed via `/subagent models loadout`.
- `tabLabelStyle` — what the Herdr tab shows: `title` (default) is `[sub] Title`,
  `session` is the full `[sub] Title [readable-id]` session name. The Pi session
  name always keeps the readable id.

## Per-session state

Settings and the set of spawned subagents are scoped to one pi **session**, stored under:

```
~/.pi/agent/subagent-state/<sessionId>.json
```

The allowance counts only subagents **this** session spawned that are still live
and not finished, so it is never polluted by another session's (or workspace's)
subagents; it also survives a resume/reload. If `getSessionId()` is unavailable
(ephemeral `--no-session`), state stays in memory only.

The session state file also holds the **local loadouts** and the per-session
model controls: `allowlist`, `loadouts`, `allowGlobalLoadouts`, `forceLoadout`.
(See "Model picker + loadouts" above for how the effective allowlist is resolved.)

## Socket, not magic

herdr is socket-backed (`HERDR_SOCKET_PATH`). Per the herdr docs, most
automation should use the CLI wrappers (which the extension does); the raw
socket is for direct request/response control or long-lived event
subscriptions.

## Two TUIs on one session — do they auto-branch? No.

Sessions are stored as trees in a single JSONL file, but each pi process is
**single-writer per file**:

- it loads the file once at startup,
- appends new entries as it goes,
- does **not** watch/reload the file, and takes **no lock**.

So if two TUIs pointed at the *same* session file, both would hold divergent
in-memory trees and both append interleaved lines to one file — you'd get
conflicts and corruption, **not** automatic branching. `/tree` gives you
in-place alternatives *within* one running pi; it is not a live multi-window
model.

To steer a copy in a different direction in its *own* tab, `/side` (and
`/btw`) **fork** the current session into a new file via `pi --fork`, which:

- copies all entries,
- gives it a fresh session ID and `cwd`,
- records `parentSession` → the source file,
- opens pi in a new named herdr tab from that fork.

That is the correct "own tab, different direction" primitive. You can find the
forked session later under the new tab's working directory in `pi -r` / `/resume`.

## Notes

- Agent names must match `[a-z][a-z0-9_-]{0,31}` — subagents are `sub-xxxxxx`,
  side tabs `side-xxxxxx`.
- `openSideTab` requires a persisted session (not `--no-session`).
- The extension reports errors via the tool/command result; herdr CLI JSON is
  surfaced directly when parsing fails.

### Single-shot (print/json) mode

`pi -p` / `pi --mode json` must exit promptly after answering. The long-lived
herdr socket event subscriber and subagent poll timer are therefore only armed
for TUI/RPC sessions; in print/json mode they are skipped entirely. A
`session_shutdown` also marks the subscriber as stopped so its socket
close/error handler cannot re-arm the reconnect timer (which would otherwise
keep the process's event loop alive and hang `pi -p`). Lifecycle decisions live
in `lifecycle.ts` and are covered by `lifecycle.test.ts`; the end-to-end
`print-exit.e2e.test.ts` drives a real pi binary in print mode and asserts it
exits 0 within seconds.
