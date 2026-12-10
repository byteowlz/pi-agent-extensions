/**
 * Real Pi bindings for the catalog-fenced command engine.
 *
 * Kept apart from index.ts so the exact projection is testable without a live
 * Pi: which registered commands are representable on the canonical wire, how
 * much presentation text travels, and that dispatch is the public
 * `sendUserMessage(text, { expandPromptTemplates: true })` entry and nothing else.
 */

import { randomUUID } from "node:crypto";
import type { BuiltinOperation } from "./pi-builtin-commands.js";
import type { PiCommandHost, RegisteredPiCommand } from "./pi-command-engine.js";

/** The slice of Pi's extension API the engine needs. */
export interface PiCommandApi {
	getCommands(): Array<{ name: string; description?: string; source: string }>;
	sendUserMessage(text: string, options: { expandPromptTemplates: true }): void;
}

const SOURCES = new Set(["extension", "prompt", "skill"]);
/** `<source>:<name>` must be a canonical RuntimeId (128 chars of [A-Za-z0-9._:-]). */
const NAME = /^[A-Za-z0-9._:-]{1,112}$/;
/** Presentation text only; the command identity is never clipped. */
export const MAX_COMMAND_DESCRIPTION = 240;
/** Well under the 256 KiB frame bound with clipped descriptions. */
export const MAX_COMMANDS = 512;

function clip(text: string | undefined): string | undefined {
	if (text === undefined) return undefined;
	const line = text.replace(/\s+/g, " ").trim();
	const chars = Array.from(line);
	return chars.length <= MAX_COMMAND_DESCRIPTION ? line : `${chars.slice(0, MAX_COMMAND_DESCRIPTION - 1).join("")}…`;
}

export function piCommandHost(
	pi: PiCommandApi,
	runtimeGeneration: () => string | undefined,
	/** Typed built-in operations for the live context; read on every listing and dispatch. */
	builtins?: () => BuiltinOperation[]
): PiCommandHost {
	let omitted = false;
	return {
		...(builtins
			? {
					builtins: () =>
						builtins().map(({ name, description, argumentHint, argumentSchema }) => ({
							name,
							description,
							argumentHint,
							argumentSchema,
						})),
					dispatchBuiltin: async (name: string, args: string) => {
						const operation = builtins().find((entry) => entry.name === name);
						return operation ? await operation.run(args) : ("unsupported" as const);
					},
				}
			: {}),
		listRegistered(): RegisteredPiCommand[] {
			const listed = pi.getCommands();
			// Unrepresentable entries are left out and reported as partial coverage:
			// one odd name must not make the whole catalog unavailable.
			const usable = listed.filter((command) => SOURCES.has(command.source) && NAME.test(command.name));
			omitted = usable.length !== listed.length || usable.length > MAX_COMMANDS;
			return usable.slice(0, MAX_COMMANDS).map((command) => {
				const description = clip(command.description);
				return {
					name: command.name,
					source: command.source as RegisteredPiCommand["source"],
					...(description ? { description } : {}),
				};
			});
		},
		// Pi returns no disposition; a throw here is the only refusal signal.
		dispatchRegistered: (text) => pi.sendUserMessage(text, { expandPromptTemplates: true }),
		newOperationId: () => randomUUID(),
		incomplete: () => omitted || builtins !== undefined,
		// Requests are refused before the engine when no continuity epoch exists.
		runtimeGeneration: () => runtimeGeneration() ?? "",
	};
}
