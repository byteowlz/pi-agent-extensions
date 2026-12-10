/** Isolated synthetic fixture only; no personal vault or model call. */
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, fixture, helper] = process.argv.slice(2);
if (!root || !fixture || !helper) throw new Error("Explicit fixture paths required");
const env: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root, KYZ_PRIVATE_TEST_ROOT: root };
for (const name of ["SystemRoot", "WINDIR", "PATH"]) if (process.env[name]) env[name] = process.env[name];
for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"])
	env[name] = root;
const result = spawnSync(fixture, ["--ignored", "--exact", "fixture_setup"], {
	cwd: root,
	env,
	encoding: "utf8",
	timeout: 15000,
});
if (result.status !== 0) throw new Error("Encrypted picker fixture setup failed");
for (const directory of ["agent", "config", "data/kyz", "state", "runtime", "tmp", ".cargo/bin"])
	mkdirSync(join(root, directory), { recursive: true });
copyFileSync(join(root, "vault.json"), join(root, "data/kyz/vault.json"));
// v5 is an encrypted manifest plus its paired encrypted records directory.
cpSync(join(root, "vault.entries"), join(root, "data/kyz/vault.entries"), { recursive: true });
symlinkSync(helper, join(root, ".cargo/bin/kyz-private-helper"));
writeFileSync(
	join(root, "expected.sha256"),
	new Bun.CryptoHasher("sha256").update("synthetic-picker-other-service-7142").digest("hex")
);
writeFileSync(
	join(root, "agent/models.json"),
	JSON.stringify({
		providers: {
			fixture: {
				baseUrl: "http://127.0.0.1:1/v1",
				apiKey: "synthetic-not-a-credential",
				api: "openai-completions",
				models: [
					{
						id: "fixture",
						name: "fixture",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 32000,
						maxTokens: 1000,
					},
				],
			},
		},
	})
);
