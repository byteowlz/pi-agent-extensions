/** The agent kinds `herdr agent start --help` lists; undefined when the help is not that shape. */
export function herdrKinds(help: string): string[] | undefined {
	if (help.length > 64 * 1024) return undefined;
	const values = /\[possible values:\s*([^\]]+)\]/
		.exec(help)?.[1]
		?.split(",")
		.map((v) => v.trim());
	if (!values?.length || values.length > 128 || values.some((v) => !/^[a-z][a-z0-9_-]{0,63}$/.test(v))) return undefined;
	return values;
}

/** Kinds are discovered from the installed Herdr CLI, not delegation policy or shell commands. */
export function assertHandoffKind(kind: string, help: string): void {
	if (help.length > 64 * 1024) throw Error("Herdr kind discovery exceeded its output limit.");
	const values = herdrKinds(help);
	if (!values) throw Error("Cannot discover supported Herdr agent kinds; no launch was attempted.");
	if (!values.includes(kind))
		throw Error(
			`Unsupported handoff agent: ${kind}. Installed Herdr supports: ${values.join(", ")}. No substitute was selected.`
		);
}

/** Resolve only requested launch intent; a native default is not an observed model identity. */
export async function resolveHandoffLaunchModel(
	kind: string,
	requested: string | undefined,
	current: { provider: string; id: string } | undefined,
	readHelp: () => Promise<string>
): Promise<string> {
	if (kind === "pi") {
		if (requested) return requested;
		if (!current) throw Error("Select a current model before /handoff.");
		return `${current.provider}/${current.id}`;
	}
	assertHandoffKind(kind, await readHelp());
	return nativeHandoffModel(kind, requested) ?? "native-default";
}
const yoloFlags = new Map([
	["agy", "--dangerously-skip-permissions"],
	["claude", "--dangerously-skip-permissions"],
	["codex", "--dangerously-bypass-approvals-and-sandbox"],
]);
/** Explicit launch opt-in only; never inferred from task text or general delegation policy. */
export function handoffYoloArgs(kind: string, yolo = false): string[] {
	if (!yolo) return [];
	const flag = yoloFlags.get(kind);
	if (!flag) throw Error(`No verified --yolo mapping for ${kind}; no launch or permission settings changed.`);
	return [flag];
}
export function nativeHandoffArgs(model: string | undefined, kind = "pi", yolo = false): string[] {
	const args = [...(model ? ["--model", model] : []), ...handoffYoloArgs(kind, yolo)];
	return args.length ? ["--", ...args] : [];
}

// These CLIs expose a native --model value. Others keep their own configured defaults.
const nativeModelKinds = new Set(["agy", "claude", "codex"]);
export function nativeHandoffModel(kind: string, model: string | undefined): string | undefined {
	if (model === undefined) return undefined;
	if (!nativeModelKinds.has(kind))
		throw Error(`Explicit --model is not supported for handoff agent ${kind}; omit it to use that CLI\'s configuration.`);
	if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/.test(model))
		throw Error("Use a native model ID without whitespace, control characters or flags.");
	return model;
}
