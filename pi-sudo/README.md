# pi-sudo

First-class `sudo` support for pi. Gives the agent one local/remote sudo tool
that prompts through the shared protected port (Pi's masked TUI or a qualified
TUI RPC client), caches passwords in-process per
machine for the timestamp window, and block naked `sudo` in the bash tool so the
agent can never hang on an unanswerable password prompt or lock the account via
`pam_faillock`.

## Install

```bash
pi install npm:@byteowlz/pi-sudo
```

Or for local development, drop the directory at
`~/.pi/agent/extensions/pi-sudo/` — pi auto-discovers it on startup.

Protected-entry source 3.1 requires the qualified sibling `runtime-interactions`
support package; the repository installer copies it. Do not copy `index.ts` alone
or mistake this source change for an npm publication/live reload. The port is
host-neutral; SSH/sudo/KYZ each retain their own authority. Secrets never go into
tool parameters, chat/history, ordinary Selection or public receipts. A changed
controller cannot continue a partly answered authorization; uncertain replies are
never retried. Existing independently approved sudo cache policy remains.

## Native cache management

The canonical private-control `access/request` adapter projects value-free cache
scope metadata, confirms exact TTL/turn-policy changes through the protected port,
and forgets only explicitly selected current scopes. It uses the same policy
setter as `/sudo-ttl`; it neither runs a root command nor returns passwords.
Controller/source changes and stale revisions cannot extend cache policy. Run
`just check-access-management`; native-menu and live PAM qualification are separate.

## Why

On Arch Linux, `/etc/pam.d/system-auth` ships `pam_faillock` enabled by
default. When pi (or any agent) shells out to `sudo` from a context without
a controlling TTY, PAM's conversation function fails, faillock counts that
as a failed password attempt, and three strikes in 10 minutes locks the
account — even though no password was ever typed.

This extension removes the trigger by:

- Never letting interactive `sudo …` run from the `bash` tool.
- Detecting obvious `ssh host sudo …` commands and routing the agent to `sudo_exec` with `host`.
- Piping the password on stdin via `sudo -S`, which has no TTY requirement.
- Prompting the user only once per timestamp window, through pi's native UI.

## Tools

### `sudo_exec`

```ts
sudo_exec({
  command: string,    // shell command; local: bash -lc, remote: sudo bash -lc over ssh
  host?: string,      // omit = local; set = run on this ssh destination
  sshOptions?: string, // optional simple flags like "-p 2222 -i ~/.ssh/key" (with host)
  reason?: string,    // shown to the user in the password prompt
  timeout?: number,   // ms, default 120000, max 30min
})
```

One tool for root, local or remote. Without `host` it runs locally; with
`host` (a server, `user@server`, or `~/.ssh/config` Host alias) the command is
executed as `sudo -S -p '' -- bash -lc <command>` over the user's normal SSH
setup (agent, keys, config, known_hosts) — use it instead of `bash` commands
like `ssh host sudo systemctl restart foo`.

On first use per machine, pi shows a masked password prompt with the command
and reason. Passwords are cached per scope — `local` and one per `remote:<host>`
— so a remote password never mixes with the local one or with other hosts.
Auth failures clear the scope's cache immediately and retry up to three times,
then return a hard error to the LLM. The password is piped over stdin; it is
never placed in argv, env, or files.

The LLM is instructed (via `promptGuidelines`) to use this tool whenever root
is needed. The built-in `bash` tool is guarded: interactive `sudo …` — locally
or inside obvious `ssh … sudo` invocations — is blocked with an error pointing
at `sudo_exec`. `sudo -n …` (non-interactive credential check) is still allowed
since it cannot hang.

To avoid false positives, the guard matches `sudo` only where it could
actually run: quoted spans and comments are stripped first, while command
substitutions (`$(…)`, backticks) are kept because their content executes.
Heredoc bodies are treated as data unless a *local* shell executes them:
`bash <<EOF … sudo … EOF` still blocks, while `git commit -F - <<EOF … EOF`
and `ssh host bash -s <<EOF … EOF` do not, because the body is prose or remote
stdin rather than a local command. The remote branch inspects the raw command
line (so `ssh host 'sudo …'` is still blocked) with heredoc bodies removed, so
prose like `echo "not readable without sudo"` inside `ssh … <<'EOF'` and
backticked `sudo` in a commit message no longer block.
When `sudo` appears only as text (commit messages, docs, grep patterns), the
command author can append the shell comment `# pi-sudo:allow` to bypass the
guard — the user sees a notification when that happens. The guard's behaviour
is configurable via `bashGuard` (`block` | `warn` | `off`).

Only `sudo_exec` is registered. For remote commands, supply `host`; there is
no separate remote tool or deprecated alias.

## Commands

| Command         | Description |
|-----------------|-------------|
| `/sudo-status`  | Show cached passwords with remaining TTL / turns, plus the active policy |
| `/sudo-ttl <seconds> [turns]` | Change the session's cache policy: time-based and/or turn-based validity (0 = no expiry / unlimited turns) |
| `/sudo-forget`  | Drop the cached password immediately |
| `/sudo-test`    | Verify the cached password with `sudo true` |

## Configuration

`pi-sudo.json` — searched in `./`, `./.pi/`, then `~/.pi/agent/` (first match
wins; see `pi-sudo.schema.json` / `pi-sudo.example.json`):

