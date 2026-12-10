import { expect, test } from "bun:test";
import type { PrivatePrompt, PrivateUiResult } from "../runtime-interactions/private-ui";
import { type FlowPorts, FlowStopped, credentialFlow } from "./flow";
import type { VaultReply, VaultRequest } from "./vault";

const PASS = "synthetic-flow-master-98174";
const TOKEN = "synthetic-flow-selected-token-9831";
const spec = { name: "SERVICE_API_KEY", reason: "Synthetic flow only", ttl_seconds: 60 };
const choice = (id: string): PrivateUiResult => ({ kind: "choice", id });
const secret = (value: string): PrivateUiResult => ({ kind: "secret", value });
function fixture(answers: PrivateUiResult[], initial?: string) {
	let locked = true;
	let saved = initial;
	let opened = 0;
	const signal = new AbortController();
	const prompts: PrivatePrompt[] = [];
	const calls: string[] = [];
	const ports: FlowPorts = {
		signal: signal.signal,
		check() {
			if (signal.signal.aborted) throw new Error("Invalidated fixture request");
		},
		async ask(prompt) {
			prompts.push(prompt);
			const answer = answers.shift();
			if (!answer) throw new Error("Missing fixture answer");
			return answer;
		},
		async vault() {
			opened += 1;
			return {
				async call(request: VaultRequest): Promise<VaultReply> {
					calls.push(request.op);
					if (request.op === "status") return { status: "state", locked };
					if (request.op === "unlock") {
						locked = request.passphrase !== PASS;
						return { status: locked ? "unavailable" : "unlocked" };
					}
					if (locked) return { status: "locked" };
					if (request.op === "create") {
						if (saved !== undefined) return { status: "conflict" };
						saved = request.value;
						return { status: "stored", revision: "a".repeat(64) };
					}
					if (request.op === "read")
						return saved === undefined ? { status: "absent" } : { status: "value", value: saved, revision: "a".repeat(64) };
					locked = true;
					return { status: "locked" };
				},
			};
		},
	};
	return { ports, calls, prompts, signal, saved: () => saved, opened: () => opened };
}

test("session-only stays explicit and never opens a vault", async () => {
	const f = fixture([choice("session"), secret(TOKEN)]);
	expect(await credentialFlow(spec, f.ports)).toEqual({ kind: "value", value: TOKEN, stored: false });
	expect(f.opened()).toBe(0);
	expect(f.calls).toEqual([]);
	expect(JSON.stringify(f.prompts)).not.toContain(TOKEN);
});

test("default session lifetime is explicit in entry and saved-field release without changing prompt deadlines", async () => {
	const request = { name: spec.name, reason: spec.reason };
	for (const mode of ["session", "reuse"]) {
		const f = fixture(mode === "session" ? [choice(mode), secret(TOKEN)] : [choice(mode), secret(PASS), choice("allow")], TOKEN);
		await credentialFlow(request, f.ports);
		const release = f.prompts.at(-1);
		expect(release?.message).toContain("for the rest of this session");
		expect(release?.message).not.toContain("undefined");
		expect(f.prompts.every((p) => p.timeoutMs === 120_000)).toBe(true);
	}
});

