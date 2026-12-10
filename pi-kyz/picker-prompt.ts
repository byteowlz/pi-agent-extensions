/** Native metadata-only search. Key values never enter this component. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, Key, SelectList, fuzzyFilter, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { nativeDialog } from "./prompt.js";
import { validateRequest } from "./session.js";
import type { SavedField } from "./vault-picker.js";

export const safeLabel = (text: string) =>
	text.replace(/[\p{Cc}\p{Cf}]/gu, (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`);
export const fieldLabel = (item: SavedField) => `${safeLabel(item.service)}/${safeLabel(item.key)} · ${safeLabel(item.field)}`;

export function createSavedPicker(
	items: readonly SavedField[],
	query: string,
	tui: { requestRender(): void },
	theme: ExtensionContext["ui"]["theme"],
	done: (item: SavedField | null) => void,
	signal: AbortSignal
) {
	const input = new Input({
		prompt: "Search: ",
		placeholder: "Entry name, service or field",
		placeholderStyle: (text) => theme.fg("dim", text),
	});
	input.handleInput(query.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 256));
	let focused = true;
	let closed = false;
	let pasting = false;
	let suppressSubmit = false;
	let pasteBytes = 0;
	const rows = items.map((item, index) => ({ value: String(index), label: fieldLabel(item) }));
	let matches = rows;
	let list: SelectList;
	const finish = (value: SavedField | null) => {
		if (closed) return;
		closed = true;
		signal.removeEventListener("abort", abort);
		input.setValue("");
		done(value);
	};
	const abort = () => finish(null);
	const rebuild = () => {
		matches = fuzzyFilter(rows, input.getValue(), (row) => row.label);
		list = new SelectList(
			matches,
			8,
			{
				selectedPrefix: (text) => theme.fg("accent", text),
				selectedText: (text) => theme.fg("accent", text),
				description: (text) => theme.fg("muted", text),
				scrollInfo: (text) => theme.fg("dim", text),
				noMatch: () => theme.fg("warning", "No matching fields. Try a different search."),
			},
			{ maxPrimaryColumnWidth: 100, truncatePrimary: ({ text, maxWidth }) => truncateToWidth(text, maxWidth, "…") }
		);
	};
	rebuild();
	input.onSubmit = () => {
		const selected = list.getSelectedItem();
		if (!suppressSubmit && selected) finish(items[Number(selected.value)] ?? null);
	};
	input.onEscape = abort;
	signal.addEventListener("abort", abort, { once: true });
	if (signal.aborted) queueMicrotask(abort);
	return {
		get focused() {
			return focused;
		},
		set focused(value: boolean) {
			focused = value;
			input.focused = value;
		},
		handleInput(data: string) {
			if (closed || signal.aborted) return;
			if (matchesKey(data, Key.ctrl("c"))) {
				finish(null);
				return;
			}
			if (data.includes("\x1b[200~")) {
				pasting = true;
				pasteBytes = 0;
			}
			suppressSubmit = pasting;
			if (pasting) {
				pasteBytes += Buffer.byteLength(data);
				if (pasteBytes > 4096) {
					finish(null);
					return;
				}
			}
			if (!pasting && (matchesKey(data, Key.up) || matchesKey(data, Key.down))) {
				list.handleInput(data);
			} else {
				const before = input.getValue();
				input.handleInput(data);
				input.setValue(input.getValue().replace(/[\p{Cc}\p{Cf}]/gu, ""));
				if (input.getValue().length > 256) input.setValue(input.getValue().slice(0, 256));
				if (input.getValue() !== before) rebuild();
			}
			if (data.includes("\x1b[201~")) pasting = false;
			suppressSubmit = false;
			tui.requestRender();
		},
		render(width: number): string[] {
			const w = Math.max(1, width - 2);
			input.focused = focused;
			const content = [
				theme.fg("accent", "─".repeat(Math.max(0, width))),
				theme.fg("accent", " Add a saved key"),
				theme.fg("dim", " Search all personal-vault entries and fields. Values are hidden."),
				"",
				...input.render(w).map((line) => ` ${line}`),
				"",
				...(matches.length
					? list.render(w)
					: [
							theme.fg(
								"warning",
								items.length
									? "No matching fields. Try a different search."
									: "No saved fields. Use /kyz-set NAME to save a key first."
							),
						]
				).map((line) => ` ${line}`),
				"",
				theme.fg(
					"dim",
					` ${matches.length} matching ${matches.length === 1 ? "field" : "fields"}. Enter chooses; access approval comes next.`
				),
				...wrapTextWithAnsi(" Up/down: move; type: search; Enter: choose; Esc: cancel.", width).map((line) =>
					theme.fg("dim", line)
				),
				theme.fg("accent", "─".repeat(Math.max(0, width))),
			];
			return content.map((line) => truncateToWidth(line, Math.max(1, width)));
		},
		invalidate() {
			input.invalidate();
			list.invalidate();
		},
		dispose() {
			closed = true;
			signal.removeEventListener("abort", abort);
			input.setValue("");
		},
	};
}

export async function askVariableName(
	ctx: ExtensionContext,
	suggestion: string,
	signal: AbortSignal,
	remaining: () => number
): Promise<string | undefined> {
	for (let attempt = 0; attempt < 3; attempt++) {
		if (signal.aborted) return undefined;
		const answer = await ctx.ui.input(`Environment variable name (Enter for ${suggestion})\n\nTime left to answer`, suggestion, {
			signal,
			timeout: remaining(),
		});
		if (answer === undefined) return undefined;
		try {
			return validateRequest({ name: answer.trim() || suggestion, reason: "Manually chosen saved key" }).name;
		} catch {
			ctx.ui.notify("Use a name such as SERVICE_API_KEY. Program settings such as PATH are not allowed.", "warning");
		}
	}
	return undefined;
}

export async function pickSavedField(
	ctx: ExtensionContext,
	items: readonly SavedField[],
	query: string,
	signal: AbortSignal
): Promise<SavedField | null> {
	return await nativeDialog<SavedField>(
		ctx,
		signal,
		{ kind: "question", message: "Choose a saved credential field" },
		(tui, theme, done) => createSavedPicker(items, query, tui, theme, done, signal)
	);
}
