import { expect, test } from "bun:test";
import { assertHandoffKind, nativeHandoffArgs, nativeHandoffModel, resolveHandoffLaunchModel } from "./handoff-target.js";

test("kinds follow the installed Herdr list, not a frozen extension allowlist or arbitrary executables", () => {
	const help = "Options:\n --kind <KIND>\n [possible values: pi, claude, codex,\n agy, future_cli]";
	for (const kind of ["pi", "agy", "codex", "claude", "future_cli"]) expect(() => assertHandoffKind(kind, help)).not.toThrow();
	for (const kind of ["fx", "../agy", "AGY"]) expect(() => assertHandoffKind(kind, help)).toThrow("Unsupported");
	for (const text of ["", '{"result":{}}', "[possible values: agy, $(touch nope)]", "x".repeat(65537)])
		expect(() => assertHandoffKind("agy", text)).toThrow();
});
test("Pi preserves its selection; other CLIs do not inherit it or fabricate an observed model", async () => {
	const help = async () => "[possible values: pi, agy, claude, codex]";
	const current = { provider: "fixture", id: "one" };
	expect(
		await resolveHandoffLaunchModel("pi", undefined, current, () => {
			throw Error("Pi does not need kind discovery");
		})
	).toBe("fixture/one");
	expect(await resolveHandoffLaunchModel("pi", "fixture/two", undefined, help)).toBe("fixture/two");
	await expect(resolveHandoffLaunchModel("pi", undefined, undefined, help)).rejects.toThrow("current model");
	expect(await resolveHandoffLaunchModel("agy", undefined, current, help)).toBe("native-default");
	expect(await resolveHandoffLaunchModel("agy", "native-two", undefined, help)).toBe("native-two");
	expect(nativeHandoffArgs(undefined)).toEqual([]);
	expect(nativeHandoffArgs("native-two")).toEqual(["--", "--model", "native-two"]);
});

test("--yolo maps only verified native targets and preserves a single CLI-argument boundary", () => {
	for (const kind of ["agy", "claude"])
		expect(nativeHandoffArgs(undefined, kind, true)).toEqual(["--", "--dangerously-skip-permissions"]);
	expect(nativeHandoffArgs("native-two", "codex", true)).toEqual([
		"--",
		"--model",
		"native-two",
		"--dangerously-bypass-approvals-and-sandbox",
	]);
	for (const kind of ["pi", "future_cli", "constructor"])
		expect(() => nativeHandoffArgs(undefined, kind, true)).toThrow("No verified --yolo");
	for (const kind of ["agy", "claude", "codex", "pi", "future_cli"]) {
		expect(nativeHandoffArgs(undefined, kind, false)).toEqual([]);
		expect(nativeHandoffArgs("native-two", kind)).toEqual(["--", "--model", "native-two"]);
	}
});

test("native models are literal known-CLI values, never Pi registry guesses or extra launch flags", () => {
	for (const kind of ["agy", "claude", "codex"]) expect(nativeHandoffModel(kind, "native/model-v2")).toBe("native/model-v2");
	expect(nativeHandoffModel("future_cli", undefined)).toBeUndefined();
	expect(() => nativeHandoffModel("future_cli", "some-model")).toThrow("not supported");
	for (const model of ["", "--unsafe", "a\nb", "a b", "$(touch x)", "a".repeat(257)])
		expect(() => nativeHandoffModel("agy", model)).toThrow();
});
