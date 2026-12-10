import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VaultField } from "./vault";
import { VaultPicker } from "./vault-picker";
import { VaultPool } from "./vault-pool";

const PASS = "synthetic-node-vault-master-829312";
const TOKEN = "synthetic-node-vault-selected-token-27622";
const OTHER = "synthetic-node-picker-other-value-9214";
const cli = process.env.KYZ_TEST_CLI;
const binary = process.env.KYZ_TEST_HELPER;
const integration = cli && binary ? test : test.skip;
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "pi-kyz-encrypted-"));
	const env: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root };
	for (const [key, directory] of Object.entries({
		XDG_CONFIG_HOME: "config",
		XDG_DATA_HOME: "data",
		XDG_STATE_HOME: "state",
		XDG_RUNTIME_DIR: "runtime",
		TMPDIR: "tmp",
		TMP: "tmp",
		TEMP: "tmp",
	})) {
		env[key] = join(root, directory);
		mkdirSync(env[key], { recursive: true });
	}
	for (const key of ["SystemRoot", "WINDIR"]) if (process.env[key]) env[key] = process.env[key];
	const config = join(root, "config", "config.toml");
	writeFileSync(config, "profile = 'default'\n");
	const created = spawnSync(
		cli as string,
		["--config", config, "--vault", join(root, "data", "kyz", "vault.json"), "vault", "create"],
		{ cwd: root, env, input: `${PASS}\n`, encoding: "utf8", timeout: 10_000 }
	);
	expect(created.status).toBe(0);
	expect(`${created.stdout}${created.stderr}`).not.toContain(PASS);
	return { root, options: { binary, env }, close: () => rmSync(root, { recursive: true, force: true }) };
}
function scan(root: string) {
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const path = join(root, entry.name);
		if (entry.isDirectory()) scan(path);
		else {
			const bytes = readFileSync(path);
			for (const value of [PASS, TOKEN, OTHER]) expect(bytes.includes(Buffer.from(value))).toBe(false);
			expect(entry.name).not.toContain("session-");
		}
	}
}

test("missing/untrusted helper paths fail with a fixed error, never quote the input", async () => {
	await expect(
		VaultField.open("SERVICE_API_KEY", tmpdir(), new AbortController().signal, { binary: join(tmpdir(), `missing-${TOKEN}`) })
	).rejects.toThrow("Encrypted credential helper unavailable");
});

integration(
	"actual Rust helper saves encrypted once and reuses after Node/child restart without credential re-entry",
	async () => {
		const f = fixture();
		const lifetime = new AbortController();
		const request = new AbortController().signal;
		let first: VaultField | undefined;
		let second: VaultField | undefined;
		try {
			first = await VaultField.open("SERVICE_API_KEY", f.root, lifetime.signal, f.options);
			expect(await first.call({ op: "read" }, request)).toEqual({ status: "locked" });
			expect(await first.call({ op: "unlock", passphrase: PASS }, request)).toEqual({ status: "unlocked" });
			const stored = await first.call({ op: "create", value: TOKEN }, request);
			if (stored.status !== "stored") throw new Error("Encrypted fixture save failed");
			expect(await first.call({ op: "create", value: "must-not-overwrite" }, request)).toEqual({ status: "conflict" });
			first.close();
			second = await VaultField.open("SERVICE_API_KEY", f.root, lifetime.signal, f.options);
			expect(await second.call({ op: "status" }, request)).toEqual({ status: "state", locked: true });
			expect(await second.call({ op: "unlock", passphrase: PASS }, request)).toEqual({ status: "unlocked" });
			expect(await second.call({ op: "read" }, request)).toEqual({ status: "value", value: TOKEN, revision: stored.revision });
			expect(JSON.stringify(second)).toBe("{}");
			scan(f.root);
		} finally {
			lifetime.abort();
			first?.close();
			second?.close();
			f.close();
		}
	}
);

