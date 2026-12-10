# pi-ssh-key

Load an SSH private key into an `ssh-agent` scoped to the pi process, so every
command the agent shells out to (the `bash` tool, `git`, `scp`, sub-agents) can
authenticate with it. Pick a key, optionally enter its passphrase through pi's
masked UI, and bind its lifetime in the agent so it expires on its own — or
unload it when you're done.

## Install

```bash
pi install npm:@byteowlz/pi-ssh-key
```

Or for local development, drop the directory at
`~/.pi/agent/extensions/pi-ssh-key/` — pi auto-discovers it on startup.
When updating a copied installation, replace the **whole directory**, including
`agent-connection.ts`, plus the qualified sibling `runtime-interactions` support
package, then reload Pi only at an agreed safe boundary. The repository installer
copies that shared package; replacing `index.ts` alone is insufficient. Current
protected-entry source is not an npm publication or a live Runner update.

## Native access management

The canonical private-control `access/request` adapter exposes key inventory,
exact multi-selection load/unload with TTL and read-only literal SSH aliases.
Selections are source/revision/controller-bound; all private unlocks finish before
mutations. No changed key or inherited untracked identity is silently substituted.
An inherited SSH agent may be shared: these lifetimes are not destination-specific
restrictions or process isolation. Includes, Match commands and connections are
never executed for inventory; unsupported configuration is explicitly incomplete.
Run `just check-access-management` for canonical, synthetic-domain and real
isolated encrypted-key coverage. This is source support, not native-menu delivery.

## Why

A private key sitting in `~/.ssh` is useless to the agent: SSH connections made
from the agent's shell have no way to unlock a passphrase-protected key (there's
no TTY, so `ssh` prompts and hangs), and an unprotected key is normally only
picked up if `SSH_AUTH_SOCK` already points at an agent holding it.

This extension gives the agent a real, session-scoped agent and a one-command
way to populate it:

- **Load** — `ssh-keygen`-verified key discovery in `~/.ssh`, a fuzzy-search
  multi-select picker (type to filter, `space` selects, `Ctrl+A` toggles all filtered keys; plain `a`/`A` filter normally,
  `Enter` loads the selection — keys already in the agent are marked `[loaded]`
  and passphrase-protected keys `[locked]`; the header shows the loaded count,
  and `loaded` is a searchable marker alongside names, comments and full paths), and a
  masked passphrase prompt that reaches `ssh-add` through `SSH_ASKPASS`
  (never a GUI askpass, never a TTY). Multiple selected keys are loaded one
  at a time, so passphrase prompts appear sequentially, one per key.
- **Scope** — the agent either reuses your already-running agent (so your other
  identities stay intact) or, if `SSH_AUTH_SOCK` is unset, starts a dedicated
  `ssh-agent -a <private socket>` and points `SSH_AUTH_SOCK` / `SSH_AGENT_PID`
  at it for this process. Unload restores the environment exactly.
  Connections are verified by a bounded SSH-agent protocol round trip, not
  socket-file existence or PID metadata. Empty agents and policy refusals count
  as live. Changed sockets invalidate cached keys/passphrases; stale sockets
  block loading, unloading and lifetime refresh rather than targeting another
  agent. A dead pi-owned agent can restart keyless. An unavailable inherited
  govnr/forwarded/host agent **never** causes private-agent fallback: reconnect
  that service and retry, or restart Pi with its current `SSH_AUTH_SOCK` if the
  upstream socket path changed.
- **herdr-aware** — while a passphrase prompt is open, the pane is reported to
  herdr as `blocked` (source `pi-ssh-key`) so herdr's sidebar shows it
  correctly; state authority is handed back to herdr's detection afterwards.
- **Lifetime** — a key can be bound to an agent lifetime (`ssh-add -t`), so it
  forgets itself after a timeout.

## Protected tool requests

Agent-requested approval, one-key selection and masked passphrase entry share the
canonical host-neutral protected port. Pi TUI RPC is one adapter; app/oqt hosts
need their own authenticated, source/controller-fenced adapter. No generic chat,
Selection or caller approval flag is a grant. Unsupported protected clients fail
closed. Source loss invalidates partially answered consent; completed key TTL and
agent ownership are still SSH's authority. No automatic uncertain retries.

