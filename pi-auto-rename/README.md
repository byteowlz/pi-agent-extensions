# Auto-Rename Extension for pi

Automatically generates descriptive session names based on the first user query, making it easier to find and resume sessions later.

In shared workspaces, the leading `@sender: Name` attribution line is excluded
from title generation before query truncation. The original message is unchanged;
inline sender mentions and later lines remain part of the query. This also applies
to regeneration and deterministic fallback. Metadata-only prompts are not titled.

## Features

- **Automatic naming**: Generates a session name as soon as the first prompt is sent
- **Configurable model**: Use any model accessible via pi (Anthropic, OpenAI, Google, etc.)
- **Model selection strategy**: Choose whether auto mode prefers current model or cheapest model
- **Fallback model**: Specify an alternative model if the primary fails
- **Deterministic fallback**: Generate names without LLM if all models fail
- **Custom prompts**: Customize the prompt used for name generation
- **Static or dynamic prefixes**: Use a fixed string or a shell command for the prefix
- **Readable-id suffix**: Append a deterministic `[adjective-noun-noun]` id
- **Prefix-only mode**: Skip LLM entirely and use just the prefix (e.g., workspace name)
- **Manual override**: Rename sessions manually via `/auto-rename <name>`
- **Regenerate names**: Force regeneration with `/auto-rename regen`
- **Agent rename tool**: The agent can rename the session via a `rename_session` tool (title sans readable id; the suffix is generated automatically)
- **Fork-safe readable ids**: The readable-id suffix is regenerated from the forked session's id on fork, so each branch gets a distinct stable id
- **Connectivity test**: Test model availability with `/auto-rename test`
- **TUI sync toggles**: Flip outbound/inbound tab-title sync at runtime with
  `/auto-rename outbound` and `/auto-rename sync` (persisted; inbound applies immediately)

## Installation

Copy or symlink the `auto-rename` directory to your pi extensions folder:

```bash
# Global installation
cp -r auto-rename ~/.pi/agent/extensions/

# Or project-local
cp -r auto-rename .pi/extensions/
```

Then reload pi or restart it.

## Herdr and tmux tab titles

Tab-title sync is disabled by default in both directions; automatic Pi session
naming still works. Set `syncTabTitle: true` (or `/auto-rename outbound on`)
to project Pi's title to the calling Herdr tab or
tmux window on session start/resume/fork and session-name changes, including
manual renames. Pi retains `[sub] Review Selection [mini-okay-soda]` and the tab
shows `[sub] Review Selection`: the `[sub]` role marker stays visible so
subagent tabs are identifiable at a glance, while the known session-derived or
configured readable-ID suffix is removed. `[side]` is presentation-only and is
still stripped. Other bracketed title text is preserved.

- Herdr resolves the live tab from the calling pane and verifies its registered
  session file. It never uses the UI-focused tab or a cached tab ID.
- tmux resolves the owning window from `TMUX_PANE`, not the active window.
- Multi-pane tabs/windows are skipped: no session has exclusive title ownership.
- Herdr failure never falls back to an outer tmux window. Missing hosts and
  timeouts do not interrupt Pi naming. Pending work is fenced on session
  replacement/shutdown. No host focus changes or Herdr core changes are made.
- Set `syncTabTitle: false` to disable independently of automatic naming. This is
  one-way Pi → tab sync. tmux treats the renamed window as manually named,
  disabling automatic window naming.

### Inbound sync (host → Pi), opt-in

`syncTabTitleInbound: false` (default) leaves host → Pi sync off. Set it to
`true` to also listen for host tab renames and apply them to the Pi session
name:

- **Herdr** subscribes to `tab.renamed` over the session socket
  (`events.subscribe`), the same socket the official Herdr Pi integration uses.
  No Herdr core changes are required.
- **tmux** registers a per-window `window-renamed` hook that writes the new
  label to a private inbox file this process tails. The hook is removed on
  shutdown.

Safety rules, all covered by tests:

- The incoming label replaces the session **base name**; the canonical
  `[readable-id]` for the current session is always re-appended, so a sidebar
  rename can never drop or spoof the readable id.
- Any readable-id-shaped suffix in the incoming label is stripped first, so a
  host cannot inject a forged id.
- Ownership is verified on every event: the event's tab must be the live,
  single-pane tab whose registered session file matches this session. Foreign
  tabs, hijacked panes and shared tabs are ignored.
- Echoes of the title this extension just pushed are ignored for a short window,
  so outbound projection never fights user input.
