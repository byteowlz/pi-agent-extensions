import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canSeeSession, repoRoot, sessionVisibilityPath, setRepoPrivate, setSessionPrivate } from "./visibility.js";

const roots: string[] = [];
const oldState = process.env.XDG_STATE_HOME;
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
	process.env.XDG_STATE_HOME = oldState;
});
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "visibility-test-"));
	roots.push(root);
	process.env.XDG_STATE_HOME = join(root, "state");
	const repo = join(root, "repo");
	const outside = join(root, "other");
	const nested = join(repo, "src");
	for (const dir of [join(repo, ".git"), nested, outside]) mkdirSync(dir, { recursive: true });
	const file = join(root, "one.jsonl");
	writeFileSync(file, `${JSON.stringify({ type: "session", id: "one", cwd: nested })}\n`);
	return { root, repo, nested, outside, file };
}
test("repo marker retroactively hides sessions except from the same canonical repo", () => {
	const p = fixture();
	expect(canSeeSession(p.file, { cwd: p.outside, sessionId: "other" })).toBe(true);
	setRepoPrivate(p.nested, true);
	expect(readFileSync(join(p.repo, ".pi-private"), "utf8")).toBe("");
	expect(canSeeSession(p.file, { cwd: p.outside, sessionId: "other" })).toBe(false);
	expect(canSeeSession(p.file, { cwd: p.nested, sessionId: "other" })).toBe(true);
	const alias = join(p.root, "alias");
	symlinkSync(p.repo, alias);
	expect(repoRoot(alias)).toBe(repoRoot(p.repo));
	expect(canSeeSession(p.file, { cwd: alias, sessionId: "other" })).toBe(true);
	mkdirSync(join(p.nested, ".git"));
	expect(canSeeSession(p.file, { cwd: p.repo, sessionId: "other" })).toBe(true);
	setRepoPrivate(p.repo, false);
	expect(canSeeSession(p.file, { cwd: p.outside, sessionId: "other" })).toBe(true);
});
test("individual privacy overrides same-repo access, survives resume and takes no age config", () => {
	const p = fixture();
	setSessionPrivate("one", true);
	expect(canSeeSession(p.file, { cwd: p.repo, sessionId: "other" })).toBe(false);
	expect(canSeeSession(p.file, { cwd: p.outside, sessionId: "one" })).toBe(true);
	expect(canSeeSession(p.file, { cwd: p.repo, sessionId: null })).toBe(false);
	setRepoPrivate(p.repo, true);
	setSessionPrivate("one", false);
	expect(canSeeSession(p.file, { cwd: p.outside, sessionId: "other" })).toBe(false);
	expect(canSeeSession(p.file, { cwd: p.repo, sessionId: "other" })).toBe(true);
});
test("forks inherit privacy unless explicitly declassified; malformed state hides rather than opens", () => {
	const p = fixture();
	setSessionPrivate("one", true);
	const child = join(p.root, "child.jsonl");
	writeFileSync(child, `${JSON.stringify({ type: "session", id: "child", cwd: p.repo, parentSession: p.file })}\n`);
	expect(canSeeSession(child, { cwd: p.repo, sessionId: "other" })).toBe(false);
	expect(canSeeSession(child, { cwd: p.repo, sessionId: "child" })).toBe(true);
	rmSync(p.file);
	expect(canSeeSession(child, { cwd: p.repo, sessionId: "other" })).toBe(false);
	setSessionPrivate("child", false);
	expect(canSeeSession(child, { cwd: p.repo, sessionId: "other" })).toBe(true);
	writeFileSync(sessionVisibilityPath("child"), "bad json");
	expect(canSeeSession(child, { cwd: p.repo, sessionId: "other" })).toBe(false);
});
test("privacy writes refuse unsafe markers and never touch encryption markers", () => {
	const p = fixture();
	const secret = join(p.root, "untouched");
	writeFileSync(secret, "keep");
	symlinkSync(secret, join(p.repo, ".pi-private"));
	expect(() => setRepoPrivate(p.repo, false)).toThrow();
	expect(readFileSync(secret, "utf8")).toBe("keep");
	expect(canSeeSession(p.file, { cwd: p.outside, sessionId: null })).toBe(false);
});
