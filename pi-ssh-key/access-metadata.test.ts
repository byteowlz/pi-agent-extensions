import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyMaterial, keyStamp, publicIdentity, sshMachineInventory } from "./access-metadata.js";

test("immutable key input is bounded, source-pinned and its owned buffer is wiped", () => {
	const root = mkdtempSync(join(tmpdir(), "access-key-fixture-"));
	try {
		const path = join(root, "fixture");
		const original = "synthetic-private-key-material";
		writeFileSync(path, original, { mode: 0o600 });
		const reference = { id: "fixture", path, fingerprint: "SHA256:fixture", stamp: keyStamp(path) };
		const pinned = keyMaterial(reference);
		writeFileSync(path, "changed-synthetic-material");
		expect(pinned.bytes.toString()).toBe(original);
		expect(() => keyMaterial(reference)).toThrow();
		pinned.close();
		expect(pinned.bytes.every((value) => value === 0)).toBe(true);
		writeFileSync(path, Buffer.alloc(65537));
		expect(() => keyStamp(path)).toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
test("restored symlink cannot make an opened foreign descriptor match the approved target", () => {
	const root = mkdtempSync(join(tmpdir(), "access-descriptor-fixture-"));
	let fd: number | undefined;
	try {
		const approved = join(root, "approved");
		const foreign = join(root, "foreign");
		const alias = join(root, "alias");
		writeFileSync(approved, "synthetic-approved");
		writeFileSync(foreign, "synthetic-foreign");
		symlinkSync(approved, alias);
		const before = keyStamp(alias);
		unlinkSync(alias);
		symlinkSync(foreign, alias);
		fd = openSync(alias, "r");
		unlinkSync(alias);
		symlinkSync(approved, alias);
		expect(keyStamp(alias)).toBe(before);
		expect(keyStamp(alias, fd)).not.toBe(before);
		const capture = keyMaterial({ id: "fixture", path: alias, stamp: before, fingerprint: "SHA256:fixture" });
		expect(capture.bytes.toString()).toBe("synthetic-approved");
		capture.close();
	} finally {
		if (fd !== undefined) closeSync(fd);
		rmSync(root, { recursive: true, force: true });
	}
});
test("exact public identity removal matches cryptographic blob, not a filename or comment", () => {
	const blob = Buffer.from("synthetic-public-blob");
	const encoded = blob.toString("base64");
	const fingerprint = `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
	expect(publicIdentity(`ssh-ed25519 ${encoded} misleading-comment\n`, fingerprint)).toBe(`ssh-ed25519 ${encoded}\n`);
	expect(publicIdentity(`ssh-ed25519 ${Buffer.from("other").toString("base64")} ${fingerprint}\n`, fingerprint)).toBeUndefined();
	expect(publicIdentity(`ssh-ed25519 ${encoded}\nssh-ed25519 ${encoded}\n`, fingerprint)).toBeUndefined();
});
test("machine inventory is literal metadata and never executes Match or Include directives", () => {
	const root = mkdtempSync(join(tmpdir(), "access-machine-fixture-"));
	try {
		const path = join(root, "config");
		const marker = join(root, "must-not-exist");
		writeFileSync(
			path,
			`Host alpha beta\n HostName fixture.invalid\n User fixture\n Port 2222\n IdentityFile ~/.ssh/fixture\nMatch exec touch ${marker}\nInclude private/*.conf\nHost *.wildcard\nHost gamma\n HostName other.invalid\n`
		);
		const result = sshMachineInventory(path);
		expect(result.complete).toBe(false);
		expect(result.machines.map((machine) => machine.name)).toEqual(["alpha", "beta", "gamma"]);
		expect(result.machines[0]).toMatchObject({
			hostname: "fixture.invalid",
			user: "fixture",
			port: 2222,
			identity_files: ["~/.ssh/fixture"],
		});
		expect(existsSync(marker)).toBe(false);
		expect(readFileSync(path, "utf8")).toContain("Match exec");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
