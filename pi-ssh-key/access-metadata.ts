import { createHash } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { AccessSnapshot } from "../runtime-interactions/access-management.js";
import type { KeyReference } from "./access-management.js";

type Key = Extract<AccessSnapshot, { kind: "keys" }>["keys"][number];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
/** Match the actual agent's public identity by fingerprint, never a mutable key filename/comment. */
export function publicIdentity(listing: string, fingerprint: string): string | undefined {
	if (Buffer.byteLength(listing) > 1048576) return;
	const matches: string[] = [];
	for (const line of listing.split("\n")) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 2 || fields[1].length > 16384 || !/^[A-Za-z0-9+/]+=*$/.test(fields[1])) continue;
		const actual = `SHA256:${createHash("sha256").update(Buffer.from(fields[1], "base64")).digest("base64").replace(/=+$/, "")}`;
		if (actual === fingerprint) matches.push(`${fields[0]} ${fields[1]}\n`);
	}
	return matches.length === 1 ? matches[0] : undefined;
}
const display = (value: string, max: number) => value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);
export function keyStamp(path: string, descriptor?: number): string {
	const stat = descriptor === undefined ? statSync(path, { bigint: true }) : fstatSync(descriptor, { bigint: true });
	if (!stat.isFile() || stat.size > 65536n) throw Error("Unsupported key source");
	return `${realpathSync(path)}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}
/** Bounded immutable input for ssh-add, never another private-key file. Caller wipes its owned buffer. */
export function keyMaterial(reference: KeyReference): { bytes: Buffer; close(): void } {
	const before = keyStamp(reference.path);
	if (before !== reference.stamp) throw Error("Key source changed");
	const fd = openSync(reference.path, constants.O_RDONLY | constants.O_NONBLOCK);
	const storage = Buffer.alloc(65537);
	try {
		// An alias can change and be restored without changing the target inode.
		// Fence the descriptor actually opened, not only a second path lookup.
		if (keyStamp(reference.path, fd) !== before) throw Error("Key source changed");
		let count = 0;
		while (count < storage.length) {
			const n = readSync(fd, storage, count, storage.length - count, null);
			if (!n) break;
			count += n;
		}
		if (count > 65536 || count === 0 || keyStamp(reference.path, fd) !== before || keyStamp(reference.path) !== before)
			throw Error("Key source changed");
		return { bytes: storage.subarray(0, count), close: () => storage.fill(0) };
	} catch (error) {
		storage.fill(0);
		throw error;
	} finally {
		closeSync(fd);
	}
}
export async function keyInventory(
	paths: readonly string[],
	inspect: (path: string) => Promise<{ fingerprint: string | undefined; locked: boolean; comment: string | undefined }>,
	loaded: ReadonlySet<string>,
	managed: ReadonlyMap<string, { expiresAt?: number }>
) {
	if (paths.length > 128) throw Error("Key inventory is incomplete");
	const keys: Key[] = [];
	const references: KeyReference[] = [];
	for (const path of [...paths].sort()) {
		const stamp = keyStamp(path);
		const facts = await inspect(path);
		if (
			!facts.fingerprint ||
			keyStamp(path) !== stamp ||
			!display(path, 4096) ||
			!display(basename(path), 120) ||
			!display(facts.comment ?? "", 256)
		)
			throw Error("Key metadata unavailable");
		const id = `key:${hash(`${path}\0${stamp}\0${facts.fingerprint}`)}`;
		const present = loaded.has(facts.fingerprint);
		const own = present ? managed.get(path) : undefined;
		keys.push({
			id,
			name: basename(path),
			path,
			fingerprint: facts.fingerprint,
			comment: facts.comment ?? "",
			locked: facts.locked,
			loaded: present,
			managed: !!own,
			expires_at_ms: own?.expiresAt ?? null,
		});
		references.push({ id, path, fingerprint: facts.fingerprint, stamp });
	}
	return { keys, references };
}

/** Literal, bounded SSH alias metadata only. Never ssh -G, Match exec, Include execution or a connection. */
export function sshMachineInventory(
	config = join(homedir(), ".ssh/config")
): Omit<Extract<AccessSnapshot, { kind: "machines" }>, "revision"> {
	if (!existsSync(config)) return { kind: "machines", machines: [], complete: true };
	if (statSync(config).size > 65536) throw Error("SSH configuration too large");
	const descriptor = openSync(config, constants.O_RDONLY | constants.O_NONBLOCK);
	const storage = Buffer.alloc(65537);
	let source: string;
	try {
		if (!fstatSync(descriptor).isFile()) throw Error("Unsupported SSH configuration");
		let count = 0;
		while (count < storage.length) {
			const n = readSync(descriptor, storage, count, storage.length - count, null);
			if (!n) break;
			count += n;
		}
		if (count > 65536) throw Error("SSH configuration changed");
		source = storage.subarray(0, count).toString("utf8");
	} finally {
		closeSync(descriptor);
	}
	const machines: Extract<AccessSnapshot, { kind: "machines" }>["machines"] = [];
	const names = new Set<string>();
	const assigned = new Map<string, Set<string>>();
	let selected: typeof machines = [];
	let complete = true;
	for (const raw of source.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const match = line.match(/^([^\s=]+)(?:\s*=\s*|\s+)(.*)$/);
		if (!match) {
			complete = false;
			selected = [];
			continue;
		}
		const key = match[1].toLowerCase();
		const value = match[2].trim();
		if (key === "host") {
			selected = [];
			for (const name of value.split(/\s+/)) {
				if (!display(name, 120) || /[*!?\[\]#"']/.test(name) || names.has(name)) {
					complete = false;
					continue;
				}
				if (machines.length >= 128) throw Error("SSH alias inventory is incomplete");
				const machine = { id: `machine:${hash(name)}`, name, hostname: name, user: "", port: 22, identity_files: [] as string[] };
				names.add(name);
				assigned.set(machine.id, new Set());
				machines.push(machine);
				selected.push(machine);
			}
		} else if (key === "match" || key === "include") {
			complete = false;
			selected = [];
		} else if (["hostname", "user", "port", "identityfile"].includes(key)) {
			// Unresolved global/pattern/default blocks must not masquerade as resolved aliases.
			if (!selected.length) {
				complete = false;
				continue;
			}
			if (!display(value, 4096) || value.includes("#") || /["']/.test(value)) {
				complete = false;
				continue;
			}
			for (const machine of selected) {
				const fields = assigned.get(machine.id)!;
				if (key !== "identityfile" && fields.has(key)) continue; // OpenSSH keeps the first value, including defaults.
				fields.add(key);
				if ((key === "hostname" || key === "user") && /[\s%$]/.test(value)) {
					complete = false;
					continue;
				}
				if (key === "hostname" && display(value, 256)) machine.hostname = value;
				else if (key === "user" && !machine.user && display(value, 128)) machine.user = value;
				else if (key === "port" && machine.port === 22 && /^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535)
					machine.port = Number(value);
				else if (key === "identityfile" && machine.identity_files.length < 16) machine.identity_files.push(value);
				else complete = false;
			}
		}
	}
	return { kind: "machines", machines, complete };
}
