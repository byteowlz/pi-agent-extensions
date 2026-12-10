# pi-error-recovery

Bounded provider-error recovery after Pi's native retries and queued work have fully settled.

- Correct unsupported reasoning settings using only provider-declared, SDK-known values. An explicit unsupported-reasoning error can disable reasoning.
- Retry unsupported image input once without image blocks; preserve the original session transcript.
- Wait for subscription resets only with a parsed relative delay, timezone-qualified ISO timestamp, `resets_at` epoch or explicitly zoned clock. Ambiguous/missing/past reset times stop; timezone-free dates are not guessed.
- Back off for recognized transient/rate-limit failures through `pi-schedule`, not a blocking shell or a second timer service.
- Stop for credentials, context limits, policy refusals, cancellation and unknown errors. Never switch models, refresh credentials or compact/delete history automatically.

Retries have one persisted episode budget (default 3, maximum 10), not a five-second counter. Success, genuine new user input or `/error-recovery reset` resets it. Delayed actions check the same session, branch leaf, model, thinking setting, configuration and idle state. User changes invalidate them. Learned restrictions no longer silently override later user choices.

## Configuration

First existing `pi-error-recovery.json`: cwd, `.pi/`, then the global Pi agent directory. Malformed JSON disables recovery. See [example](pi-error-recovery.example.json) and [schema](pi-error-recovery.schema.json).

```json
{
  "enabled": true,
  "maxRetries": 3,
  "retryMessage": "continue",
  "timedRecovery": true,
  "maxWaitMs": 86400000,
  "handlers": { "thinkingLevel": true, "imageInput": true },
  "advisor": {
    "enabled": false,
    "provider": "eavs-d3",
    "model": "vllm-sr/d3-lite",
    "minProbability": 0.9,
    "timeoutMs": 1500
  }
}
```

`genericParameter` and `debug` remain accepted compatibility settings; there is no arbitrary parameter mutator or learned override cache.

Timed recovery requires the matching `pi-schedule` version and honors its `sleep.mode` (`off`, `ask`, `allow`), duration bounds, pending cap and headless restrictions. Unavailable/denied sleep never falls back to immediate retry. `/sleep` lists waits; `/sleep cancel <n|id>` cancels one. Guarded recovery waits are deliberately discarded on reload/session resume because the original live guard cannot be reconstructed; ordinary user/agent sleeps still resume normally.

The optional System One adviser uses registry-resolved authentication. It classifies otherwise-unhandled errors but **cannot authorize actions**, supply reset times or override deterministic rules. It is off by default: enabling it sends best-effort-redacted error text to the configured provider. Redaction is not anonymity. Winning probability—not entropy-style confidence—is thresholded; the threshold is provisional, not production calibration. Advice is not stored as training labels.

## Commands and private dataset tooling

- `/error-recovery [status|debug|reset]`
- `just test-error-recovery`
- `just error-corpus …` — local census, restricted JSONL export, explicit label review and evaluation. Use only a consented, redacted corpus.

No extension installation, live reload, model training or publication is performed by these commands.
