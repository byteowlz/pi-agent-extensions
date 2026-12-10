import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(root, "protocol/protected-prompts");
const source = JSON.parse(readFileSync(join(packageRoot, "SOURCE.json"), "utf8"));
const bundle = join(packageRoot, "v1");
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
test("protected semantic bundle is complete, byte pinned and generated from immutable Core", () => {
	expect(source.source).toMatch(/^[a-f0-9]{40}$/);
	const bytes = readFileSync(join(bundle, "manifest.json"));
	expect(hash(bytes)).toBe(source.manifest_sha256);
	const manifest = JSON.parse(bytes.toString("utf8"));
	expect(manifest.contract).toBe("oqto/protected-prompts");
	expect(manifest.version).toBe(1);
	expect(readdirSync(bundle).sort()).toEqual([...Object.keys(manifest.files), "manifest.json"].sort());
	for (const [path, expected] of Object.entries(manifest.files)) {
		expect(path).toMatch(/^[A-Za-z0-9_.-]+$/);
		expect(hash(readFileSync(join(bundle, path)))).toBe(expected);
	}
	const core = resolve(root, "../../oqto");
	if (existsSync(join(core, ".git"))) {
		for (const path of readdirSync(bundle)) {
			const canonical = spawnSync("git", ["-C", core, "show", `${source.source}:${source.path}/${path}`], { encoding: "buffer" });
			expect(canonical.status).toBe(0);
			expect(hash(readFileSync(join(bundle, path)))).toBe(hash(canonical.stdout));
		}
	}
});
test("neutral protected port cannot import a Pi, loader, socket or Node filesystem dependency", () => {
	const text = readFileSync(join(root, "protected-prompts.ts"), "utf8");
	const imports = text.split("\n").filter((line) => /^import |^export .* from /.test(line));
	for (const line of imports) expect(line).toContain("./protocol/protected-prompts/v1/");
	expect(text).not.toMatch(/from ["'](?:node:|@earendil|\.\/private-ui)/);
});
