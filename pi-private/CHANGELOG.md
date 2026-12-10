# pi-private changelog

## 0.4.1

- Separate the shared, read-only search visibility reader from policy-writing commands. The separate History Search extension can now ship the same reader without installing private-session tools.

## 0.4.0

- Add `/private repo on|off`, `/private session on|off [session-id]` and combined status, with standalone CLI equivalents. These control search visibility without age, keys, vaults, file moves or encryption-marker changes.
- Persist repository scope via `.pi-private` and individual session preferences in owner-only local state; forks inherit unless explicitly overridden. Export the live session hint for cooperative hstry CLI calls.
- Share visibility policy with the Pi history worker; reject malformed policy/header inputs conservatively. This is not shell isolation or a security sandbox.

## 0.3.0

- A `./.private` marker in the work directory seals each session for that project
  into an owner-only private store on real exit (`/private seal` forces it,
  `/private status` reports the store). Sealing is verified by decrypting and
  comparing the archive; an existing archive is never overwritten; unmarked or
  unsafe markers are refused or ignored. Plaintext is retained by default and only
  removed when the marker opts in with `"remove": true`. `/private restore <name>`
  decrypts one sealed session into the current session directory. Recipient/identity
  configuration and the `age` binary are required; both fail closed.

## 0.2.0

- Encrypt individual session JSONL files with age after Pi exits; decrypt for explicit resume. Use a passphrase-encrypted age identity by default, with an optional recipient/identity configuration for YubiKey plugins. Reject failed unlocks and seals without claiming protection for live or crash-left plaintext.

## 0.1.0

- Added isolated fresh-session `/private` and `/private nohistory` profiles, explicit extension allowlist, secure session directory, Herdr/tmux launch, standalone CLI with explicit resume, and regression tests.
- Added a manual offline age recipient archive helper. Password-protected/YubiKey-gated live-session encryption is not implemented; plaintext-session caveat documented.
