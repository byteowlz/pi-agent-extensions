export const MAX_HANDOFF_PROMPT_BYTES = 8 * 1024;
export interface HandoffArgs {
	mode: "current_tab" | "new_tab";
	cwd: string;
	prompt: string;
	model?: string;
	kind?: string;
	yolo?: boolean;
	sourceContinues?: boolean;
}
const usage = "Usage: /handoff [--continue] [directory] [--agent kind] [--model model] [--yolo] [-- prompt]";
interface Token {
	value: string;
	start: number;
	end: number;
}
/** Prefix tokens only; the remaining prompt is opaque, never shell-expanded. */
function token(input: string, offset: number): Token | undefined {
	const whitespace = input.slice(offset).search(/\S/);
	if (whitespace < 0) return undefined;
	const start = offset + whitespace;
	const quote = ['"', "'"].includes(input[start]) ? input[start] : undefined;
	let end = start + (quote ? 1 : 0);
	let value = "";
	while (end < input.length) {
		const char = input[end];
		if (quote && char === quote) {
			if (end + 1 < input.length && !/\s/.test(input[end + 1])) throw Error(usage);
			return { value, start, end: end + 1 };
		}
		if (!quote && /\s/.test(char)) break;
		if (quote && char === "\\" && [quote, "\\"].includes(input[end + 1])) end++;
		value += input[end++];
	}
	if (quote) throw Error(`Unclosed directory/model quote. ${usage}`);
	return { value, start, end };
}
function optionName(value: string): "model" | "agent" | undefined {
	const name = value.split("=")[0];
	return name === "--model" ? "model" : name === "--agent" ? "agent" : undefined;
}
function optionValue(input: string, next: Token, name: string): { value: string; end: number } {
	const flag = `--${name}`;
	const value = next.value === flag ? token(input, next.end) : { value: next.value.slice(flag.length + 1), end: next.end };
	if (!value?.value || value.value.startsWith("--")) throw Error(`${flag} requires a value.`);
	return { value: value.value, end: value.end };
}
interface PrefixOptions {
	model?: string;
	agent?: string;
	yolo?: boolean;
	sourceContinues?: boolean;
}
function prefixOption(input: string, next: Token, options: PrefixOptions): number | undefined {
	if (next.value === "--yolo" || next.value === "--continue") {
		const key = next.value === "--yolo" ? "yolo" : "sourceContinues";
		if (options[key]) throw Error(`Specify ${next.value} only once.`);
		options[key] = true;
		return next.end;
	}
	const name = optionName(next.value);
	if (!name) return undefined;
	if (options[name] !== undefined) throw Error(`Specify --${name} only once.`);
	const option = optionValue(input, next, name);
	options[name] = option.value;
	return option.end;
}
function prefix(input: string): PrefixOptions & { directory?: string; prompt: string } {
	let at = 0;
	let directory: string | undefined;
	const options: PrefixOptions = {};
	let prompt = "";
	for (let next = token(input, at); next; next = token(input, at)) {
		at = next.end;
		if (next.value === "--") {
			prompt = input.slice(at).trim();
			break;
		}
		const end = prefixOption(input, next, options);
		if (end !== undefined) {
			at = end;
			continue;
		}
		if (next.value.startsWith("--")) throw Error(`Unknown handoff option: ${next.value}. ${usage}`);
		if (directory !== undefined) {
			prompt = input.slice(next.start).trim();
			break;
		}
		directory = next.value;
	}
	return { directory, ...options, prompt };
}
function wholeDirectory(input: string, cwd: string, resolver: (input: string, cwd: string) => string): string | undefined {
	if (!input || input.startsWith("--")) return undefined;
	try {
		return resolver(input, cwd);
	} catch (error) {
		if ((error as Error).message.includes("ambiguous")) throw error;
		return undefined;
	}
}
export function parseHandoffArgs(
	raw: string,
	cwd: string,
	resolveDirectory: (input: string, cwd: string) => string
): HandoffArgs {
	const input = raw.trim();
	if (Buffer.byteLength(input) > MAX_HANDOFF_PROMPT_BYTES + 8192 || input.includes("\0"))
		throw Error("Handoff command is too large or contains NUL.");
	const whole = wholeDirectory(input, cwd, resolveDirectory);
	if (whole) return { mode: "new_tab", cwd: whole, prompt: "" }; // preserve old unquoted paths with spaces
	const { directory, model, agent: kind, yolo, sourceContinues, prompt } = prefix(input);
	if (kind && !/^[a-z][a-z0-9_-]{0,63}$/.test(kind))
		throw Error("Handoff --agent requires an exact Herdr agent kind, not a command or path.");
	if (Buffer.byteLength(prompt) > MAX_HANDOFF_PROMPT_BYTES) throw Error("Additional handoff prompt exceeds 8 KiB UTF-8.");
	return {
		mode: !sourceContinues && directory === undefined && (!kind || kind === "pi") ? "current_tab" : "new_tab",
		cwd: resolveDirectory(directory ?? cwd, cwd),
		prompt,
		...(model ? { model } : {}),
		...(kind ? { kind } : {}),
		...(yolo ? { yolo } : {}),
		...(sourceContinues ? { sourceContinues } : {}),
	};
}
