/** Synthetic native Pi/RPC fixture only. Never point this at a personal vault or real provider. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import type { PrivateUiRequestFrame } from "../runtime-interactions/private-ui.js";

const PASS = "native-rpc-vault-synthetic-master-94218";
const TOKEN = "native-rpc-vault-synthetic-token-614920";
const [mode, root, cli, helper] = process.argv.slice(2);
if (!root || !["init", "drive"].includes(mode)) throw new Error("Synthetic fixture arguments required");
function check(value: unknown, message: string): asserts value {
	if (!value) throw new Error(message);
}
if (mode === "init") {
	check(cli && helper, "Synthetic binaries required");
	const env: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root };
	for (const [key, directory] of Object.entries({
		XDG_CONFIG_HOME: "config",
		XDG_DATA_HOME: "data",
		XDG_STATE_HOME: "state",
		XDG_RUNTIME_DIR: "runtime",
		TMPDIR: "tmp",
	})) {
		env[key] = join(root, directory);
		mkdirSync(env[key], { recursive: true });
	}
	const config = join(root, "config", "config.toml");
	writeFileSync(config, "profile = 'default'\n");
	const result = spawnSync(cli, ["--config", config, "--vault", join(root, "data", "kyz", "vault.json"), "vault", "create"], {
		cwd: root,
		env,
		input: `${PASS}\n`,
		encoding: "utf8",
		timeout: 15_000,
	});
	check(result.status === 0, "Synthetic encrypted vault setup failed");
	mkdirSync(join(root, ".cargo", "bin"), { recursive: true });
	symlinkSync(helper, join(root, ".cargo", "bin", "kyz-private-helper"));
	writeFileSync(join(root, "expected-token.sha256"), createHash("sha256").update(TOKEN).digest("hex"));
	console.log("PASS: synthetic encrypted vault fixture initialized");
} else {
	process.once("exit", (code) => {
		try {
			writeFileSync(join(root, "driver.exit"), String(code));
		} catch {
			/* The isolated fixture may already be gone. */
		}
	});
	type Plan = { mode: "save" | "reuse"; allow: boolean; master: boolean; masterEntries: number; credentialEntries: number };
	class Peer {
		frames: Record<string, unknown>[] = [];
		plan: Plan | undefined;
		buffer = "";
		constructor(readonly socket: net.Socket) {
			socket.setEncoding("utf8");
			socket.on("data", (chunk: string) => {
				this.buffer += chunk;
				let end = this.buffer.indexOf("\n");
				while (end >= 0) {
					const line = this.buffer.slice(0, end);
					this.buffer = this.buffer.slice(end + 1);
					for (const value of [PASS, TOKEN]) check(!line.includes(value), "Private value escaped into a server UI/receipt frame");
					const frame = JSON.parse(line) as Record<string, unknown>;
					this.frames.push(frame);
					if (frame.type === "private_ui_request" && this.plan) this.answer(frame as unknown as PrivateUiRequestFrame);
					end = this.buffer.indexOf("\n");
				}
			});
		}
		send(frame: unknown) {
			this.socket.write(`${JSON.stringify(frame)}\n`);
		}
		async wait(predicate: (f: Record<string, unknown>) => boolean, from = 0) {
			const deadline = Date.now() + 15_000;
			while (Date.now() < deadline) {
				const frame = this.frames.slice(from).find(predicate);
				if (frame) return frame;
				await Bun.sleep(5);
			}
			throw new Error("Synthetic private RPC frame timed out");
		}
		async lease(action: "request" | "release") {
			const id = `lease-${this.frames.length}`;
			this.send({ type: "lease", id, action });
			const response = await this.wait((f) => f.type === "response" && f.id === id);
			check(response.success, "Synthetic input lease refused");
		}
		async control(action: string, params: Record<string, unknown>) {
			const from = this.frames.length;
			this.send({ type: "private_ui_control", version: 1, namespace: "kyz", action, params });
			const started = await this.wait((f) => f.type === "private_ui_control_started", from);
			const result = await this.wait(
				(f) => f.type === "private_ui_control_result" && f.operationId === started.operationId,
				from
			);
			return result.result as { status: string; name?: string; grants?: unknown[] };
		}
		answer(frame: PrivateUiRequestFrame) {
			const plan = this.plan;
			if (!plan) return;
			let answer: unknown;
			if (frame.prompt.kind === "choice")
				answer = {
					kind: "choice",
					id: frame.prompt.options.some((option) => option.id === "allow") ? (plan.allow ? "allow" : "deny") : plan.mode,
				};
			else if (frame.prompt.title === "Unlock your kyz vault") {
				plan.masterEntries++;
				answer = plan.master ? { kind: "secret", value: PASS } : { kind: "cancel" };
			} else {
				check(frame.prompt.title.startsWith("Save "), "Unexpected synthetic secret field");
				plan.credentialEntries++;
				answer = { kind: "secret", value: TOKEN };
			}
			this.send({ type: "private_ui_answer", requestId: frame.requestId, presentationId: frame.presentationId, answer });
		}
		async request(name: string, mode: "save" | "reuse", allow: boolean, master: boolean) {
			const plan: Plan = { mode, allow, master, masterEntries: 0, credentialEntries: 0 };
			this.plan = plan;
			try {
				return {
					result: await this.control("request", { name, reason: "Synthetic encrypted shared RPC flow", ttl_seconds: 60 }),
					plan,
				};
			} finally {
				this.plan = undefined;
			}
		}
	}
	async function connect() {
		const socket = net.connect(join(root, "session.sock"));
		const peer = new Peer(socket);
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", reject);
		});
		await peer.wait((f) => f.type === "hello");
		peer.send({ type: "private_ui_attach", version: 1, secretInput: true });
		await peer.wait((f) => f.type === "private_ui_status" && f.status === "attached");
		return peer;
	}
	const owner = await connect();
	const observer = await connect();
	try {
		await owner.lease("request");
		observer.send({ type: "private_ui_control", version: 1, namespace: "kyz", action: "status", params: {} });
		await observer.wait((f) => f.type === "private_ui_status" && f.status === "not_controller");
		const saved = await owner.request("FIXTURE_API_KEY", "save", false, true);
		check(
			saved.result.status === "stored" && saved.plan.masterEntries === 1 && saved.plan.credentialEntries === 1,
			"Save-only flow did not remain distinct from release"
		);
		check((await owner.control("status", {})).grants?.length === 0, "Storage/unlock unexpectedly granted shell access");
		const denied = await owner.request("FIXTURE_API_KEY", "reuse", false, true);
		check(
			denied.result.status === "declined" && denied.plan.masterEntries === 0 && denied.plan.credentialEntries === 0,
			"Reuse/decline unexpectedly re-entered or released a credential"
		);
		const granted = await owner.request("FIXTURE_API_KEY", "reuse", true, true);
		check(
			granted.result.status === "granted" && granted.plan.credentialEntries === 0 && granted.plan.masterEntries === 0,
			"Saved reuse failed without credential re-entry"
		);
		check((await owner.control("status", {})).grants?.length === 1, "Shared status failed");
		check((await owner.control("forget", { name: "all" })).status === "forgotten", "Shared revoke failed");
		check((await owner.control("status", {})).grants?.length === 0, "Revoke did not stop future injection");
		const storedOnly = await owner.request("STORED_ONLY_API_KEY", "save", false, true);
		check(storedOnly.result.status === "stored", "Synthetic second slot failed");
		await owner.lease("release");
		await observer.lease("request");
		const other = await observer.request("STORED_ONLY_API_KEY", "reuse", true, false);
		check(
			other.result.status === "declined" && other.plan.masterEntries === 1,
			"Another controller reused an earlier controller's vault custody"
		);
		check((await observer.control("status", {})).grants?.length === 0, "Other-controller reuse installed a grant without unlock");
		await observer.lease("release");
		await owner.lease("request");
		const fresh = await owner.request("FIXTURE_API_KEY", "reuse", true, true);
		check(
			fresh.result.status === "granted" && fresh.plan.masterEntries === 1 && fresh.plan.credentialEntries === 0,
			"Reacquisition restored stale custody or required credential re-entry"
		);
		writeFileSync(join(root, "server-metadata.json"), JSON.stringify([...owner.frames, ...observer.frames]));
		writeFileSync(join(root, "expected-token.sha256"), createHash("sha256").update(TOKEN).digest("hex"));
		console.log(
			"PASS: native Pi shared RPC encrypted save/deny/reuse/status/revoke and cross-controller custody fencing; no credential re-entry or model request"
		);
	} finally {
		owner.socket.destroy();
		observer.socket.destroy();
	}
}