- `bashGuard` — how to handle interactive `sudo` detected in a bash tool
  command: `block` (default), `warn` (allow with a user notification), or
  `off`. The `# pi-sudo:allow` comment token bypasses the guard for false
  positives regardless of this setting.
- `promptTimeoutMs` — auto-cancel the password prompt after this many ms
  without an answer, so an unattended agent is not blocked forever; default
  120000, `0` waits indefinitely. The prompt shows a live countdown.
- `cacheTtlMs` — how long a cached password stays valid; default 300000
  (5 min, matching sudo's timestamp_timeout), `0` disables time-based expiry.
- `cacheTurns` — how many completed agent turns a cached password stays valid
  for; default `0` (unlimited). Time and turn limits both apply when set.
- `maxPromptAttempts` — attempts before giving up after wrong passwords; default 3.

While a password prompt is open, the pane is reported to herdr as `blocked`
(source `pi-sudo`), so herdr's sidebar shows it correctly; the state is handed
back to herdr's own detection once the prompt resolves.

## Security

- The password lives in one module-local `string | undefined`. It is
  cleared on session shutdown, TTL expiry, auth failure, and `/sudo-forget`.
  JavaScript strings are immutable, so dropping the reference is the best
  cleanup the runtime allows.
- The password is written to `sudo`'s stdin and the stream is closed
  immediately. It never touches argv, env vars, files, or logs.
- Tool result `details` contain the command, reason, exit code, stdout,
  and stderr — never the password. The `[sudo] password for …` echo line
  is stripped from stderr before being returned.
- The extension performs no disk writes and opens no network sockets.

## Recommended companion: fix the PAM stack

This extension handles pi's side of the problem. To stop *any* tool on
the machine from triggering the same lockout, also remove `pam_faillock`
from sudo's PAM stack (interactive logins via getty/SSH/SDDM remain
faillock-protected). On Arch, replace `/etc/pam.d/sudo` with:

```
#%PAM-1.0
auth       [success=2 default=ignore]  pam_unix.so          try_first_pass nullok
auth       [success=1 default=bad]     pam_systemd_home.so
auth       optional                    pam_permit.so
auth       required                    pam_env.so
account    include                     system-auth
session    include                     system-auth
```

After editing, reset any pending lockouts with `faillock --user $USER --reset`
and verify in a separate terminal with `sudo -k && sudo -v` before closing
your existing root shell.

## Status bar

While a password is cached, pi-sudo publishes a footer status you can surface
with `pi-statusline`:

| Key | When | Suggested color |
|-----|------|-----------------|
| `sudo` | cached, more than 2 minutes left | `success` |
| `sudo-warn` | cached, 30s–2m left | `warning` |
| `sudo-crit` | cached, 30s or less left | `error` |

Exactly one key is published at a time and cleared when the cache empties,
expires, or the session shuts down. The value is the remaining time
(`4m32s`, `∞` for no TTL), plus `· Nt` when a turn limit is the binding one.
Suggested manifest item (repeat for `sudo-warn`/`sudo-crit`):

```json
{ "id": "sudo", "statusKey": "sudo", "label": "\uF132", "color": "success", "colorValue": true, "order": 130 }
```

## Granting sudo ahead of time

The agent does not have to ask first. From an Oq client's Sudo panel the Session
controller sends `sudo_grant` (a lifetime and a turn budget, nothing else) on the
access-management lane. pi-sudo then:

1. asks that controller, and only that controller, for the password in protected
   entry (no terminal fallback, 90 s);
2. checks it once with `sudo -k -S true`, so a live OS sudo timestamp cannot make a
   wrong password pass;
3. on success applies the requested lifetime and turn budget as the Session's cache
   policy and caches the password for this machine.

While the scope is cached, `sudo_exec` on this machine runs without asking. A
refused password is reported as `denied`, counts as one attempt and caches nothing.
In the terminal, `/sudo-test` asks for the password and caches it under the
current policy after a successful `sudo true`.

Remote hosts are still granted when the agent first asks for them.

## Remote hosts and SSH keys

`sudo_exec` with `host` needs two things in order: an SSH connection that works
without interaction, then the remote sudo password. pi-sudo has no terminal, so
it starts ssh with `BatchMode=yes` and reaches the host once before asking anyone
for a password. If the key for that host is not unlocked in the Session's agent
the tool returns `ssh_auth` straight away and names the fix (`request_ssh_access`,
or Machines, SSH keys in an Oq client); no sudo password is requested or sent.
An untrusted host key and an unreachable host are reported the same way.

## When nobody answers the prompt

A password prompt lives at most 120 s and is shown only where the Session's
controller can see it. If it expires, or no presenter can show it, `sudo_exec`
reports that nobody was asked or answered, not that the user declined, and
mentions the grant above.

## Waiting for the human

`sudo_exec` no longer fails just because a 120 s prompt went unseen. It waits, up
to `accessWaitMs` (default 10 minutes, at most one hour; 0 restores the single
prompt), and continues by itself:

- remote: while the host's SSH key is locked it tries the host again every few
  seconds; unlocking the key (Machines, SSH keys in an Oq client, or
  `/ssh-key-load`) lets it go on to the sudo password;
- a password prompt nobody answered, or that could not be shown, is offered again
  until someone is there, or until the scope has been granted.

A human Cancel, an abort and any other ssh failure end it at once. While it waits
it publishes what it needs as ordered steps (`PendingAccessList` in
`runtime-interactions/pending-access.ts`), which the bridge reports in
`get_state.pendingAccess`. That is metadata only: no command line, value or
approval travels with it.