- Labels are sanitized (control characters removed, bounded length) and never
  executed. Host failures are best-effort and never break Pi naming.
- After session replacement/shutdown the listener stops and stale applications
  are dropped.

Example: a user renames the tab to `Deploy Checks` while Pi shows
`extensions: Fix Auth [brisk-sunflower-river]`; the Pi name becomes
`Deploy Checks [brisk-sunflower-river]`. The label replaces the whole name
(including any prefix); only the canonical readable id is re-appended.

Copied installations must refresh the **whole directory**, including `tab-title.ts`.

## Configuration

Create `auto-rename.json` in one of these locations (searched in order):

1. `./auto-rename.json` (current working directory)
2. `./.pi/auto-rename.json` (project-local)
3. `~/.pi/agent/auto-rename.json` (global)

### Default Configuration

```json
{
  "$schema": "./auto-rename.schema.json",
  "model": null,
  "fallbackModel": null,
  "fallbackDeterministic": "readable-id",
  "modelSelection": "current",
  "prompt": "Generate a short, descriptive title...",
  "prefix": "",
  "prefixCommand": null,
  "prefixOnly": false,
  "readableIdSuffix": false,
  "readableIdEnv": "PI_SESSION_READABLE_ID",
  "enabled": true,
  "debug": false
}
```

### Configuration Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `model` | object/null | `null` | Primary model to use (`{ provider, id }`). If null, auto selection is used. |
| `fallbackModel` | object/null | `null` | Fallback model if primary fails. If null, skip explicit fallback. |
| `fallbackDeterministic` | string | `"readable-id"` | Fallback if all LLMs fail: `"readable-id"` (adjective-noun-noun from session ID), `"truncate"` (first 50 chars), `"words"` (first 6 words), `"none"` |
| `modelSelection` | string | `"current"` | Auto strategy when `model`/`fallbackModel` are null: `"current"` (current model then cheapest) or `"cheapest"` (cheapest then current). |
| `prompt` | string | (see above) | Prompt template. Use `{{query}}` as placeholder |
| `prefix` | string | `""` | Static prefix before generated names |
| `prefixCommand` | string/null | `null` | Shell command to generate dynamic prefix (5s timeout) |
| `prefixOnly` | boolean | `false` | Skip LLM, use only prefix as full name |
| `readableIdSuffix` | boolean | `false` | Append `[readable-id]` to generated names |
| `syncTabTitle` | boolean | `false` | Sync only the title to the owning single-pane Herdr tab/tmux window |
| `syncTabTitleInbound` | boolean | `false` | Also apply host tab renames to the Pi session name, preserving the canonical readable id |
| `readableIdEnv` | string/null | `"PI_SESSION_READABLE_ID"` | Environment variable that can provide a readable-id suffix override |
| `maxQueryLength` | integer | `2000` | Max characters of user query sent to LLM prompt. Longer queries have their middle cut out, preserving beginning and end. |
| `maxNameLength` | integer | `80` | Max characters for the generated name (before prefix/suffix). LLM responses exceeding this are truncated. |
| `enabled` | boolean | `true` | Enable/disable auto-rename |
| `debug` | boolean | `false` | Show debug notifications |
| `wordlistPath` | string/null | `null` | Override path to `word_lists.toml` (relative to session cwd) |
| `wordlist` | object | `null` | Inline wordlist override (`{ adjectives: [], nouns: [] }`) |

### Example Configurations

**Using OpenAI with Google fallback:**
```json
{
  "model": { "provider": "openai", "id": "gpt-4o-mini" },
  "fallbackModel": { "provider": "google", "id": "gemini-2.0-flash" }
}
```

**Local Ollama with cloud fallback:**
```json
{
  "model": { "provider": "ollama", "id": "llama3.2" },
  "fallbackModel": { "provider": "anthropic", "id": "claude-3-5-haiku-20241022" },
  "fallbackDeterministic": "words"
}
```

**No LLM fallback, deterministic only on failure:**
```json
{
  "model": { "provider": "anthropic", "id": "claude-3-5-haiku-20241022" },
  "fallbackModel": null,
  "fallbackDeterministic": "readable-id"
}
```

**Dynamic prefix from git repo name:**
```json
{
  "prefixCommand": "basename $(git rev-parse --show-toplevel 2>/dev/null || pwd)"
}
```
Result: `my-project: Fix Authentication Bug`

