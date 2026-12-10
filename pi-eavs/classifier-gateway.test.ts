import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const binary = process.env.EAVS_TEST_BINARY;
const host = "127.0.0.1";
const listenerKey = "fixture-listener-only";
const masterKey = "fixture-master-only";
const catalogPath = "/v1/eavs/catalog";

async function listen(server: Server) {
	server.listen(0, host);
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return address.port;
}

async function close(server: Server) {
	server.closeAllConnections();
	await new Promise<void>((done) => server.close(() => done()));
}

async function until(check: () => Promise<boolean>) {
	const deadline = performance.now() + 14_000;
	do {
		if (await check()) return;
		await delay(125);
	} while (performance.now() < deadline);
	throw new Error("Disposable gateway did not become ready.");
}

function stats(samples: number[]) {
	const ordered = [...samples].sort((a, b) => a - b);
	const quantile = (p: number) => Number(ordered[Math.ceil(ordered.length * p) - 1]?.toFixed(2));
	return { count: ordered.length, p50_ms: quantile(0.5), p95_ms: quantile(0.95) };
}

test(
	"actual Pi codemode discovers and calls only scoped classifiers on a disposable EAVS ingress",
	{
		skip: !binary && "set EAVS_TEST_BINARY to a built local eavs binary",
		timeout: 55_000,
	},
	async (t) => {
		assert.ok(binary);
		const dir = await mkdtemp(join(tmpdir(), "pi-eavs-systemone-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		let liteId = "fixture/d3-lite";
		let redirect = false;
		let tripwire = 0;
		const requests: { path?: string; bearer?: string; apiKey?: string | string[]; body: Record<string, unknown> }[] = [];
		const fake = createServer(async (req, res) => {
			res.setHeader("content-type", "application/json");
			if (req.url === "/redirect-tripwire") {
				tripwire++;
				res.end("{}");
			} else if (req.method === "GET") {
				const model = req.url === "/d3/v1/models" ? "fixture/d3" : req.url === "/lite/v1/models" ? liteId : undefined;
				res.statusCode = model ? 200 : 404;
				res.end(JSON.stringify({ data: model ? [{ id: model }] : [] }));
			} else {
				const chunks = [];
				for await (const chunk of req) chunks.push(chunk);
				const body = JSON.parse(Buffer.concat(chunks).toString());
				requests.push({ path: req.url, bearer: req.headers.authorization, apiKey: req.headers["api-key"], body });
				if (redirect) {
					res.writeHead(307, { location: "/redirect-tripwire" });
					res.end("{}");
				} else {
					res.end(
						JSON.stringify({
							model: body.model,
							answers: { q: { type: "noul", noul: 0.875 } },
							usage: { input_tokens: 9, output_tokens: 0 },
						})
					);
				}
			}
		});
		const upstream = `http://${host}:${await listen(fake)}`;
		t.after(() => close(fake));
		const [adminPort, port] = await Promise.all(
			[createServer(), createServer()].map(async (s) => {
				const port = await listen(s);
				await close(s);
				return port;
			})
		);
		assert.notEqual(adminPort, port);
		const admin = `http://${host}:${adminPort}`;
		const origin = `http://${host}:${port}`;
		const data = join(dir, "data");
		await mkdir(join(data, "eavs"), { recursive: true });
		await writeFile(join(data, "eavs", "models_catalog.v2.json"), "{}"); // no network metadata load
		const config = join(dir, "fixture.toml");
		await writeFile(
			config,
			`
[server]
host = "${host}"
port = ${adminPort}
auth_token = "${listenerKey}"
[inference]
listen = "${host}:${port}"
[keys]
enabled = true
require_key = true
master_key = "${masterKey}"
[providers.d3]
type = "typesafe"
base_url = "${upstream}/d3/v1"
api_key = "synthetic-local"
[providers.d3.probe]
enabled = true
interval = "1s"
[providers.lite]
type = "typesafe"
base_url = "${upstream}/lite/v1"
api_key = "synthetic-local"
[providers.lite.probe]
enabled = true
interval = "1s"
[providers.jev]
type = "typesafe"
base_url = "${upstream}/jev/v1"
api_key = "synthetic-jev"
[[providers.jev.models]]
id = "jev-synthetic-release"
[providers.foundry]
type = "azure"
base_url = "${upstream}"
api_key = "synthetic-foundry"
api_version = "not-for-systemone"
system_one_deployment = "synthetic-deployment"
`
		);
		const gateway = spawn(resolve(binary), ["serve", "--config", config], {
			cwd: dir,
			env: {
				PATH: process.env.PATH,
				HOME: dir,
				XDG_CONFIG_HOME: join(dir, "config"),
				XDG_DATA_HOME: data,
				XDG_STATE_HOME: join(dir, "state"),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		const exited = once(gateway, "close");
		t.after(async () => {
			if (gateway.exitCode === null) gateway.kill("SIGTERM");
			await exited;
		});
		gateway.stdout.resume();
		gateway.stderr.resume();
		await until(async () => {
			try {
				return (await fetch(origin + catalogPath, { signal: AbortSignal.timeout(750) })).status === 401;
			} catch {
				return false;
			}
		});
		const adminHeaders = {
			authorization: `Bearer ${masterKey}`,
			"x-eavs-token": listenerKey,
			"content-type": "application/json",
		};
		async function createKey(permissions: object) {
			const response = await fetch(`${admin}/admin/keys`, {
				method: "POST",
				headers: adminHeaders,
				body: JSON.stringify({ permissions }),
			});
			assert.equal(response.ok, true, `create test key: HTTP ${response.status}`);
			return (await response.json()) as { key: string; key_hash: string };
		}
		const { key, key_hash } = await createKey({});
		const narrow = await createKey({ allowed_providers: ["lite"], allowed_models: ["fixture/*"] });
		const headers = { authorization: `Bearer ${key}` };
		const discover = async (credential: string) => {
			const result = await fetch(origin + catalogPath, { headers: { authorization: `Bearer ${credential}` } });
			assert.equal(result.status, 200);
			assert.equal(result.headers.get("cache-control"), "private, no-store");
			const raw = await result.text();
			assert.ok(!raw.includes(upstream));
			assert.ok(!raw.includes("synthetic-foundry"));
			return (JSON.parse(raw).classifiers ?? []) as { id: string; provider: string }[];
		};
		assert.equal((await fetch(admin + catalogPath, { headers })).status, 401);
		assert.equal((await fetch(`${origin}/admin/keys`, { headers })).status, 404);
		await until(async () => (await discover(key)).length === 4);
		assert.deepEqual(
			(await discover(narrow.key)).map((row) => row.id),
			[liteId]
		);
		const requestBody = JSON.stringify({ model: "synthetic-deployment", state: "synthetic", questions: {} });
		assert.equal(
			(
				await fetch(`${origin}/foundry/v1/systemone`, {
					method: "POST",
					headers: { authorization: `Bearer ${narrow.key}`, "content-type": "application/json" },
					body: requestBody,
				})
			).status,
			403
		);
		assert.equal(requests.length, 0);

		const agentDir = join(dir, "pi");
		await mkdir(agentDir);
		const oldDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		t.after(() => {
			if (oldDir === undefined) Reflect.deleteProperty(process.env, "PI_CODING_AGENT_DIR");
			else process.env.PI_CODING_AGENT_DIR = oldDir;
		});
		await writeFile(join(agentDir, "pi-eavs.json"), JSON.stringify({ allowHttpOrigins: [origin] }));
		await writeFile(
			join(agentDir, "auth.json"),
			JSON.stringify({ eavs: { type: "api_key", key, env: { EAVS_SERVER: origin } } }),
			{ mode: 0o600 }
		);
		const sdk = resolve(process.env.EAVS_TEST_INSTALLED_SDK ?? "node_modules/@earendil-works/pi-coding-agent/dist/index.js");
		const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = (await import(
			pathToFileURL(sdk).href
		)) as typeof import("@earendil-works/pi-coding-agent");
		const { executeCodemode } = await import(pathToFileURL(join(dirname(sdk), "extensions/codemode/execute.js")).href);
		const loader = new DefaultResourceLoader({
			cwd: dir,
			agentDir,
			noSkills: true,
			noThemes: true,
			noPromptTemplates: true,
			additionalExtensionPaths: [resolve("pi-eavs/index.ts")],
		});
		await loader.reload();
		const sessionManager = SessionManager.inMemory();
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir,
			resourceLoader: loader,
			sessionManager,
			settingsManager: SettingsManager.inMemory(),
			tools: [],
		});
		t.after(() => session.dispose());
		await session.bindExtensions({});
		const modelRuntime = session.modelRuntime;
		assert.equal(modelRuntime.getModels("eavs").length, 0);
		const codemode = async (source: string) => {
			const result = await executeCodemode(
				"systemone-proof",
				{ code: source },
				undefined,
				undefined,
				{ tools: [], modelRegistry: modelRuntime, sessionManager },
				{ models: true }
			);
			const output = JSON.stringify(result.content);
			assert.ok(!output.includes(key));
			assert.ok(!output.includes("synthetic-foundry"));
			assert.ok(!result.isError, output);
			return output;
		};
		const discoverCode =
			'const rows = await models.getAvailableOfType("classifier", "eavs"); text(rows.map(row => row.id).sort().join("|"));';
		const found = await codemode(discoverCode);
		assert.match(found, /d3\/fixture\/d3\|foundry\/synthetic-deployment\|jev\/jev-synthetic-release\|lite\/fixture\/d3-lite/);
		const context = {
			state: { signal: "ready" },
			questions: { q: { type: "bool", instructions: "Is the signal ready?", criteria: { true: "Ready", false: "Not ready" } } },
		} as const;
		const classification = (id: string) => `
const row = await models.getModelOfType("classifier", "eavs", ${JSON.stringify(id)});
const result = await models.classify(row, ${JSON.stringify(context)});
text(result.stopReason + ":" + String(result.answers?.q?.probability));
`;
		for (const model of ["d3/fixture/d3", "lite/fixture/d3-lite", "jev/jev-synthetic-release", "foundry/synthetic-deployment"])
			assert.match(await codemode(classification(model)), /stop:0.875/);
		assert.deepEqual(
			requests.map(({ path, body }) => [path, body.model]),
			[
				["/d3/v1/systemone", "fixture/d3"],
				["/lite/v1/systemone", "fixture/d3-lite"],
				["/jev/v1/systemone", "jev-synthetic-release"],
				["/providers/microsoft/v1/systemone", "synthetic-deployment"],
			]
		);
		assert.equal(requests[3]?.apiKey, "synthetic-foundry");
		assert.equal(requests[3]?.bearer, undefined);
		assert.equal(requests[2]?.bearer, "Bearer synthetic-jev");
		assert.equal((requests[0]?.body.questions as { q: { type: string } }).q.type, "noul");

		redirect = true;
		assert.match(await codemode(classification("foundry/synthetic-deployment")), /error:undefined/);
		assert.equal(tripwire, 0);
		assert.equal(requests.length, 5);
		redirect = false;
		const catalogMs = [];
		const registryMs = [];
		for (let i = 0; i < 24; i++) {
			let start = performance.now();
			await discover(key);
			catalogMs.push(performance.now() - start);
			const local = modelRuntime.getModelOfType("classifier", "eavs", "lite/fixture/d3-lite");
			assert.ok(local);
			start = performance.now();
			const result = await modelRuntime.classify(local, context);
			registryMs.push(performance.now() - start);
			assert.equal(result.stopReason, "stop");
		}
		const codemodeMs = [];
		for (let i = 0; i < 24; i++) {
			const start = performance.now();
			assert.match(await codemode(classification("lite/fixture/d3-lite")), /stop:0.875/);
			codemodeMs.push(performance.now() - start);
		}
		t.diagnostic(JSON.stringify({ catalog: stats(catalogMs), registry: stats(registryMs), codemode: stats(codemodeMs) }));

		liteId = "fixture/future-d4";
		await until(async () => (await discover(key)).some((row) => row.id === liteId));
		const refresh = () => modelRuntime.refresh({ providers: ["eavs"], force: true, allowNetwork: true });
		assert.equal((await refresh()).errors.size, 0);
		const refreshed = await codemode(discoverCode);
		assert.match(refreshed, /lite\/fixture\/future-d4/);
		assert.doesNotMatch(refreshed, /d3-lite/);
		const saved = modelRuntime.getModelOfType("classifier", "eavs", "lite/fixture/future-d4");
		assert.ok(saved);
		const revoked = await fetch(`${admin}/admin/keys/${key_hash}`, { method: "DELETE", headers: adminHeaders });
		assert.ok(revoked.ok, `revoke: HTTP ${revoked.status}`);
		const calls = requests.length;
		assert.match(await codemode(classification("lite/fixture/future-d4")), /error:undefined/);
		assert.equal(requests.length, calls);
		assert.equal((await refresh()).errors.size, 1);
		assert.doesNotMatch(await codemode(discoverCode), /fixture|synthetic-release|synthetic-deployment/);
	}
);
