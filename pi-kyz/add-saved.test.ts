import { expect, test } from "bun:test";
import type { PrivatePrompt } from "../runtime-interactions/private-ui";
import {
	type SavedPorts,
	addSavedCredential,
	approveSavedSelection,
	parseSavedArgs,
	pickerFailureMessage,
	suggestedName,
} from "./add-saved";
import { FlowStopped } from "./flow";
import type { PickerReply, SavedField } from "./vault-picker";

const VALUE = "synthetic-picked-field-canary-9462";
const PASS = "synthetic-picker-vault-pass-8571";
const items: SavedField[] = [
	{ service: "agent", key: "SERVICE_API_KEY", field: "value", revision: "a".repeat(64) },
	{ service: "vendor", key: "work", field: "token", revision: "b".repeat(64) },
];
function fixture(mode = "allow") {
	const controller = new AbortController();
	let locked = true;
	const calls: string[] = [];
	const prompts: PrivatePrompt[] = [];
	let selected: SavedField | undefined;
	let named = "";
	const ports: SavedPorts = {
		signal: controller.signal,
		check() {
			if (controller.signal.aborted) throw Error("stale interaction");
		},
		async vault() {
			return {
				async call(request): Promise<PickerReply> {
					calls.push(request.op);
					if (request.op === "status") return { status: "state", locked };
					if (request.op === "unlock") {
						locked = mode === "password";
						return { status: locked ? "unavailable" : "unlocked" };
					}
					if (request.op === "catalog") return { status: "catalog", items };
					if (request.op === "select") {
						selected = request.selection;
						return mode === "conflict"
							? { status: "conflict" }
							: {
									status: "value",
									value: VALUE,
									revision: mode === "wrong-revision" ? "c".repeat(64) : request.selection.revision,
								};
					}
					return { status: "locked" };
				},
			};
		},
		async ask(prompt) {
			prompts.push(prompt);
			if (prompt.kind === "secret") return { kind: "secret", value: PASS };
			if (mode === "abort") controller.abort();
			return { kind: "choice", id: mode === "deny" ? "deny" : "allow" };
		},
		async pick(list) {
			return mode === "cancel" ? null : mode === "forged" ? { ...items[1], field: "other" } : (list[1] ?? null);
		},
		async name() {
			return mode === "name-cancel" ? undefined : mode === "unsafe" ? "PATH" : "VENDOR_TOKEN";
		},
		onName(name) {
			named = name;
		},
	};
	return { ports, calls, prompts, controller, selected: () => selected, named: () => named };
}
test("all-service picker reads only the approved exact field/revision and keeps values out of UI metadata", async () => {
	const f = fixture();
	const result = await addSavedCredential("wrk --timeout 60", f.ports);
	expect(result).toEqual({
		request: { name: "VENDOR_TOKEN", reason: "Key chosen manually for this session.", ttl_seconds: 60 },
		value: VALUE,
	});
	expect(f.calls).toEqual(["status", "unlock", "catalog", "select"]);
	expect(f.selected()).toEqual(items[1]);
	expect(f.named()).toBe("VENDOR_TOKEN");
	expect(JSON.stringify(f.prompts)).not.toContain(VALUE);
	expect(JSON.stringify(f.prompts)).not.toContain(PASS);
	expect(f.prompts.at(-1)?.message).toContain("vendor/work");
});
test("cancel, bad password, alias refusal, unsafe names, denial and stale approval never request a value", async () => {
	for (const mode of ["cancel", "password", "name-cancel", "unsafe", "deny", "abort", "forged"]) {
		const f = fixture(mode);
		await expect(addSavedCredential("", f.ports)).rejects.toThrow();
		expect(f.calls).not.toContain("select");
	}
});
test("changed or uncorrelated revisions do not gain a new implicit approval/retry", async () => {
	for (const mode of ["conflict", "wrong-revision"]) {
		const f = fixture(mode);
		await expect(addSavedCredential("", f.ports)).rejects.toThrow();
		expect(f.calls.filter((op) => op === "select")).toEqual(["select"]);
	}
});
test("a draft carries selection and proposed name; the shared approval tail grants once", async () => {
	let drafted: unknown;
	const f = fixture();
	f.ports.onDraft = (draft) => {
		drafted = draft;
	};
	await addSavedCredential("wrk", f.ports);
	expect(drafted).toEqual({ selection: items[1], suggestion: "VENDOR_WORK_TOKEN", ttl_seconds: undefined });
	const retry = fixture();
	const result = await approveSavedSelection(retry.ports, { selection: items[1], suggestion: "VENDOR_WORK_TOKEN" });
	expect(result.request.name).toBe("VENDOR_TOKEN");
	expect(result.value).toBe(VALUE);
	expect(retry.calls).toEqual(["select"]);
	const denied = fixture("deny");
	await expect(approveSavedSelection(denied.ports, { selection: items[1], suggestion: "VENDOR_WORK_TOKEN" })).rejects.toThrow(
		"Credential interaction stopped."
	);
	expect(denied.calls).not.toContain("select");
	const conflicted = fixture("conflict");
	await expect(approveSavedSelection(conflicted.ports, { selection: items[1], suggestion: "VENDOR_WORK_TOKEN" })).rejects.toThrow(
		"Credential interaction stopped."
	);
	expect(conflicted.selected()).toEqual(items[1]);
});
test("failures explain where the picker stopped, value-free and as warnings", () => {
	const messages = [
		pickerFailureMessage(new FlowStopped("conflict")),
		pickerFailureMessage(new FlowStopped("missing")),
		pickerFailureMessage(new FlowStopped("declined")),
		pickerFailureMessage(new FlowStopped("unavailable")),
		pickerFailureMessage(Error("synthetic spawn failure")),
	];
	expect(messages[0].message).toContain("changed while you were choosing");
	expect(messages[1].message).toContain("no longer exists");
	expect(messages[2].message).toContain("timed out");
	expect(messages[3].message).toContain("terminal input");
	expect(messages[4].message).toContain("helper");
	expect(pickerFailureMessage(Error("Credential request invalidated.")).message).toContain("request window closed");
	const helper = pickerFailureMessage(Error("Encrypted credential helper unavailable (spawn error (ENOENT))."));
	expect(helper.message).toContain("did not open");
	expect(helper.message).toContain("ENOENT");
	for (const failure of messages.slice(1)) {
		expect(failure.message).toContain("No key was added");
		expect(JSON.stringify(failure)).not.toContain(VALUE);
		expect(JSON.stringify(failure)).not.toContain(PASS);
	}
	for (const failure of messages) expect(failure.type).toBe("warning");
});
test("manual timeout is optional and must be explicit, well formed and within existing request bounds", () => {
	expect(parseSavedArgs("vendor token")).toEqual({ query: "vendor token" });
	expect(parseSavedArgs("--timeout=30 vendor")).toEqual({ query: "vendor", ttl_seconds: 30 });
	for (const text of ["--timeout", "--timeout=", "--timeout 0", "--timeout 3601", "--timeout 1 --timeout 2", "--unknown", "\x1b"])
		expect(() => parseSavedArgs(text)).toThrow();
	expect(suggestedName(items[0])).toBe("SERVICE_API_KEY");
	expect(suggestedName(items[1])).toBe("VENDOR_WORK_TOKEN");
	expect(suggestedName({ ...items[1], service: "SSH" })).toBe("CREDENTIAL_KEY");
});
