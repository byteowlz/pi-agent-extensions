import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrivateUiRequestFrame } from "../runtime-interactions/private-ui";
import { type Hub, createHub } from "./hub";
import { PrivateUiBroker } from "./private-ui";

async function peer(path: string) {
	const socket = new net.Socket();
	const lines: string[] = [];
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		const parts = buffer.split("\n");
		buffer = parts.pop() ?? "";
		lines.push(...parts);
	});
	await new Promise<void>((resolve, reject) => {
		socket.once("error", reject);
		socket.connect(path, resolve);
	});
	return {
		socket,
		lines,
		send: (frame: unknown) => socket.write(`${JSON.stringify(frame)}\n`),
		async wait(type: string, status?: string) {
			const deadline = Date.now() + 2000;
			while (Date.now() < deadline) {
				const found = lines
					.map((line) => JSON.parse(line) as Record<string, unknown>)
					.find((f) => f.type === type && (status === undefined || f.status === status));
				if (found) return found;
				await Bun.sleep(5);
			}
			throw new Error("Private UI socket fixture timed out");
		},
	};
}

test("real private socket delivers an answer only to the handler, never either client's outgoing stream", async () => {
	const root = mkdtempSync(join(tmpdir(), "private-ui-socket-"));
	const socketPath = join(root, "session.sock");
	const canary = "synthetic_socket_credential_68290";
	let hub: Hub;
	const broker = new PrivateUiBroker(
		(client, frame) => hub.send(client, frame),
		(id) => id === "c1",
		() => true
	);
	hub = createHub({
		socketPath,
		onDisconnect: (client) => broker.disconnect(client),
		onLine: (client, value, reply) => {
			if (!broker.handle(client, value, reply)) reply({ type: "unsupported" });
		},
	});
	let owner: Awaited<ReturnType<typeof peer>> | undefined;
	let observer: Awaited<ReturnType<typeof peer>> | undefined;
	try {
		await hub.start();
		expect(statSync(socketPath).mode & 0o777).toBe(0o600);
		owner = await peer(socketPath);
		observer = await peer(socketPath);
		for (const client of [owner, observer]) {
			client.send({ type: "private_ui_attach", version: 1, secretInput: true });
			await client.wait("private_ui_status", "attached");
		}
		const result = broker.request({
			prompt: {
				kind: "secret",
				title: "Synthetic credential",
				message: "Exact fixture field only",
				timeoutMs: 2000,
				maxBytes: 128,
			},
			signal: new AbortController().signal,
			local: async () => {
				throw new Error("Remote controller must not open local input");
			},
		});
		const view = (await owner.wait("private_ui_request")) as unknown as PrivateUiRequestFrame;
		await observer.wait("private_ui_request");
		const answer = {
			type: "private_ui_answer",
			requestId: view.requestId,
			presentationId: view.presentationId,
			answer: { kind: "secret", value: canary },
		};
		observer.send(answer);
		await observer.wait("private_ui_status", "not_controller");
		owner.send(answer);
		expect(await result).toEqual({ kind: "secret", value: canary });
		await owner.wait("private_ui_status", "accepted");
		await observer.wait("private_ui_closed");
		owner.send(answer);
		await owner.wait("private_ui_status", "stale");
		owner.socket.write(`{"type":"private_ui_answer","answer":"${canary}\n`);
		await owner.wait("response");
		expect(owner.lines.some((line) => line.includes("invalid JSON"))).toBe(true);
		expect(owner.lines.join("\n")).not.toContain(canary);
		expect(observer.lines.join("\n")).not.toContain(canary);
	} finally {
		broker.reset();
		owner?.socket.destroy();
		observer?.socket.destroy();
		await hub.stop();
		rmSync(root, { recursive: true, force: true });
	}
});