**Workspace prefix + readable-id suffix:**
```json
{
  "prefixCommand": "basename $(git rev-parse --show-toplevel 2>/dev/null || pwd)",
  "readableIdSuffix": true
}
```
Result: `my-project: Fix Authentication Bug [brisk-sunflower-river]`

**Readable-id override from frontend:**
```json
{
  "readableIdSuffix": true,
  "readableIdEnv": "PI_SESSION_READABLE_ID"
}
```
Result: `my-project: Fix Authentication Bug [frontend-temp-id]`

**Workspace name only (no LLM):**
```json
{
  "prefixCommand": "basename $(git rev-parse --show-toplevel 2>/dev/null || pwd)",
  "prefixOnly": true
}
```

**Custom wordlist path for readable IDs:**
```json
{
  "fallbackDeterministic": "readable-id",
  "wordlistPath": "./word_lists.toml"
}
```
Result: `my-project`

**Git branch as prefix:**
```json
{
  "prefixCommand": "git branch --show-current 2>/dev/null || echo 'main'"
}
```
Result: `feature/auth: Add OAuth Support`

**Custom prompt for code-focused sessions:**
```json
{
  "prompt": "Generate a 3-5 word title for a coding session. Focus on the programming language, framework, or task. Based on:\n\n{{query}}\n\nReply with ONLY the title.",
  "prefix": "code: "
}
```

## Commands

| Command | Description |
|---------|-------------|
| `/auto-rename` | Show current session name |
| `/auto-rename <name>` | Manually set session name (preserves the readable-id suffix when `readableIdSuffix` is enabled) |
| `/auto-rename regen` | Force regenerate name from first query |
| `/auto-rename config` | Show current configuration (includes both sync flags) |
| `/auto-rename sync [on/off]` | Set or toggle inbound host→Pi tab sync (`syncTabTitleInbound`); applies immediately |
| `/auto-rename inbound [on/off]` | Alias of `sync [on/off]` |
| `/auto-rename outbound [on/off]` | Set or toggle Pi→host tab sync (`syncTabTitle`); restarts on next session start |
| `/auto-rename history` | List every name this session had, with provenance: who set it (user / agent / extension), how (manual, auto-llm, agent-tool, …) and which model generated LLM titles |
| `/auto-rename init` | Create default config in current directory |
| `/auto-rename test` | Test model connectivity |
| `/auto-rename model` | Open the registry model picker (TUI) and persist the chosen model; each row shows the model's context-window badge (e.g. `ctx 200k`, `ctx 1M`), which is also fuzzy-searchable and shown by `model list` |
| `/auto-rename model list` | List registry models, marking the configured one |
| `/auto-rename model off` | Clear the configured model override (fall back to `modelSelection`) |

### Agent Tool: `rename_session`

The extension registers a `rename_session` tool that the agent may call to set the
session's display name. The agent provides only a concise title; the readable-id
suffix is owned and generated by this extension and is appended automatically when
`readableIdSuffix` is enabled (and never duplicated).

The tool's description, prompt snippet and `name` parameter show the configured
`maxNameLength` character limit, so the model knows how long the title may be
before it submits one; titles over the limit are truncated at a word boundary
with an ellipsis. `maxNameLength` is read from config at extension load, so
restart pi (or reload the extension) after editing it for the advertised limit
to update.

Could be used, for example, when the agent has implemented a meaningful change or the
session's focus has shifted:

```json
{
  "name": "Implement OAuth flow"
}
```

### Fork Behavior

When a session is forked, the new session inherits the parent's title but must carry
a distinct stable readable id. The extension listens for `session_start` with reason
`fork` and regenerates the readable-id suffix from the forked session's id. An
environment override (`readableIdEnv`) is session-independent and is preserved as-is.

## How It Works

1. On `session_start`, the extension checks if the session already has a name
2. After the first `before_agent_start` event (first prompt send), it:
   - Resolves the prefix (runs `prefixCommand` if set, otherwise uses static `prefix`)
   - If `prefixOnly` is true: uses just the prefix as the session name
   - Otherwise: extracts the first user message and tries to generate a name:
     1. Try primary model
     2. If primary fails, try fallback model
     3. If both fail, use deterministic fallback (`readable-id`, `truncate`, `words`, or `none`)
   - Combines prefix + generated name and sets via `pi.setSessionName()`
3. The name appears in the session selector (`/resume`) instead of the first message

### Input and Output Guards

The extension protects against excessively long inputs and outputs:

