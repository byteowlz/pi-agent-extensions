import * as fs from "node:fs";
import * as path from "node:path";

export interface MailboxShare {
	id: string;
	session_id: string;
	created_at: number;
	payload: Record<string, unknown>;
}
const RECORD = /^[a-f0-9]{32}\.json$/;

export function bindMailbox(socket: string, sessionId: string): void {
	const file = `${socket}.owner.json`;
	const temporary = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, JSON.stringify({ session_id: sessionId }), { mode: 0o600 });
	fs.renameSync(temporary, file);
}

export function pendingShares(socket: string, sessionId: string): MailboxShare[] {
	const directory = `${socket}.mailbox`;
	if (!fs.existsSync(directory)) return [];
	return fs
		.readdirSync(directory)
		.filter((name) => RECORD.test(name))
		.sort()
		.flatMap((name) => {
			const file = path.join(directory, name);
			if (fs.statSync(file).size > 512 * 1024) throw new Error("Mailbox record exceeds 512 KiB");
			const share = JSON.parse(fs.readFileSync(file, "utf8")) as MailboxShare;
			if (`${share.id}.json` !== name || !share.payload || typeof share.payload !== "object")
				throw new Error("Invalid mailbox record");
			return share.session_id === sessionId ? [share] : [];
		})
		.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
}

export function mailboxContains(socket: string, id: string): boolean {
	if (!RECORD.test(`${id}.json`)) throw new Error("Invalid mailbox delivery ID");
	return fs.existsSync(path.join(`${socket}.mailbox`, `${id}.json`));
}

export function acknowledgeShare(socket: string, id: string, sessionId: string): void {
	if (!RECORD.test(`${id}.json`)) throw new Error("Invalid mailbox delivery ID");
	const file = path.join(`${socket}.mailbox`, `${id}.json`);
	try {
		const share = JSON.parse(fs.readFileSync(file, "utf8")) as MailboxShare;
		if (share.session_id !== sessionId) throw new Error("Mailbox delivery belongs to another session");
		fs.unlinkSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}