Trusted sibling Pi commands can request the same protected picker after a
read-only SSH authentication check fails: emit `pi-ssh-key:request-for-host/v1`
with `{host, ctx, accept(promise)}`. The synchronous callback receives a promise
of a boolean, never a secret. No listener means unsupported. A denial, timeout,
proxy restriction or session change fails closed. This is not host trust setup
or an SSH login-password prompt.

## Commands

| Command                        | Description |
|--------------------------------|-------------|
| `/ssh-key-load [path] [seconds]` | Pick (fuzzy search, multi-select) or name one or more private keys and add them to the agent. Optional `seconds` bounds their lifetime in the agent (default: no expiry). |
| `/ssh-key-unload [path]`       | Remove one key, or with no argument remove all loaded keys and tear down the pi-owned agent + restore the env. |
| `/ssh-key-timeout [seconds]`   | Set the lifetime of the currently loaded key(s) (`0` = no expiry) and remember it as the session default for future loads. With no argument, shows the effective default and whether it comes from the session or config. |
| `/ssh-key-status`              | Show the agent socket, whether pi owns it, and the loaded keys (with fingerprints). |

## Examples

```text
/ssh-key-load                  # open the fuzzy multi-select picker
/ssh-key-load ~/.ssh/github   # load a named key
/ssh-key-load ~/.ssh/prod 1800 # load it, expire from the agent after 30 min
/ssh-key-timeout 3600          # give the loaded key a 1-hour lifetime
/ssh-key-unload                # drop it and stop the pi agent
```

After loading, `git@github.com ...`, `ssh user@host`, and `scp` run from the
agent will authenticate using the loaded key.

## Configuration

Optional `ssh-key.json` (project `.pi/ssh-key.json` overrides global
`~/.pi/agent/ssh-key.json`):

```json
{
  "keyDir": "~/.ssh",
  "defaultTimeout": 0
}
```

- `keyDir` — directory scanned by the picker (default `~/.ssh`).
- `defaultTimeout` — seconds applied to `/ssh-key-load` when no timeout is given
  (`0` meaning no expiry, the default). Precedence: an explicit
  `/ssh-key-load <path> <seconds>`, then the session value set by
  `/ssh-key-timeout <seconds>`, then this config value.

## oqto SSH proxy sessions

