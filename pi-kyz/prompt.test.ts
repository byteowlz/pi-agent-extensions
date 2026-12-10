import { expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionPrompt } from "./flow";
import { createSecretInput, presentLocal } from "./prompt";
import { uiFixture } from "./ui-fixture";

const spec = sessionPrompt({ name: "SERVICE_API_KEY", reason: "Synthetic fixture only", ttl_seconds: 60 });
function dialog() {
	return uiFixture((tui, theme, done, signal) => createSecretInput(spec, tui, theme, done, signal));
}

test("choice separates the question, explanation and answer countdown without changing cancellation or timeout", async () => {
	const signal = new AbortController().signal;
	let heading = "";
	let options: unknown;
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			select: async (title: string, _labels: string[], settings: unknown) => {
				heading = title;
				options = settings;
				return "Allow for this session";
			},
		},
	} as unknown as ExtensionContext;
	const prompt = {
		kind: "choice" as const,
		title: "Let the agent use SERVICE_API_KEY?",
		message: "Your key is saved in kyz. Allow access for the rest of this session.",
		timeoutMs: 80_000,
		options: [
			{ id: "allow", label: "Allow for this session" },
			{ id: "deny", label: "Keep saved, don't allow" },
		],
	};
	expect(await presentLocal(ctx, prompt, signal)).toEqual({ kind: "choice", id: "allow" });
	expect(heading).toBe(`${prompt.title}\n\n${prompt.message}\n\nTime left to answer`);
	expect(options).toEqual({ signal, timeout: 80_000 });
});

test("masked prompt never renders value or length and clears on completion/disposal", () => {
	const { component, results } = dialog();
	component.handleInput("päss𐐀");
	for (const width of [1, 20, 80, 150]) expect(component.render(width).join("\n")).not.toContain("päss");
	component.handleInput("\x7f");
	component.handleInput("word");
	expect(component.render(150).join("\n")).toContain("********");
	component.handleInput("\r");
	expect(results).toEqual(["pässword"]);
	component.handleInput("late");
	component.handleInput("\r");
	expect(results).toEqual(["pässword"]);
	expect(component.render(150).join("\n")).not.toContain("********");
	component.dispose();
});

test("bracketed paste cannot submit, cancel or inject terminal controls", () => {
	const { component, results } = dialog();
	component.handleInput("\x1b[200~synthetic-");
	component.handleInput("secret\x1b[201~\r");
	expect(results).toEqual([]);
	component.handleInput("\r");
	expect(results).toEqual(["synthetic-secret"]);
	const bad = dialog();
	bad.component.handleInput("\x1b[200~evil\r\x1b[201~");
	bad.component.handleInput("\r");
	expect(bad.results).toEqual([]);
	bad.component.handleInput("\x15");
	bad.component.handleInput("safe");
	bad.component.handleInput("\r");
	expect(bad.results).toEqual(["safe"]);
});

test("a request-owned timeout closes its prompt and discards late input", async () => {
	const signal = AbortSignal.timeout(5);
	let resolve: (value: string | null) => void = () => undefined;
	const completed = new Promise<string | null>((done) => {
		resolve = done;
	});
	const component = createSecretInput(
		spec,
		{
			requestRender() {
				/* No physical terminal in this unit test. */
			},
		},
		{ fg: (_color: string, text: string) => text } as ExtensionContext["ui"]["theme"],
		resolve,
		signal
	);
	component.handleInput("private-fixture");
	expect(await completed).toBeNull();
	component.handleInput("\r");
	expect(component.render(80).join("\n")).not.toContain("********");
});

test("abort/decline disposes private buffers and ignores late continuation", () => {
	for (const abort of [true, false]) {
		const { component, controller, results } = dialog();
		component.handleInput("private-fixture");
		if (abort) controller.abort();
		else component.handleInput("\x1b");
		component.handleInput("\r");
		expect(results).toEqual([null]);
		expect(component.render(80).join("\n")).not.toContain("********");
	}
});