integration("picker has a separate v2 profile, value-free metadata and exact selected-value delivery", async () => {
	const f = fixture();
	const lifetime = new AbortController();
	const signal = new AbortController().signal;
	let picker: VaultPicker | undefined;
	try {
		for (const [name, value] of [
			["FIRST_API_KEY", TOKEN],
			["SECOND_API_KEY", OTHER],
		]) {
			const field = await VaultField.open(name, f.root, lifetime.signal, f.options);
			try {
				await field.call({ op: "unlock", passphrase: PASS }, signal);
				expect((await field.call({ op: "create", value }, signal)).status).toBe("stored");
			} finally {
				field.close();
			}
		}
		picker = await VaultPicker.open(f.root, lifetime.signal, f.options);
		expect(await picker.call({ op: "catalog" }, signal)).toEqual({ status: "locked" });
		expect(await picker.call({ op: "unlock", passphrase: PASS }, signal)).toEqual({ status: "unlocked" });
		const catalog = await picker.call({ op: "catalog" }, signal);
		if (catalog.status !== "catalog") throw Error("Catalog missing");
		expect(catalog.items.map((item) => item.key).sort()).toEqual(["FIRST_API_KEY", "SECOND_API_KEY"]);
		for (const value of [PASS, TOKEN, OTHER]) expect(JSON.stringify(catalog)).not.toContain(value);
		const selected = catalog.items.find((item) => item.key === "SECOND_API_KEY");
		if (!selected) throw Error("Selected field missing");
		expect(await picker.call({ op: "select", selection: selected }, signal)).toEqual({
			status: "value",
			value: OTHER,
			revision: selected.revision,
		});
		expect(JSON.stringify(picker)).toBe("{}");
		lifetime.abort();
		expect(picker.closed).toBe(true);
		await expect(picker.call({ op: "select", selection: selected }, signal)).rejects.toThrow(
			"Encrypted credential helper unavailable"
		);
		scan(f.root);
	} finally {
		lifetime.abort();
		picker?.close();
		f.close();
	}
});

integration("picker custody is reused only by the same live owner and forget closes it", async () => {
	const f = fixture();
	const lifetime = new AbortController();
	const firstOwner = new AbortController();
	const secondOwner = new AbortController();
	const pool = new VaultPool(f.options);
	const request = new AbortController().signal;
	try {
		const scope = { cwd: f.root, lifetime: lifetime.signal, request, owner: { key: {}, signal: firstOwner.signal } };
		const first = await pool.picker(scope);
		await first.call({ op: "unlock", passphrase: PASS }, request);
		expect(await pool.picker(scope)).toBe(first);
		const other = await pool.picker({ ...scope, owner: { key: {}, signal: secondOwner.signal } });
		expect(first.closed).toBe(true);
		expect(await other.call({ op: "status" }, request)).toEqual({ status: "state", locked: true });
		pool.close("ANY_KEY");
		expect(other.closed).toBe(true);
		scan(f.root);
	} finally {
		pool.close();
		lifetime.abort();
		firstOwner.abort();
		secondOwner.abort();
		f.close();
	}
});

integration("request/session cancellation kills private custody and cannot produce a late private reply", async () => {
	const f = fixture();
	const lifetime = new AbortController();
	let client: VaultField | undefined;
	try {
		client = await VaultField.open("SERVICE_API_KEY", f.root, lifetime.signal, f.options);
		const request = new AbortController();
		const pending = client.call({ op: "unlock", passphrase: PASS }, request.signal);
		request.abort();
		await expect(pending).rejects.toThrow("Encrypted credential helper unavailable");
		expect(client.closed).toBe(true);
		await expect(client.call({ op: "read" }, lifetime.signal)).rejects.toThrow("Encrypted credential helper unavailable");
		scan(f.root);
	} finally {
		lifetime.abort();
		client?.close();
		f.close();
	}
});