- **Query truncation** (`maxQueryLength`, default 2000): When the user's first message is very long (e.g., pasting a large code block or document), the middle section is cut out and replaced with a `[...truncated...]` marker. The beginning (60%) and end (40%) of the query are preserved at word boundaries, keeping both the initial context and the trailing question/details. This prevents excessive token usage and keeps costs low.

- **Name length enforcement** (`maxNameLength`, default 80): If the LLM returns a name longer than `maxNameLength` characters, it is truncated at a word boundary with an ellipsis. This ensures session names stay readable in the session selector UI.

Both limits can be tuned in the config. Enable `debug: true` to see notifications when truncation occurs.

### Error Handling

The extension provides detailed error messages for common issues:

- **Provider not found**: Shows available providers
- **Model not found**: Indicates the model ID is invalid
- **No API key**: Reminds you to set the environment variable
- **Authentication failed (401/403)**: API key is invalid or expired
- **Rate limited (429)**: Too many requests, uses fallback
- **Timeout**: Network issues, uses fallback

Enable `debug: true` to see all error details.

### Fallback Chain

```
Configured model → Configured fallback → Auto strategy → Deterministic function → (no name)
      ↓                  ↓                 ↓                    ↓
   Success?           Success?     current/cheapest         "truncate" / "words"
      ↓                  ↓                 ↓                    ↓
    Done!              Done!             Done!             Done! (or skip if "none")
```

Auto strategy is controlled by `modelSelection`:
- `"current"`: current model, then cheapest
- `"cheapest"`: cheapest, then current

## Session File Format

The extension writes to the standard pi session format using `pi.setSessionName()`, which appends a `session_info` entry to the JSONL session file:

```json
{"type":"session_info","id":"...","parentId":"...","timestamp":"...","name":"Your Generated Name"}
```

This is the canonical field for session names in pi-agent session files.

## Requirements

- pi-coding-agent (pi)
- An API key for at least one configured model provider (or use `prefixOnly`)
- Node.js 18+

## Tips

- Use a fast, cheap model (like `claude-3-5-haiku` or `gpt-4o-mini`) for quick naming
- Set up a fallback model from a different provider for reliability
- Use `fallbackDeterministic: "readable-id"` for canonical session IDs
- Use `readableIdSuffix: true` when you want manual renames to keep the stable human-readable session id in the TUI
- Keep the prefix short to avoid truncation in the session selector
- Enable `debug: true` temporarily to troubleshoot issues
- Use `/auto-rename test` to verify model connectivity before relying on it
- The extension skips renaming if the session already has a name

## Files

- `index.ts` - Extension source code
- `auto-rename.schema.json` - JSON Schema (Draft-07) for configuration validation
- `auto-rename.example.json` - Example configuration file
- `README.md` - This documentation

## License

MIT

## Routing description

Besides the display name, a session can carry a one-line **routing description**
used to decide whether incoming work fits here. It is stored as an append-only
custom session entry and never enters LLM context:

```json
{
  "version": 1,
  "description": "Reviewing Herdr socket title-sync; needs a second pair of eyes",
  "topics": ["herdr", "pi-agent-extensions"],
  "by": "agent",
  "revision": 3,
  "updatedAt": "2026-10-20T19:00:00.000Z",
  "sessionId": "…"
}
```

Written as `customType: "pi-auto-rename:description/v1"` in the session JSONL,
so it is durable, travels with the file, and is readable by any local process.
`getBranch()` filtering on `type === "custom"` recovers the latest entry.

- **Agent** — the `describe_session` tool: one line, ≤280 characters, ≤8
  lower-case topic slugs (≤32 chars). Control characters are stripped; empty,
  oversized or secret-looking text is rejected with an actionable error.
- **Human** — `/auto-rename describe [text]` shows or sets it;
  `/auto-rename describe --clear` clears it. **Human text wins**: the tool
  refuses to overwrite a description whose `by` is `human`.
- **Fork** — a fork re-appends the parent's description with `inheritedFrom`
  set to the parent session id, so inherited intent is visible rather than
  silently assumed.

Exposure: `pi-tui-rpc` `get_state` returns `sessionDescription` and broadcasts a
`session_described` event on change. The extension also emits
`pi-auto-rename:described/v1` in-process for other extensions.

**Not authority.** The description is untrusted model output used for ranking;
never derive permissions, capability or trust from it, and prefer validated
`topics` plus cwd/repo/labels for reliable routing. It is stored in the session
file, so never put secrets in it.
