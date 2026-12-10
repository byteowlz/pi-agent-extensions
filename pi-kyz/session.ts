import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { SecretValue } from "./scrub.js";

export const MAX_SECRET_BYTES = 16_384;
const MAX_GRANTS = 64;

export interface SecretRequest {
	name: string;
	reason: string;
	ttl_seconds?: number;
}

// Same loader/shell exclusions as kyz-core, plus host/runtime configuration.
const RESERVED = new Set([
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"IFS",
	"ENV",
	"BASH_ENV",
	"CDPATH",
	"GLOBIGNORE",
	"ZDOTDIR",
	"TMPDIR",
	"TMP",
	"TEMP",
	"NODE_OPTIONS",
	"NODE_PATH",
	"PYTHONSTARTUP",
	"PYTHONPATH",
	"RUBYOPT",
	"PERL5OPT",
	"SHELLOPTS",
	"BASHOPTS",
]);

export function validateRequest(input: SecretRequest): SecretRequest {
	const ttl = input?.ttl_seconds;
	if (
		!input ||
		typeof input !== "object" ||
		Object.keys(input).some((key) => !["name", "reason", "ttl_seconds"].includes(key)) ||
		typeof input.name !== "string" ||
		!/^[A-Z][A-Z0-9_]{1,63}$/.test(input.name) ||
		RESERVED.has(input.name) ||
		/^(LD_|DYLD_|KYZ_|PI_|BASH_|GIT_|SSH_|SSL_|NODE_|PYTHON|BUN_|RUBY|PERL|LC_)/.test(input.name) ||
		typeof input.reason !== "string" ||
		!input.reason.trim() ||
		input.reason.length > 500 ||
		/[\p{Cc}\p{Cf}]/u.test(input.reason) ||
		(ttl !== undefined && (!Number.isInteger(ttl) || ttl < 1 || ttl > 3600))
	)
		throw new Error(
			"Invalid credential request: use a safe environment name, plain-text reason and optional 1..3600 second timeout."
		);
	return { name: input.name, reason: input.reason, ttl_seconds: ttl };
}

export function validSecret(value: string): boolean {
	return value.length > 0 && Buffer.byteLength(value) <= MAX_SECRET_BYTES && !/[\p{Cc}\p{Cf}]/u.test(value);
}

interface Grant extends SecretValue {
	/** Issued per release: a replacement under the same name is a different grant. */
	id: string;
	deadline: { wall: number; mono: number } | null;
}

/** Local shell-release compatibility, not broker authorization or OS isolation. */
export class SecretSession {
	private grants = new Map<string, Grant>();
	// Retain redaction material until session teardown, including expired/replaced values.
	// JS strings cannot be reliably zeroized. This is not a secure-memory guarantee.
	readonly redactions: SecretValue[] = [];
	private watermark = 0;
	constructor(private clock = () => ({ wall: Date.now(), mono: performance.now() })) {}

	grant(request: SecretRequest, value: string): { name: string; expires_at: string | null } {
		const approved = validateRequest(request);
		if (!validSecret(value) || this.redactions.length >= MAX_GRANTS) throw new Error("Credential unavailable.");
		const now = this.clock();
		if (approved.ttl_seconds !== undefined && now.wall < this.watermark)
			throw new Error("Clock changed; request fresh approval.");
		this.watermark = Math.max(this.watermark, now.wall);
		const deadline =
			approved.ttl_seconds === undefined
				? null
				: {
						wall: now.wall + approved.ttl_seconds * 1000,
						mono: now.mono + approved.ttl_seconds * 1000,
					};
		this.grants.set(approved.name, {
			id: `grant:${randomUUID()}`,
			name: approved.name,
			value,
			deadline,
		});
		this.redactions.push({ name: approved.name, value });
		return { name: approved.name, expires_at: deadline ? new Date(deadline.wall).toISOString() : null };
	}

	entries(): SecretValue[] {
		const now = this.clock();
		for (const [name, { deadline }] of this.grants) {
			if (deadline && (now.wall < this.watermark || now.wall >= deadline.wall || now.mono >= deadline.mono))
				this.grants.delete(name);
		}
		this.watermark = Math.max(this.watermark, now.wall);
		return [...this.grants.values()].map(({ name, value }) => ({ name, value }));
	}

	status(): Array<{ name: string; expires_at: string | null }> {
		this.entries();
		return [...this.grants.values()].map(({ name, deadline }) => ({
			name,
			expires_at: deadline ? new Date(deadline.wall).toISOString() : null,
		}));
	}

	/** Value-free inventory with per-grant identity, for management surfaces. */
	inventory(): Array<{ id: string; name: string; expires_at_ms: number | null }> {
		this.entries();
		return [...this.grants.values()].map(({ id, name, deadline }) => ({
			id,
			name,
			expires_at_ms: deadline ? Math.floor(deadline.wall) : null,
		}));
	}

	forget(name?: string): void {
		if (name) this.grants.delete(name);
		else this.grants.clear();
	}
}
