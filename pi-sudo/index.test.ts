import { describe, expect, test } from "bun:test";
import { GUARD_ALLOW_TOKEN, guardRelevantText, sudoGuardDecision } from "./index";

describe("pi-sudo guard: guardRelevantText", () => {
	test("preserves command substitution content (it executes)", () => {
		const text = guardRelevantText('echo "$(sudo reboot)"');
		expect(text).toContain("sudo reboot");
	});

	test("preserves backtick substitution content (it executes)", () => {
		const text = guardRelevantText("echo `sudo reboot`");
		expect(text).toContain("sudo reboot");
	});

	test("strips double-quoted text (data, not command position)", () => {
		const text = guardRelevantText('git commit -m "fix ssh host sudo handling"');
		expect(text).not.toContain("sudo");
	});

	test("strips single-quoted text", () => {
		const text = guardRelevantText("grep 'sudo faillock' /var/log/auth.log");
		expect(text).not.toContain("sudo");
	});

	test("strips comments", () => {
		const text = guardRelevantText("echo hi # run sudo later");
		expect(text).not.toContain("sudo");
	});
});

describe("pi-sudo guard: sudoGuardDecision", () => {
	test("blocks interactive local sudo", () => {
		expect(sudoGuardDecision("sudo systemctl restart nginx").block).toBe(true);
		expect(sudoGuardDecision("sudo systemctl restart nginx").remote).toBe(false);
	});

	test("blocks nested substitution sudo (it would execute)", () => {
		expect(sudoGuardDecision('echo "$(sudo reboot)"').block).toBe(true);
	});

	test("allows sudo -n (non-interactive)", () => {
		expect(sudoGuardDecision("sudo -n -l").block).toBe(false);
	});

	test("allows sudo mentioned only inside quotes (commit message case)", () => {
		expect(sudoGuardDecision('git commit -m "fix ssh host sudo handling"').block).toBe(false);
	});

	test("allows sudo mentioned only in comments", () => {
		expect(sudoGuardDecision("echo hi # run sudo later").block).toBe(false);
	});

	test("blocks interactive remote sudo through ssh", () => {
		const d = sudoGuardDecision("ssh workbox 'sudo systemctl restart foo'");
		expect(d.block).toBe(true);
		expect(d.remote).toBe(true);
	});

	test("reason mentions the escape token", () => {
		expect(sudoGuardDecision("sudo true").reason).toContain(GUARD_ALLOW_TOKEN);
	});
});

describe("pi-sudo guard: heredoc bodies that are data, not commands", () => {
	test("a commit message heredoc with backticked sudo is data", () => {
		const cmd = ["git commit -q -F - <<'EOF'", "fix: mention `sudo` and `ssh host 'sudo x'` in prose", "EOF"].join("\n");
		expect(sudoGuardDecision(cmd).block).toBe(false);
	});

	test("a local shell heredoc still counts", () => {
		expect(sudoGuardDecision("bash <<EOF\nsudo rm -rf /tmp/x\nEOF").block).toBe(true);
		expect(sudoGuardDecision("sh -c 'x' <<EOF\nsudo true\nEOF").block).toBe(true);
	});

	test("remote stdin heredoc is not a local command, even with bash -s", () => {
		const cmd = ["ssh box bash -s <<EOF", "sudo systemctl restart nginx", "EOF"].join("\n");
		// The remote branch scans the command line, not the stdin body.
		expect(sudoGuardDecision(cmd).block).toBe(false);
	});
});

import { validProtectedPrompt } from "../runtime-interactions/protected-prompts.js";
import { sudoPromptText } from "./index.js";

const asPrompt = (text: { title: string; message: string }) => ({
	kind: "secret",
	...text,
	timeoutMs: 120_000,
	maxBytes: 16_384,
});

test("the password prompt stays presentable for long commands, reasons and hosts", () => {
	// Before: a command over the 2000-unit limit made the prompt invalid, so it was
	// dropped and the agent was told the user had cancelled.
	const long = sudoPromptText({
		reason: "r".repeat(5000),
		scope: `remote:${"h".repeat(400)}`,
		command: `bash -c '${"x".repeat(5000)}'`,
	});
	expect(validProtectedPrompt(asPrompt(long))).toBe(true);
	expect(long.message).toContain("first 600 of 5010 characters shown");
	// Multi-line scripts and astral characters cannot break the limits or split a pair.
	const script = sudoPromptText({ scope: "local", command: `set -e\n${"🔧".repeat(1500)}\necho done` });
	expect(validProtectedPrompt(asPrompt(script))).toBe(true);
	expect(script.message).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	// A short command is shown exactly and unclipped.
	const short = sudoPromptText({ reason: "Install the package", scope: "local", command: "apt-get install -y jq" });
	expect(short).toEqual({
		title: "sudo: local password required",
		message: "Install the package | Scope: local | Exact command: apt-get install -y jq",
	});
	expect(sudoPromptText({ scope: "remote:build", command: "true" }).title).toBe("sudo: password required for remote:build");
});

test("a retry after a refused password says so in the prompt itself", () => {
	const retry = sudoPromptText({ scope: "local", command: "true" }, 1, 3);
	expect(retry.title).toBe("sudo: incorrect password, try again (2 of 3)");
	expect(retry.message.startsWith("sudo refused the previous password. ")).toBe(true);
	expect(validProtectedPrompt(asPrompt(retry))).toBe(true);
});
