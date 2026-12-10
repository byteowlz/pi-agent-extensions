import { expect, test } from "bun:test";
import { createLease, shouldReclaimInput } from "./lease";
import { PrivateUiBroker } from "./private-ui";

test("raw typing reclaims before submission; terminal query/focus replies and empty chunks do not", () => {
	for (const data of [
		"",
		"\x1b[12;34R",
		"\x1b[?1;2c",
		"\x1b[>0;136;0c",
		"\x1b[?1u",
		"\x1b[I",
		"\x1b[O",
		"\x1b]11;rgb:ffff/ffff/ffff\x07",
	])
		expect(shouldReclaimInput(data)).toBe(false);
	for (const data of ["x", "ü", "\r", "\x03", "\x1b[A", "\x1b[97u", "\x1b[97;5u", "\x1b[200~pasted\x1b[201~"])
		expect(shouldReclaimInput(data)).toBe(true);
});

test("input-lease loss revokes custody owner identities even between completed prompts; reacquisition is fresh", async () => {
	const lease = createLease({ confirmTakeover: async () => true, onChange: () => broker.leaseChanged() });
	const broker = new PrivateUiBroker(
		() => {
			/* No presentation needed for owner lifetime evidence. */
		},
		(id) => lease.heldBy(id),
		() => lease.owner() === "remote"
	);
	broker.handle("client", { type: "private_ui_attach", version: 1, secretInput: true }, () => {
		/* Attach ack is metadata only. */
	});
	const local = broker.ownerFor(null);
	expect(local?.signal.aborted).toBe(false);
	await lease.requestRemote("client");
	expect(local?.signal.aborted).toBe(true);
	const first = broker.ownerFor("client");
	expect(first?.signal.aborted).toBe(false);
	expect(broker.ownerFor("client")?.key).toBe(first?.key);
	expect(broker.ownerFor("observer")).toBeUndefined();
	if (shouldReclaimInput("x")) lease.onTuiInput();
	expect(first?.signal.aborted).toBe(true);
	await lease.requestRemote("client");
	const second = broker.ownerFor("client");
	expect(second?.key).not.toBe(first?.key);
	expect(second?.signal.aborted).toBe(false);
	broker.disconnect("client");
	expect(second?.signal.aborted).toBe(true);
});
