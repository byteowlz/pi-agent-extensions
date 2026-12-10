import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

test("durable shares survive disconnect and compaction, and only their original session consumes them", () => {
	const home = fs.mkdtempSync("/tmp/xlm-");
	fs.mkdirSync(`${home}/bin`);
	fs.mkdirSync(`${home}/.pi/agent/xlatch-pi`, { recursive: true });
	fs.writeFileSync(`${home}/.pi/agent/xlatch-pi/adapter.py`, "# previously approved adapter\n");
	fs.writeFileSync(
		`${home}/bin/xlatch`,
		'#!/bin/sh\nprintf \'{"id":"pi.send.mail","status":"active","revision":"fixture"}\\n\'\n',
		{ mode: 0o700 }
	);
	const script = `
import extension from ${JSON.stringify(path.resolve("pi-xlatch-session/index.ts"))};
import fs from 'node:fs';
import assert from 'node:assert/strict';
const root = process.env.HOME + '/.pi/agent/xlatch-pi';
const socket = root + '/slots/mail.sock';
const events = new Map(); let command; let sessionId = 'original';
const entries = new Map(); const messages = []; const notifications = [];
const ctx = { cwd: process.env.HOME, isIdle: () => true,
 sessionManager: { getSessionId: () => sessionId, getSessionName: () => sessionId, getEntries: () => entries.get(sessionId) ?? [] },
 ui: { setStatus: () => {}, notify: (message) => notifications.push(message), confirm: async () => true } };
const pi = { on: (name, handler) => events.set(name, [...(events.get(name) ?? []), handler]),
 registerCommand: (_, value) => { command = value.handler; }, registerTool: () => {},
 appendEntry: (customType, data) => entries.set(sessionId, [...(entries.get(sessionId) ?? []), {type:'custom',customType,data}]),
 sendUserMessage: (body) => messages.push({sessionId, body}) };
extension(pi);
assert.equal(fs.readFileSync(root+'/adapter.py','utf8'),'# previously approved adapter\\n');
const fire = async (name, reason = 'new') => { for (const handler of events.get(name) ?? []) await handler({reason}, ctx); };
const wait = async (condition) => { for (let i=0;i<200;i++) { if(condition()) return; await Bun.sleep(10); } throw new Error('Timed out: '+notifications.join('; ')); };
const adapter = async (input) => {
 const child = Bun.spawn(['/usr/bin/python3', JSON.parse(fs.readFileSync(root+'/manifests/mail.json','utf8')).execution.program,'--socket',socket,'--dir',process.env.HOME+'/incoming'], {stdin:new TextEncoder().encode(JSON.stringify(input)),stdout:'pipe',stderr:'pipe'});
 const result = await new Response(child.stdout).json(); assert.equal(await child.exited,0); return result;
};
await fire('session_start'); await command('mail',ctx);
await fire('session_shutdown');
const first = await adapter({mime_type:'text/plain',text:'first offline share',session_id:'impostor'});
assert.equal(first.ok,true); assert.equal(first.delivery,'parked');
const second = await adapter({mime_type:'application/pdf',text:'read this document',file:{name:'offline.pdf',mime_type:'application/pdf',data_base64:Buffer.from('%PDF-offline').toString('base64')}});
assert.equal(second.ok,true);
assert.equal(messages.length,0);
// Reassigning the same named slot must NOT consume the previous session's mail.
sessionId='other'; await fire('session_start'); await command('mail',ctx);
assert.equal(messages.length,0);
assert.equal((await adapter({mime_type:'text/plain',text:'live for other'})).ok,true);
assert.equal(messages[0].sessionId,'other');
await fire('session_shutdown');
sessionId='original'; await fire('session_start','resume');
await wait(() => messages.filter(m=>m.sessionId==='original').length===2);
await wait(() => notifications.some(n=>n.includes('reconnected slot')));
assert.ok(messages[1].body.includes('first offline share'));
assert.ok(messages[2].body.includes('read this document'));
const saved = messages[2].body.split('\\n').find(line=>line.endsWith('offline.pdf'));
assert.equal(fs.readFileSync(saved,'utf8'),'%PDF-offline');
// A compaction acknowledgement remains durable even if the process disconnects.
await fire('session_before_compact');
assert.equal((await adapter({mime_type:'text/plain',text:'survive compaction shutdown'})).delivery,'parked');
assert.equal(messages.length,3);
await fire('session_shutdown'); await fire('session_start','resume');
await wait(() => messages.length===4);
assert.ok(messages[3].body.includes('survive compaction shutdown'));
await fire('session_shutdown'); await fire('session_start','resume');
await Bun.sleep(150);
assert.equal(messages.length,4,'Acknowledged mailbox entries must not replay');
assert.equal(fs.readdirSync(socket+'.mailbox').filter(n=>n.endsWith('.json')).length,0);
await fire('session_shutdown');
`;
	try {
		const child = spawnSync(process.execPath, ["--eval", script], {
			env: { ...process.env, HOME: home, PATH: `${home}/bin:${process.env.PATH}` },
			timeout: 15_000,
			encoding: "utf8",
		});
		expect(child.stderr).toBe("");
		expect(child.status).toBe(0);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("offline mailbox rejects unknown owners and refuses overflow without pretending to deliver", () => {
	const home = fs.mkdtempSync("/tmp/xlmb-");
	const socket = `${home}/missing.sock`;
	const invoke = () =>
		spawnSync("/usr/bin/python3", [path.resolve("pi-xlatch-session/adapter.py"), "--socket", socket], {
			input: JSON.stringify({ mime_type: "text/plain", text: "queued" }),
			encoding: "utf8",
		});
	try {
		expect(JSON.parse(invoke().stdout).ok).toBe(false);
		fs.writeFileSync(`${socket}.owner.json`, JSON.stringify({ session_id: "owner" }));
		fs.mkdirSync(`${socket}.mailbox`);
		for (let i = 0; i < 50; i++) fs.writeFileSync(`${socket}.mailbox/${i}.json`, "{}");
		const rejected = invoke();
		expect(rejected.status).toBe(1);
		expect(rejected.stderr).toContain("50 shares");
		const full = JSON.parse(rejected.stdout);
		expect(full.ok).toBe(false);
		expect(full.text).toContain("50 shares");
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});
