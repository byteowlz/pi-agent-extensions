import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, Key, type TUI, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type PrivatePrompt, type PrivateUiResult, validPrivateAnswer } from "../runtime-interactions/private-ui.js";

type SecretPrompt = Extract<PrivatePrompt, { kind: "secret" }>;

/** Existing pi-sudo/pi-ssh-key masked prompt shell; never use ordinary ui.input for secrets. */
export function createSecretInput(
	prompt: SecretPrompt,
	tui: { requestRender(): void },
	theme: ExtensionContext["ui"]["theme"],
	done: (value: string | null) => void,
	signal: AbortSignal
) {
	let value = "";
	let paste: string | undefined;
	let closed = false;
	let invalid = false;
	const cleanup = () => {
		value = "";
		paste = undefined;
		signal.removeEventListener("abort", abort);
	};
	const finish = (result: string | null) => {
		if (closed) return;
		closed = true;
		cleanup();
		done(result);
	};
	const abort = () => finish(null);
	signal.addEventListener("abort", abort, { once: true });
	if (signal.aborted) queueMicrotask(abort);

	const append = (text: string) => {
		if (!text) return;
		if (!validPrivateAnswer({ kind: "secret", value: value + text }, prompt)) invalid = true;
		else {
			value += text;
			invalid = false;
		}
	};
	const acceptPaste = (data: string) => {
		paste = (paste ?? "") + (data.startsWith("\x1b[200~") ? data.slice(6) : data);
		const end = paste.indexOf("\x1b[201~");
		if (end >= 0) {
			append(paste.slice(0, end)); // Never interpret pasted Enter/Escape as consent.
			paste = undefined;
		} else if (Buffer.byteLength(paste) > prompt.maxBytes + 16) finish(null);
	};
	return {
		handleInput(data: string) {
			if (closed || signal.aborted) return;
			if (paste !== undefined || data.startsWith("\x1b[200~")) {
				acceptPaste(data);
			} else if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
				finish(null);
			} else if (matchesKey(data, Key.enter)) {
				if (validPrivateAnswer({ kind: "secret", value }, prompt) && !invalid) finish(value);
			} else if (matchesKey(data, Key.backspace)) {
				value = Array.from(value).slice(0, -1).join("");
				invalid = false;
			} else if (matchesKey(data, Key.ctrl("u"))) {
				value = "";
				invalid = false;
			} else if (!data.includes("\x1b")) {
				append(data);
			}
			tui.requestRender();
		},
		render(width: number): string[] {
			const w = Math.max(1, width - 2);
			return [
				theme.fg("accent", "─".repeat(Math.max(0, width))),
				...wrapTextWithAnsi(prompt.title, w).map((line) => theme.fg("text", ` ${line}`)),
				...wrapTextWithAnsi(prompt.message, w).map((line) => theme.fg("warning", ` ${line}`)),
				` Hidden input: ${theme.fg("accent", value ? "********" : "")}`,
				theme.fg(
					"error",
					invalid ? " Use a single line without special controls. If it is too long, shorten it. Ctrl-U clears." : ""
				),
				theme.fg("dim", " Enter: continue; Esc: cancel; Ctrl-U: clear. Closes if unanswered."),
				theme.fg("accent", "─".repeat(Math.max(0, width))),
			].map((line) => truncateToWidth(line, width));
		},
		invalidate() {
			/* Rendering is stateless and uses the current theme. */
		},
		dispose() {
			closed = true;
			cleanup();
		},
	};
}

export async function presentLocal(ctx: ExtensionContext, prompt: PrivatePrompt, signal: AbortSignal): Promise<PrivateUiResult> {
	if (ctx.mode !== "tui" || !ctx.hasUI) return { kind: "unavailable" };
	if (prompt.kind === "choice") {
		const label = await ctx.ui.select(
			`${prompt.title}\n\n${prompt.message}\n\nTime left to answer`,
			prompt.options.map((o) => o.label),
			{ signal, timeout: prompt.timeoutMs }
		);
		const option = prompt.options.find((o) => o.label === label);
		return option ? { kind: "choice", id: option.id } : { kind: "cancel" };
	}
	const value = await promptSecret(ctx, prompt, signal);
	return value === null || value === undefined ? { kind: "cancel" } : { kind: "secret", value };
}

/** Common native integration; each widget still owns its abort/disposal callback. */
export async function nativeDialog<T>(
	ctx: ExtensionContext,
	signal: AbortSignal,
	blocked: { kind: "auth" | "question" | "permission"; message: string },
	make: (tui: TUI, theme: ExtensionContext["ui"]["theme"], done: (value: T | null) => void) => Component
): Promise<T | null> {
	if (ctx.mode !== "tui" || !ctx.hasUI || signal.aborted) return null;
	const presentation = { overlay: false, blocked };
	return await ctx.ui.custom<T | null>((tui, theme, _keys, done) => make(tui, theme, done), presentation);
}
export async function promptSecret(ctx: ExtensionContext, prompt: SecretPrompt, signal: AbortSignal) {
	return await nativeDialog<string>(ctx, signal, { kind: "auth", message: prompt.title }, (tui, theme, done) =>
		createSecretInput(prompt, tui, theme, done, signal)
	);
}
