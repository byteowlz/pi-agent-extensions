# Changelog

## 3.3.1

- Return an explicit Bash tool block if the interactive-privilege guard cannot verify a command. An invalid higher-priority config keeps blocking defaults instead of falling back to a weaker policy.

## 3.3.0

- A privileged tool call now waits for the human instead of failing when a 120 s prompt goes unseen (owner 2026-11-22). Remote: a locked SSH key is waited for, with the host tried again every few seconds, and only then is the sudo password asked for. A prompt nobody answered, or that could not be shown, is offered again until someone is there. The wait is bounded by `accessWaitMs` (default 10 minutes, at most one hour, 0 for the former single prompt) and ends at once on a human Cancel, an abort or any other ssh failure.
- While it waits the tool call publishes what it needs as ordered steps (`PendingAccessList`: subject, reason, SSH key step, sudo step) for every client. Metadata only: no command line, value or approval.

## 3.2.1

- Remote `sudo_exec` no longer hangs on a locked SSH key (reported 2026-11-22: the host's key had a passphrase, so the tool's fresh connection waited for it after the sudo password had already been typed). Every ssh this extension starts is non-interactive (`BatchMode=yes`, 15 s connect timeout), and the host is reached once before anyone is asked for a sudo password. A locked key, an untrusted host key and an unreachable host are each reported as themselves (`ssh_auth`, `ssh_host_key`, `ssh_unreachable`) with the next step, and say that no sudo password was requested or sent.
- An ssh-level failure (exit 255) is never read as a wrong sudo password, so it no longer clears the cache or triggers another password prompt.

## 3.2.0

- **Grant from the controller** (`sudo_grant` on the access-management lane): the Session controller caches the sudo password for this machine before the agent asks. The password is collected in protected entry from the calling controller only, checked once with `sudo -k` (cached OS credentials ignored), and cached under the requested policy only when sudo accepts it. A refused password is one attempt and an explicit denial; nothing is cached and nothing is retried.
- The password prompt for a command is always within the protected-prompt limits. Previously a command over 2000 characters made the prompt invalid: it was dropped and the agent was told the user had cancelled. Long commands are now clipped in the prompt and say so.
- A retry after a refused password says so in the prompt itself (the notice used to appear only in the local terminal).
- A prompt that expired or could not be shown is reported to the agent as unanswered, not as a refusal, with the hint that the user can grant sudo ahead of time.

## 3.1.0

- Route masked local/remote password entry through the shared host-neutral protected port and Pi TUI/RPC adapter; include exact reason, scope and command. No value tool argument or secret-bearing result, no chat fallback.
- Bind the live workflow to request/Session/controller lifetime and check before password use/cache; clear cancelled scope custody. Keep existing sudo execution, independently approved cache policy, PAM guard and remote scope isolation.
- Canonical-only SSH/sudo/KYZ/port suite 110 passes with isolated keys/vaults and nonprivileged sudo seams. Source deployment needs the sibling runtime-interactions support package. No npm publication or live reload claimed.

## 3.0.0

- Remove the deprecated `remote_sudo_exec` tool, its prompt description and
  guidance, and the unused `RemoteSudoExecInput` type. Call `sudo_exec` with
  `host` for remote elevation; local/remote execution and authorization are
  unchanged. Reload Pi to refresh the registered tools and prompt.
- Keep guard escape-hatch instructions in the guard error and README, not
  permanent system-prompt guidance. Test that compatibility and escape-hatch
  prose cannot reappear in tool prompt metadata.
- Add registration and local/remote failure-receipt regression tests.
