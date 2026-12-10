import { expect, test } from "bun:test";
import { ensureBrowserSsh } from "./ssh-access.ts";

const ok = { code: 0, stderr: "" };
const denied = { code: 255, stderr: "user@destination: Permission denied (publickey,password).\n" };
function fixture(replies, answer) {
	const probes = [];
	const prompts = [];
	return {
		probes,
		prompts,
		pi: {
			async exec(bin, args) {
				probes.push([bin, ...args]);
				return replies.shift();
			},
			events: {
				emit(event, req) {
					prompts.push(event);
					if (answer !== undefined) req.accept(Promise.resolve(answer));
				},
			},
		},
	};
}
test("current agent succeeds without asking; only authentication denial prompts then reprobes", async () => {
	const a = fixture([ok]);
	await ensureBrowserSsh(a.pi, {}, "destination", () => true);
	expect(a.prompts).toEqual([]);
	const b = fixture([denied, ok], true);
	await ensureBrowserSsh(b.pi, {}, "destination", () => true);
	expect(b.prompts).toEqual(["pi-ssh-key:request-for-host/v1"]);
	expect(b.probes.length).toBe(2);
	for (const p of b.probes) {
		expect(p.at(-1)).toBe("true");
		expect(p).toContain("StrictHostKeyChecking=yes");
		expect(p).toContain("BatchMode=yes");
	}
});
test("no key prompt on host-key failure; no retry on cancellation, missing provider or session switch", async () => {
	const a = fixture([{ code: 255, stderr: "Host key verification failed." }]);
	await expect(ensureBrowserSsh(a.pi, {}, "destination", () => true)).rejects.toThrow("ssh_preflight_failed");
	expect(a.prompts).toEqual([]);
	for (const a of [fixture([denied], false), fixture([denied]), fixture([denied], true)]) {
		let n = 0;
		await expect(ensureBrowserSsh(a.pi, {}, "destination", () => ++n === 1)).rejects.toThrow();
		expect(a.probes.length).toBe(1);
	}
});
