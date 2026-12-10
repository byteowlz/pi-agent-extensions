# Changelog

All notable changes to this project will be documented in this file.

## 5.2.2

- /kyz-add failures now say where the flow stopped (field changed, field gone, cancelled/two-minute window, protected prompts unavailable to the current input owner, helper did not open with the exact errno/exit/protocol reason, or invalidated request window) instead of one generic line, as warnings and value-free.
- The private helper channel records a bounded value-free failure reason (binary check, spawn errno, startup exit status, ready timeout, malformed reply) instead of collapsing every failure into one sentence.
- Add `/kyz-retry`: reopen the last saved-field draft with its proposed environment name, then the usual explicit approval and one revision-bound read. The /kyz-add request window widens to ten minutes (per-prompt two-minute cap unchanged); drafts are value-free session-local metadata dropped on success, deny, changed field, reload or session change.

## 5.2.0

- Add native `/kyz-add [search] [--timeout SECONDS]`: fuzzy-search all personal-vault entries/fields, choose an environment alias and explicitly approve one field for the session. Metadata stays in the human UI; values never appear in the picker or model inventory.
- Use a separately opted-in helper v2 read-only picker profile with authenticated revision checks. Keep fixed-field v1 unchanged, reuse private IPC/unlock/native-dialog code, and bind brief custody to the live owner/session. Forget/cancel/reset close picker custody; no automatic full-vault loading or stale-read retry.
- Test exact-field and revision conflict/refusal behavior, keyboard/paste/width safety, same-owner custody, actual encrypted native picking, alias/approval, denial, real shell delivery/redaction and forget.

## 5.1.1

- Replace credential-dialog jargon and internal vault references with plain questions, access duration and clear allow/keep-saved choices. Preserve separate saving, vault unlock and access approval; commands' ability to copy/send keys remains explicit.
- Separate the native choice question, explanation and **Time left to answer** countdown. The timer is not key expiry. Keep the existing renderer, option IDs, masking, abort handling and deadlines.
- Ask agents for a short task reason rather than setup/storage instructions. Test actual encrypted TUI/RPC flows and the save-without-access path.

## 5.1.0

- Answer the canonical `credentials` access area (owner 2026-11-22: the phone's Keys are kyz secrets): value-free listing of this Session's task credentials with a per-grant id, exact forget by id, and provide by environment name. Provide runs the existing protected credential flow for the calling controller only: no local fallback, no other presenter, and the value never passes through the access lane. A replacement under the same name is a different grant, so a stale forget cannot hit it. No vault enumeration.

## 5.0.0

- Default approved credential access to the current session, not an implicit 30-minute timeout. Set `ttl_seconds` only for an explicitly requested timeout; dialogs retain their separate two-minute deadline.
- Reuse an active grant without another prompt or renewing/upgrading its lifetime. Human `/kyz-set` still explicitly opens entry. Session changes, forget and teardown clear access; storage never authorizes another session.
- Value-free receipts/status now use `expires_at: null` for session lifetime, or the existing ISO timestamp for timed access. Consent copy and `/kyz` show the actual lifetime. Clock changes cannot invent a timer for session grants; timed grants retain conservative wall/monotonic expiry.

## 4.2.0

- Add save-once encrypted storage and selected reuse from the personal v5 `agent/ENV_NAME#value` field, retaining session-only entry. Storage, private vault unlock and fresh bounded shell release are distinct steps on the shared TUI/RPC presenter.
- Use the private Rust helper with no passphrase cache/shared CLI unlock, create-only writes and no plaintext/migration fallback. Bind timed custody and every in-flight step to an opaque live controller; a new controller cannot inherit cached keys.
- Expose the same request, status, forget and capability operations through the controller-bound `kyz` domain API. Forget closes matching custody and stops future injection, not stored data/child plaintext/provider validity.
- Prove actual encrypted Node/helper save/restart, native Pi TUI save/restart/reapproval and two-peer Pi RPC save/deny/reuse/revoke/custody isolation with synthetic data, real shell delivery/redaction and artifact scans. Existing UI clients still require protected-entry/relay qualification; no Core grant authority or new visual-family approval is claimed.

## 4.1.0

- Route protected credential entry through the host-neutral private presenter port shared by the local TUI and negotiated pi-tui-rpc input controller. Fail unavailable without a protected presenter; never use generic RPC/chat input.
- Preserve exact request scope, session generation/deadline checks, value-free receipts and shell redaction. Add a non-TUI controller/observer test reaching real local shell delivery and forget.
- This is the shared-input prerequisite, not encrypted save/reuse or unmodified-client support; those remain in `piext-3twv`. Deploy the updated `runtime-interactions` companion package.

## 4.0.0

- Add `request_secret`: masked human-only task credential entry with exact environment name, reason, bounded lifetime, cancellation and value-free receipts. Add `/kyz-set ENV_NAME`, `/kyz` and `/kyz-forget` for human control.
- Replace automatic full-vault enumeration/tag injection with explicit per-instance, memory-only grants. No persistent secret files or implicit unlock. Fail unavailable outside local TUI mode.
- Keep pre-spill streaming/output/metadata redaction; disclose that this is shell environment release, not broker isolation, and that expiry cannot recall plaintext. Clear grants and pending requests on session lifecycle changes.
- Remove legacy unmasked capture and credential-in-argv field setters. Add real shell/spill and Pi history/model-projection regression tests with synthetic credentials.

## 3.1.0 (extension bundle)

- Remove human-only slash-command help from the agent's secret context. Keep
  available environment-variable names, active scope and secret-handling rules.
- Verify injected context using a synthetic kyz executable: no secret values,
  no human command instructions, and preserved names/scope/safety guidance.
