/**
 * Pi built-in commands the bridge can really perform, as typed operations.
 *
 * Owner 2026-11-22: the command menu must include built-in commands. Pi does not
 * expose its built-in slash commands to extensions and never runs them from
 * `sendUserMessage`, so sending "/compact" as text would reach the model. Each
 * entry here maps a built-in to the public extension operation that does the same
 * thing. Built-ins that only exist as terminal UI (settings, tree, hotkeys, login,
 * resume, ...) are not listed; the catalog therefore reports partial coverage.
 * Arguments are validated against live state; a refusal runs nothing.
 */

import type { BuiltinPiCommand } from "./pi-command-engine.js";

export type BuiltinDisposition = "handled" | "queued" | "started" | "unsupported";

/** The live operations a built-in needs; all are existing bridge capabilities. */
export interface BuiltinBindings {
	setSessionName(name: string): void;
	thinkingLevels(): string[];
	setThinkingLevel(level: string): void;
	/** Live model targets, `provider/id` from this Session's scoped models first. */
	modelTargets(): string[];
	setModel(provider: string, modelId: string): Promise<boolean> | boolean;
	/** False when no live context can compact. */
	compact(instructions?: string): boolean;
	reload(): "reloading" | "queued" | "already_pending" | "unavailable";
	/** Undefined when this context cannot replace the session. */
	newSession?(): Promise<{ cancelled: boolean }>;
}

export interface BuiltinOperation extends BuiltinPiCommand {
	run(args: string): BuiltinDisposition | Promise<BuiltinDisposition>;
}

const oneLine = (text: string, max: number) => text.length > 0 && Array.from(text).length <= max && !/[\p{Cc}\p{Cf}]/u.test(text);

const MAX_SUGGESTIONS = 64;
const enumSchema = (title: string, values: string[]) => ({
	type: "string",
	title,
	enum: [...new Set(values.map((value) => value.trim()).filter((value) => oneLine(value, 240)))].slice(0, MAX_SUGGESTIONS),
});
const textSchema = (title: string, maxLength: number) => ({ type: "string", title, maxLength });

export function piBuiltinCommands(bindings: BuiltinBindings): BuiltinOperation[] {
	const operations: BuiltinOperation[] = [
		{
			name: "name",
			description: "Set session display name",
			argumentHint: "<name>",
			argumentSchema: textSchema("Session display name", 200),
			run: (args) => {
				const name = args.trim();
				if (!oneLine(name, 200)) return "unsupported";
				bindings.setSessionName(name);
				return "handled";
			},
		},
		{
			name: "thinking",
			description: "Set thinking level",
			argumentHint: "<level>",
			argumentSchema: enumSchema("Thinking level", bindings.thinkingLevels()),
			run: (args) => {
				const level = args.trim();
				if (!bindings.thinkingLevels().includes(level)) return "unsupported";
				bindings.setThinkingLevel(level);
				return "handled";
			},
		},
		{
			name: "model",
			description: "Select model; applies from the next model request",
			argumentHint: "<provider/model>",
			argumentSchema: enumSchema("Model", bindings.modelTargets()),
			run: async (args) => {
				const target = args.trim();
				const slash = target.indexOf("/");
				// The provider is the first segment; a model id may itself contain slashes.
				if (slash < 1 || slash === target.length - 1 || !oneLine(target, 512)) return "unsupported";
				return (await bindings.setModel(target.slice(0, slash), target.slice(slash + 1))) ? "handled" : "unsupported";
			},
		},
		{
			name: "compact",
			description: "Manually compact the session context",
			argumentHint: "[instructions]",
			argumentSchema: textSchema("Compaction instructions", 8192),
			run: (args) => {
				const instructions = args.trim();
				if (instructions && Buffer.byteLength(instructions) > 8 * 1024) return "unsupported";
				return bindings.compact(instructions || undefined) ? "started" : "unsupported";
			},
		},
		{
			name: "reload",
			description: "Reload extensions, skills, prompts and context files when idle",
			run: (args) => {
				if (args.trim()) return "unsupported";
				const state = bindings.reload();
				return state === "unavailable" ? "unsupported" : state === "reloading" ? "started" : "queued";
			},
		},
	];
	const start = bindings.newSession;
	if (start)
		operations.push({
			name: "new",
			description: "Start a new session in this Pi; this Session stops being live",
			run: async (args) => {
				if (args.trim()) return "unsupported";
				return (await start()).cancelled ? "unsupported" : "handled";
			},
		});
	return operations;
}