test("saved-key approval is a plain decision, not storage jargon; saying no keeps the saved key", async () => {
	for (const ttl of [undefined, 60]) {
		const request = { name: spec.name, reason: "Create a synthetic preview", ...(ttl === undefined ? {} : { ttl_seconds: ttl }) };
		const f = fixture([choice("save"), secret(PASS), secret(TOKEN), choice("deny")]);
		expect(await credentialFlow(request, f.ports)).toEqual({ kind: "stored" });
		const prompt = f.prompts.at(-1);
		if (prompt?.kind !== "choice") throw Error("Missing approval choice");
		expect(prompt.title).toBe("Let the agent use SERVICE_API_KEY?");
		expect(prompt.message).toContain("Your key is saved in kyz.");
		expect(prompt.message).toContain(ttl === undefined ? "for the rest of this session" : "for 60 seconds");
		expect(prompt.message).toContain("commands can copy or send the key");
		expect(prompt.message).toContain("Agent's reason: Create a synthetic preview");
		expect(prompt.message).not.toMatch(/agent\/|#value|plaintext|broker isolation|session release/i);
		expect(prompt.options).toEqual([
			{ id: "allow", label: ttl === undefined ? "Allow for this session" : "Allow for 60 seconds" },
			{ id: "deny", label: "Keep saved, don't allow" },
		]);
		expect(f.saved()).toBe(TOKEN);
		expect(f.calls).toEqual(["status", "unlock", "create"]);
	}
});

test("save consent, masked unlock, credential entry and release permission are distinct", async () => {
	const f = fixture([choice("save"), secret(PASS), secret(TOKEN), choice("allow")]);
	expect(await credentialFlow(spec, f.ports)).toEqual({ kind: "value", value: TOKEN, stored: true });
	expect(f.calls).toEqual(["status", "unlock", "create"]);
	expect(f.saved()).toBe(TOKEN);
	expect(f.prompts.map((p) => p.kind)).toEqual(["choice", "secret", "secret", "choice"]);
	expect(f.prompts[1].title).toBe("Unlock your kyz vault");
	expect(f.prompts[2].title).toBe("Save SERVICE_API_KEY in kyz");
	expect(f.prompts[3].title).toBe("Let the agent use SERVICE_API_KEY?");
	for (const value of [PASS, TOKEN]) expect(JSON.stringify(f.prompts)).not.toContain(value);
});

test("storage is not release permission; declining release still stores without returning a private value", async () => {
	const f = fixture([choice("save"), secret(PASS), secret(TOKEN), choice("deny")]);
	expect(await credentialFlow(spec, f.ports)).toEqual({ kind: "stored" });
	expect(f.saved()).toBe(TOKEN);
	expect(f.calls).toEqual(["status", "unlock", "create"]);
});

test("reuse does not ask for the credential again or read before fresh release approval", async () => {
	const allow = fixture([choice("reuse"), secret(PASS), choice("allow")], TOKEN);
	expect(await credentialFlow(spec, allow.ports)).toEqual({ kind: "value", value: TOKEN, stored: false });
	expect(allow.calls).toEqual(["status", "unlock", "read"]);
	expect(allow.prompts.filter((p) => p.kind === "secret").map((p) => p.title)).toEqual(["Unlock your kyz vault"]);
	const deny = fixture([choice("reuse"), secret(PASS), choice("deny")], TOKEN);
	await expect(credentialFlow(spec, deny.ports)).rejects.toMatchObject({ status: "declined" });
	expect(deny.calls).toEqual(["status", "unlock"]);
});

test("decline, wrong password, missing saved entry and contention fail without plaintext/session fallback", async () => {
	for (const [answers, initial, expected] of [
		[[choice("decline")], undefined, "declined"],
		[[choice("save"), secret("wrong")], undefined, "unavailable"],
		[[choice("reuse"), secret(PASS), choice("allow")], undefined, "missing"],
		[[choice("save"), secret(PASS), secret(TOKEN)], "old-token", "conflict"],
	] as [PrivateUiResult[], string | undefined, string][]) {
		const f = fixture(answers, initial);
		const outcome = credentialFlow(spec, f.ports);
		await expect(outcome).rejects.toBeInstanceOf(FlowStopped);
		await expect(outcome).rejects.toMatchObject({ status: expected });
		expect(f.saved()).toBe(initial);
		if (expected === "conflict") expect(f.calls).toEqual(["status", "unlock", "create"]);
		if (expected === "declined") expect(f.opened()).toBe(0);
	}
});

test("a stale approval cannot fetch a field; unavailable presenters never open a vault", async () => {
	const stale = fixture([choice("reuse"), secret(PASS)], TOKEN);
	const original = stale.ports.ask;
	stale.ports.ask = async (prompt) => {
		if (prompt.title.startsWith("Let the agent use")) {
			stale.signal.abort();
			return choice("allow");
		}
		return original(prompt);
	};
	await expect(credentialFlow(spec, stale.ports)).rejects.toThrow("Invalidated");
	expect(stale.calls).toEqual(["status", "unlock"]);
	const unavailable = fixture([{ kind: "unavailable" }]);
	await expect(credentialFlow(spec, unavailable.ports)).rejects.toMatchObject({ status: "unavailable" });
	expect(unavailable.opened()).toBe(0);
});
