import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Exercise the real continuation boundary and JSONL, not just event-handler return values.
test("native Pi RPC runs /lazy and persists attributed prompts only before its deadline", async () => {
	const root = await mkdtemp(join(await realpath(tmpdir()), "pi-lazy-native-"));
	const agent = join(root, "agent");
	const sessions = join(root, "sessions");
	const probe = join(root, "probe.ts");
	const done = join(root, "settled");
	const seen: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			seen.push(await request.text());
			const chunk = (delta: object, finish_reason: string | null) =>
				`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
			return new Response(
				`${chunk({ role: "assistant", content: "Synthetic reply." }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
				{ headers: { "content-type": "text/event-stream" } }
			);
		},
	});
	try {
		await mkdir(agent);
		await mkdir(sessions);
		await writeFile(
			join(agent, "models.json"),
			JSON.stringify({
				providers: {
					fixture: {
						baseUrl: `http://127.0.0.1:${server.port}/v1`,
						api: "openai-completions",
						apiKey: "synthetic",
						models: [{ id: "fixture", input: ["text"], contextWindow: 8192, maxTokens: 512 }],
					},
				},
			})
		);
		await writeFile(
			probe,
			`import {writeFileSync} from "node:fs";
import {registerLazy} from ${JSON.stringify(join(import.meta.dir, "lazy.ts"))};
export default function(pi) {
  let now=Date.now(); let runs=0;
  pi.on("agent_before_settle",()=>{ now += ++runs===1 ? 25*60000 : 95*60000; });
  registerLazy(pi,()=>now);
  pi.on("agent_settled",()=>writeFileSync(${JSON.stringify(done)},String(runs)));
}`
		);
		const child = spawn(
			process.env.PI_TEST_PI_BIN ?? "pi",
			[
				"--mode",
				"rpc",
				"--offline",
				"--no-extensions",
				"--no-tools",
				"--no-skills",
				"--no-prompt-templates",
				"--no-themes",
				"--no-context-files",
				"--session-dir",
				sessions,
				"--model",
				"fixture/fixture",
				"-e",
				probe,
			],
			{ cwd: root, env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: agent }, stdio: ["pipe", "pipe", "pipe"] }
		);
		const exit = new Promise((resolve) => child.once("close", resolve));
		let output = "";
		child.on("error", (error) => {
			output += String(error);
		});
		child.stdin.on("error", (error) => {
			output += String(error);
		});
		child.stdout.on("data", (chunk) => {
			output += chunk;
		});
		child.stderr.on("data", (chunk) => {
			output += chunk;
		});
		try {
			child.stdin.write(`${JSON.stringify({ id: "fixture", type: "prompt", message: "/lazy for 2h -- Synthetic prompt." })}\n`);
			const deadline = Date.now() + 10_000;
			while (!(await Bun.file(done).exists()) && child.exitCode === null && Date.now() < deadline)
				await new Promise((resolve) => setTimeout(resolve, 25));
			expect(await Bun.file(done).exists(), output).toBe(true);
			expect(await readFile(done, "utf8")).toBe("2");
			expect(seen).toHaveLength(2);
			expect(seen[0]).toContain("You have 2 hours left.");
			expect(seen[1]).toContain("You have 1 hour 35 minutes left.");
			const file = (await readdir(sessions)).find((name) => name.endsWith(".jsonl"));
			expect(file, output).toBeDefined();
			const entries = (await readFile(join(sessions, file as string), "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const prompts = entries.filter((entry) => entry.type === "custom_message" && entry.customType === "pi-schedule:lazy");
			expect(prompts.map((entry) => entry.content)).toEqual([
				"You have 2 hours left.\n\nSynthetic prompt.",
				"You have 1 hour 35 minutes left.\n\nSynthetic prompt.",
			]);
			expect(entries.some((entry) => entry.type === "message" && entry.message.role === "user")).toBe(false);
		} finally {
			child.stdin.end();
			child.kill("SIGKILL");
			await exit;
		}
	} finally {
		server.stop(true);
		await rm(root, { recursive: true, force: true });
	}
}, 15_000);
