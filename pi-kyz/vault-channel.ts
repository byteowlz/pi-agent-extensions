/** Private inherited pipes for trusted UI clients. Never forward frames to tools/history. */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface VaultOptions {
	binary?: string;
	env?: NodeJS.ProcessEnv;
}
export interface VaultProtocol<Reply extends { status: string }> {
	valid(value: unknown): value is Reply;
	expected: Record<string, readonly string[]>;
}
/** Details are bounded and value-free: errno codes, exit statuses and bounded diagnostics only. */
const cleanDetail = (text: string) =>
	text
		.replace(/\p{Cc}/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 140);
export const vaultUnavailable = (detail = "spawn or protocol failed") =>
	new Error(`Encrypted credential helper unavailable (${cleanDetail(detail)}).`);
function privateEnvironment(source: NodeJS.ProcessEnv) {
	const env: NodeJS.ProcessEnv = {};
	for (const key of [
		"HOME",
		"USERPROFILE",
		"SystemRoot",
		"WINDIR",
		"XDG_CONFIG_HOME",
		"XDG_DATA_HOME",
		"XDG_STATE_HOME",
		"XDG_RUNTIME_DIR",
		"TMPDIR",
		"TMP",
		"TEMP",
		"LANG",
		"LC_ALL",
	])
		if (source[key] !== undefined) env[key] = source[key];
	return env;
}

/** Profiles are fixed at spawn, not selected by a request or response. */
export class VaultChannel<Reply extends { status: string }> {
	#child: ChildProcessWithoutNullStreams;
	#buffer = "";
	#closed = false;
	#failure: string | undefined;
	#pending: { op: string; resolve(value: Reply): void; reject(error: Error): void; cleanup(): void } | undefined;
	#ready: Promise<Reply>;
	#expiry: ReturnType<typeof setTimeout>;
	#lifetime: AbortSignal;
	#protocol: VaultProtocol<Reply>;
	protected constructor(
		args: string[],
		cwd: string,
		lifetime: AbortSignal,
		options: VaultOptions,
		protocol: VaultProtocol<Reply>
	) {
		this.#lifetime = lifetime;
		this.#protocol = protocol;
		const binary =
			options.binary ?? join(homedir(), ".cargo", "bin", `kyz-private-helper${process.platform === "win32" ? ".exe" : ""}`);
		if (!isAbsolute(binary)) throw vaultUnavailable("binary path is not absolute");
		let path: string;
		let stat: { isFile(): boolean; mode: number };
		try {
			path = realpathSync(binary);
			stat = statSync(path);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			throw vaultUnavailable(`binary check failed (${code ?? cleanDetail(String(error))})`);
		}
		if (!stat.isFile()) throw vaultUnavailable("binary is not a regular file");
		if (process.platform !== "win32" && (stat.mode & 0o022) !== 0) throw vaultUnavailable("binary is group/other writable");
		this.#child = spawn(path, args, {
			cwd,
			env: privateEnvironment(options.env ?? process.env),
			stdio: "pipe",
			windowsHide: true,
		});
		this.#child.on("error", (error) =>
			this.#fail(`spawn error (${(error as NodeJS.ErrnoException)?.code ?? cleanDetail(String(error))})`)
		);
		this.#child.on("exit", (code, signalName) => {
			if (!this.#closed && this.#pending?.op === "ready")
				this.#fail(`helper exited during startup (code ${code ?? "-"} ${signalName ?? ""})`);
		});
		this.#ready = this.wait("ready", lifetime, 5000);
		this.#expiry = setTimeout(() => this.close(), 300_000);
		this.#expiry.unref();
		this.#child.stdout.setEncoding("utf8");
		this.#child.stdout.on("data", (chunk: string) => this.receive(chunk));
		this.#child.stdout.on("error", () => this.#fail("stdout pipe error"));
		this.#child.stdin.on("error", () => this.#fail("stdin pipe error"));
		this.#child.stderr.on("error", this.#abort);
		this.#child.stderr.resume();
		this.#child.on("exit", this.#abort);
		lifetime.addEventListener("abort", this.#abort, { once: true });
		if (lifetime.aborted) this.close();
	}
	protected async started() {
		await this.#ready;
	}
	/** One bounded value-free reason for the most recent close; for human diagnostics only. */
	get failureReason() {
		return this.#failure ?? "closed before answering";
	}
	#fail(detail: string) {
		if (this.#failure === undefined) this.#failure = detail;
		this.close();
	}
	get closed() {
		return this.#closed;
	}
	private wait(op: string, signal: AbortSignal, timeout: number): Promise<Reply> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				if (op === "ready") this.#fail(`no ready reply within ${timeout} ms`);
				else this.close();
			}, timeout);
			timer.unref();
			const abort = () => this.close();
			signal.addEventListener("abort", abort, { once: true });
			this.#pending = {
				op,
				resolve,
				reject,
				cleanup: () => {
					clearTimeout(timer);
					signal.removeEventListener("abort", abort);
				},
			};
		});
	}
	private receive(chunk: string) {
		if (this.#closed) return;
		this.#buffer += chunk;
		if (Buffer.byteLength(this.#buffer) > 100_000) {
			this.#fail("helper produced unbounded output");
			return;
		}
		let end = this.#buffer.indexOf("\n");
		while (end >= 0 && !this.#closed) {
			const line = this.#buffer.slice(0, end);
			this.#buffer = this.#buffer.slice(end + 1);
			try {
				const value: unknown = JSON.parse(line);
				const pending = this.#pending;
				if (!pending || !this.#protocol.valid(value) || !this.#protocol.expected[pending.op]?.includes(value.status)) {
					this.#fail(pending?.op === "ready" ? "unexpected or invalid startup reply" : "unexpected helper reply");
					return;
				}
				this.#pending = undefined;
				pending.cleanup();
				if (value.status === "unlocked") {
					clearTimeout(this.#expiry);
					this.#expiry = setTimeout(() => this.close(), 300_000);
					this.#expiry.unref();
				}
				pending.resolve(value);
			} catch {
				this.#fail("malformed helper output");
				return;
			}
			end = this.#buffer.indexOf("\n");
		}
	}
	call(request: { op: string }, signal: AbortSignal): Promise<Reply> {
		if (this.#closed || this.#pending || signal.aborted) return Promise.reject(vaultUnavailable(this.failureReason));
		const pending = this.wait(request.op, signal, 120_000);
		try {
			this.#child.stdin.write(`${JSON.stringify(request)}\n`, (error) => {
				if (error) this.#fail("write to helper failed");
			});
		} catch {
			this.#fail("write to helper failed");
		}
		return pending;
	}
	close() {
		if (this.#closed) return;
		this.#closed = true;
		this.#buffer = "";
		clearTimeout(this.#expiry);
		this.#lifetime.removeEventListener("abort", this.#abort);
		const pending = this.#pending;
		this.#pending = undefined;
		pending?.cleanup();
		pending?.reject(vaultUnavailable(this.failureReason));
		this.#child.stdin.destroy();
		this.#child.kill();
	}
	#abort = () => this.close();
}
