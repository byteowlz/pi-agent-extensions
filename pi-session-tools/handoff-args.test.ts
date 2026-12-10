import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_HANDOFF_PROMPT_BYTES, parseHandoffArgs } from "./handoff-args.js";
import { resolveHandoffDirectory } from "./handoff.js";
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup() {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "handoff-args-"));
	roots.push(root);
	const cwd = join(root, "source");
	const target = join(root, "target");
	const spaced = join(root, "target space");
	for (const d of [cwd, target, spaced]) mkdirSync(d);
	return { cwd, target, spaced, parse: (text: string) => parseHandoffArgs(text, cwd, resolveHandoffDirectory) };
}
test("bare and legacy directory forms remain compatible", () => {
	const h = setup();
	expect(h.parse("")).toEqual({ mode: "current_tab", cwd: h.cwd, prompt: "" });
	expect(h.parse("target space")).toEqual({ mode: "new_tab", cwd: h.spaced, prompt: "" });
	expect(h.parse('"target space"')).toEqual({ mode: "new_tab", cwd: h.spaced, prompt: "" });
});
test("directory prompt and model options preserve opaque extra instructions", () => {
	const h = setup();
	const prompt = 'Focus tests; keep "quoted text".\nDo not deploy --model literal.';
	expect(h.parse(`target --model fixture/two -- ${prompt}`)).toEqual({
		mode: "new_tab",
		cwd: h.target,
		prompt,
		model: "fixture/two",
	});
	expect(h.parse('"target space" --model=fixture/two -- finish tests')).toEqual({
		mode: "new_tab",
		cwd: h.spaced,
		prompt: "finish tests",
		model: "fixture/two",
	});
	expect(h.parse("--model fixture/two target focus tests")).toEqual({
		mode: "new_tab",
		cwd: h.target,
		prompt: "focus tests",
		model: "fixture/two",
	});
	expect(h.parse("target focus --model is part of prose")).toEqual({
		mode: "new_tab",
		cwd: h.target,
		prompt: "focus --model is part of prose",
	});
});
test("current-tab prompt/model do not require a directory or backend", () => {
	const h = setup();
	expect(h.parse("-- focus tests")).toEqual({ mode: "current_tab", cwd: h.cwd, prompt: "focus tests" });
	expect(h.parse("--model fixture/two -- focus tests")).toEqual({
		mode: "current_tab",
		cwd: h.cwd,
		prompt: "focus tests",
		model: "fixture/two",
	});
	expect(h.parse("--model=fixture/two")).toEqual({ mode: "current_tab", cwd: h.cwd, prompt: "", model: "fixture/two" });
});
test("agent selection is exact, opaque prompt stays literal, and non-Pi always opens a new tab", () => {
	const h = setup();
	expect(h.parse("--agent agy -- Focus --agent literal.")).toEqual({
		mode: "new_tab",
		cwd: h.cwd,
		kind: "agy",
		prompt: "Focus --agent literal.",
	});
	expect(h.parse("target --agent=codex --model gpt-native -- Synthetic work.")).toEqual({
		mode: "new_tab",
		cwd: h.target,
		kind: "codex",
		model: "gpt-native",
		prompt: "Synthetic work.",
	});
	expect(h.parse("--agent pi")).toEqual({ mode: "current_tab", cwd: h.cwd, kind: "pi", prompt: "" });
	for (const raw of ["--agent", "--agent=", "--agent agy --agent claude", "--agent ../agy", '--agent "agy --unsafe"'])
		expect(() => h.parse(raw)).toThrow();
});

test("--yolo is an explicit boolean prefix option, never inferred from prompt text", () => {
	const h = setup();
	expect(h.parse("--agent agy --yolo -- Synthetic task.")).toEqual({
		mode: "new_tab",
		cwd: h.cwd,
		kind: "agy",
		yolo: true,
		prompt: "Synthetic task.",
	});
	expect(h.parse("target --yolo --agent codex --model native-model")).toEqual({
		mode: "new_tab",
		cwd: h.target,
		kind: "codex",
		yolo: true,
		model: "native-model",
		prompt: "",
	});
	expect(h.parse("--agent agy -- Please explain --yolo.").yolo).toBeUndefined();
	for (const raw of ["--yolo --yolo", "--yolo=true", "--yolo=false", "--no-yolo"]) expect(() => h.parse(raw)).toThrow();
});

test("--continue always opens a new tab; it is never inferred from instructions", () => {
	const h = setup();
	expect(h.parse("--continue")).toEqual({ mode: "new_tab", cwd: h.cwd, prompt: "", sourceContinues: true });
	expect(h.parse('"target space" --continue --agent codex --model native --yolo -- Separate task.')).toEqual({
		mode: "new_tab",
		cwd: h.spaced,
		prompt: "Separate task.",
		kind: "codex",
		model: "native",
		yolo: true,
		sourceContinues: true,
	});
	expect(h.parse("-- Explain --continue.")).toEqual({ mode: "current_tab", cwd: h.cwd, prompt: "Explain --continue." });
	for (const raw of ["--continue --continue", "--continue=true", "--continue=false", "--no-continue"])
		expect(() => h.parse(raw)).toThrow();
});

test("invalid options, broken quotes, oversized Unicode and ambiguous directories fail rather than guessing", () => {
	const h = setup();
	for (const arg of [
		'"target',
		"--model",
		"--model=",
		"--model fixture/one --model fixture/two",
		"--unknown value",
		`target -- ${"ü".repeat(MAX_HANDOFF_PROMPT_BYTES / 2 + 1)}`,
		"target -- x\0y",
	])
		expect(() => h.parse(arg)).toThrow();
	mkdirSync(join(h.cwd, "target"));
	expect(() => h.parse("target")).toThrow("ambiguous");
});
