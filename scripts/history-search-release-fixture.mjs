// Exercise the reader and real packaged worker in a standalone release input.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [stage, scratch] = process.argv.slice(2);
const { HistoryWorker } = await import(pathToFileURL(join(stage, "worker.ts")).href);
const { historyFileVisible, withHistoryCaller } = await import(pathToFileURL(join(stage, "visibility-context.ts")).href);
const repo = join(scratch, "repo");
const outsider = join(scratch, "outside");
const sessions = join(scratch, "sessions");
const state = join(process.env.XDG_STATE_HOME, "byteowlz/pi-private/session-visibility");
mkdirSync(join(repo, ".git"), { recursive: true });
mkdirSync(outsider);
mkdirSync(sessions);
mkdirSync(state, { recursive: true, mode: 0o700 });

function session(id, cwd) {
	const file = join(sessions, `${id}.jsonl`);
	writeFileSync(file, `${JSON.stringify({ type: "session", id, cwd })}\n`);
	return file;
}
const allowed = session("allowed", outsider);
const individual = session("individual", repo);
const repository = session("repository", repo);
writeFileSync(join(state, `${createHash("sha256").update("individual").digest("hex")}.json`), '{"version":1,"private":true}\n', {
	mode: 0o600,
});
writeFileSync(join(repo, ".pi-private"), "", { mode: 0o600 });

const caller = { cwd: outsider, sessionId: "fixture-peer" };
withHistoryCaller(caller, () => {
	assert.equal(historyFileVisible(allowed), true);
	assert.equal(historyFileVisible(individual), false);
	assert.equal(historyFileVisible(repository), false);
});
withHistoryCaller(
	caller,
	() => {
		assert.equal(historyFileVisible(allowed), true);
		assert.equal(historyFileVisible(individual), false, "an optional provider cannot widen local visibility");
	},
	() => true
);
withHistoryCaller(
	caller,
	() => assert.equal(historyFileVisible(allowed), false),
	() => {
		throw new Error("Synthetic visibility capability error");
	}
);
const worker = new HistoryWorker();
try {
	worker.setCaller(caller);
	assert.equal((await worker.call("readSession", [allowed, {}])).sessionId, "allowed");
	await assert.rejects(worker.call("readSession", [individual, {}]), /No accessible session found/);
	await assert.rejects(worker.call("readSession", [repository, {}]), /No accessible session found/);
	worker.setCaller({ cwd: repo, sessionId: "individual" });
	assert.equal((await worker.call("readSession", [individual, {}])).sessionId, "individual");
} finally {
	worker.reset();
}
console.log("Standalone reader and packaged worker enforce persisted markers without pi-private");