When pi runs inside an [oqto](https://github.com/byteowlz/oqto) sandboxed
session, the SSH agent socket is an `oqto-ssh-proxy`, not a real `ssh-agent`:
keys stay on the host in your real agent and only keys granted to the work
directory can be used. In that situation this extension does **not** try to
`ssh-add` (the proxy blocks add-identity) — it routes to a grant request.

Relying on the proxy's socket path or wire protocol would couple the two
components, so the contract is a pair of environment variables **owned by
oqto-runner** and only consumed here (the `pi-env-ctx` ownership pattern):

| Variable | Meaning |
|---|---|
| `OQTO_SSH_AGENT=proxy` | Signals an oqto proxy-gated session. When set, `ssh-key-load` does not add identities. |
| `OQTO_SSH_GRANT_CMD=<path>` | Optional trusted executable to request a key grant. |

### Grant command contract

When `OQTO_SSH_GRANT_CMD` is set, `/ssh-key-load` runs it with one JSON object
on stdin and reads one JSON object back.

**Input** (stdin):

```jsonc
// submit a request (default `op`)
{ "op": "request", "key_path": "~/.ssh/forgejo", "fingerprint": "SHA256:...", "comment": "user@host", "timeout_secs": 60 }
// poll a previously-returned pending request for its completion
{ "op": "status", "request_id": "red-hawk-123" }
```

**Output** (stdout, always a JSON object):

```jsonc
{ "ok": true, "status": "granted|denied|pending|timed_out|error", "message": "awaiting your approval", "request_id": "red-hawk-123" }
```

### Settled semantics

- **Completion signal.** `status: "pending"` is non-terminal: the runner returns
  it (with a `request_id`) immediately for genuinely async approval (e.g. a
  phone prompt), and pi-ssh-key re-polls `op: "status"` every 2s until a
  terminal status (`granted`, `denied`, `timed_out`, `error`) or a 120s budget
  is exhausted. A runner that can decide synchronously simply blocks and
  returns a terminal status directly — no polling.
- **Exit code = pipeline health, not the decision.** Exit `0` means the grant
  responder processed the request and stdout is authoritative. Any non-zero exit
  is treated as `status: "error"` (the grant pipeline crashed) — it is **not** a
  user denial. The user's decision lives in `status`.
- **Call timeout.** pi-ssh-key kills the grant command if it has not returned
  within `timeout_secs` (default 60s) and reports `timed_out`; the poll loop is
  likewise cut at the 120s budget.

If `OQTO_SSH_GRANT_CMD` is absent, `/ssh-key-load` prints guidance instead: load
the key on the host and grant it in the workdir's `[ssh].allowed_keys`.

The oqto-runner side (setting these vars and implementing `OQTO_SSH_GRANT_CMD`
against its prompt/approval system) is tracked separately in oqto. This
extension is deliberately a passive consumer of the contract.

## Security

- The passphrase is held only in module-local memory (never written disk or
  logs), and is passed to `ssh-add` via the process env of a short-lived askpass
  script that is deleted immediately after use.
- The passphrase cache is cleared on `/ssh-key-unload` and on session shutdown.
- If pi owns its agent, the agent is terminated and the previous
  `SSH_AUTH_SOCK`/`SSH_AGENT_PID` restored on unload and shutdown.
- When the user's own agent is reused, only the keys this extension added are
  removed on unload — the user's other identities are left untouched.

## Requirements

OpenSSH `ssh-agent`, `ssh-add`, and `ssh-keygen` on `PATH` (present by default
on macOS and most Linux distributions).

## Status bar

While one or more keys this extension loaded are in the agent, it publishes
`ssh-key` so a statusline can show it at a glance:

```
\uF084 2 keys · 29m
```

The value is the key count plus the soonest remaining timeout when a lifetime
was requested (`/ssh-key-load <path> <seconds>` or `/ssh-key-timeout`). Keys
without a timeout show just the count. The segment is cleared when everything is
unloaded, the keys expire, or the session shuts down.

```json
{ "id": "ssh-key", "statusKey": "ssh-key", "label": "\uF084", "color": "accent", "order": 120 }
```

Keys loaded into a *reused* user agent are counted too, but only keys this
extension added have a tracked expiry.

## Agent-requested access

`request_ssh_access` requires a non-empty `reason`. `key_path` is optional:
the human picker supplies a key (only its first selection is used). Every request
requires explicit confirmation unless the requested key already has a live, verified
grant in this session (reusing it does not extend its lifetime). Passphrases stay in
the existing masked native TUI and never appear in tool results.

- `approval_timeout_seconds`: default 120, range 1–300; includes selection,
  confirmation and passphrase entry. Confirmation shows the remaining timeout;
  expiry/cancellation closes the owning picker, approval or passphrase dialog.
  Expiry is reported explicitly; late dialog answers cannot authorize loading.
- `access_ttl_seconds`: default 900, range 1–3600; passed to `ssh-add -t`.
  This is key lifetime, not approval wait time. Existing command defaults are unchanged.
- Herdr receives blocked while waiting and release in finally. No UI means refusal.
- Oqto proxy requests fail closed: the existing request/status protocol has no
  enforceable access TTL or cancellation acknowledgement. The tool never falls
  back to local loading in a proxy session. Human `/ssh-key-load` remains unchanged.

A wrong passphrase fails rather than being fed repeatedly to `ssh-add`. Only the
selected key is passed to the add command. Passphrase entry still requires native
TUI support; this change does not add a remote secret-input transport. The existing
Pi renderer/theme is preserved; this is a lifecycle fix, not a visual redesign.

Verification: `just test-ssh-key` uses generated keys and isolated agents, never
the user's live agent or private keys.

Limitations: cancellation during ssh-add triggers best-effort removal;
OS-level add/removal is not atomic. Reloading a key changes its lifetime in a
shared agent; cancellation cleanup may remove that identity. Access TTL does not
terminate established SSH connections. Human commands can still change key lifetime.
