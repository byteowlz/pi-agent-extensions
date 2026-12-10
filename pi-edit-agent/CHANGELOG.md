# Changelog

## 2.1.1

- Replace the hidden first-person edit announcement with a neutral `Continue.` default. Normalize the exact old shipped/example prompt in memory without rewriting config or conversation history; preserve other custom prompts.
- Keep both hidden and visible continuations extension-owned instead of using a fabricated human turn when visible. `display` changes rendering, not model input.
- Regression tests exercise the real edit command, native session tree and provider-facing projection with default, visible and old-example configurations. No live conversation edits or installation performed.

## 2.1.0

- The continuation prompt is now sent as a **hidden custom message**
  (`display: false`, `triggerTurn: true`): the model still knows the previous
  message was edited, but no "I edited your previous message" turn appears in
  the transcript. Set `hideContinuePrompt: false` for the old visible behaviour.

## 1.0.0

- Initial release.
- Adds the `/edit-agent` command: pick an assistant message on the current
  branch, edit its text, branch from its parent with the edited text, and
  optionally have the agent continue from the edit.
