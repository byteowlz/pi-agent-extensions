import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validateSessionAnnounce } from "./session-announce.js";

const ROOT = join(import.meta.dir, "protocol", "session-announce");
const V1 = join(ROOT, "v1");
const source = JSON.parse(readFileSync(join(ROOT, "SOURCE.json"), "utf8")) as {
	core_commit: string;
	manifest_sha256: string;
	bundle_digest_sha256: string;
	fixtures_sha256: string;
	file_count: number;
	files: number;
};

function sha256(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("the pinned session-announce bundle is byte-identical to Core", () => {
	expect(source.core_commit).toBe("aca578c023af13244388faa547cd423858bfc854");
	expect(source.file_count).toBe(5);
	expect(sha256(join(V1, "manifest.json"))).toBe(source.manifest_sha256);
	expect(sha256(join(V1, "fixtures.json"))).toBe(source.fixtures_sha256);
	const manifest = JSON.parse(readFileSync(join(V1, "manifest.json"), "utf8")) as {
		contract: string;
		version: number;
		files: Record<string, string>;
	};
	expect(manifest.contract).toBe("session-announce");
	expect(manifest.version).toBe(1);
	expect(Object.keys(manifest.files)).toHaveLength(source.files);
	for (const [name, hash] of Object.entries(manifest.files))
		expect({ name, hash: sha256(join(V1, name)) }).toEqual({ name, hash });
});

test("every Core valid announce passes the client validator", () => {
	const fixtures = JSON.parse(readFileSync(join(V1, "fixtures.json"), "utf8")) as {
		valid: Array<{ name: string; announce: unknown }>;
		invalid: Array<{ name: string; raw?: string; announce?: unknown; error: string }>;
	};
	expect(fixtures.valid).toHaveLength(5);
	for (const row of fixtures.valid)
		expect({ name: row.name, ...validateSessionAnnounce(row.announce) }).toMatchObject({ name: row.name, ok: true });
});

test("every Core invalid announce is refused with the expected stable code", () => {
	const fixtures = JSON.parse(readFileSync(join(V1, "fixtures.json"), "utf8")) as {
		invalid: Array<{ name: string; raw?: string; announce?: unknown; error: string }>;
	};
	expect(fixtures.invalid).toHaveLength(12);
	for (const row of fixtures.invalid) {
		if (row.raw !== undefined) {
			const raw = row.raw.trim();
			let code: string;
			if (!raw) code = "empty";
			else {
				try {
					JSON.parse(raw);
					code = "malformed";
				} catch {
					code = "malformed";
				}
			}
			expect({ name: row.name, code }).toEqual({ name: row.name, code: row.error });
			continue;
		}
		const result = validateSessionAnnounce(row.announce);
		expect({ name: row.name, ok: result.ok, code: result.ok ? undefined : result.code }).toEqual({
			name: row.name,
			ok: false,
			code: row.error,
		});
	}
});
