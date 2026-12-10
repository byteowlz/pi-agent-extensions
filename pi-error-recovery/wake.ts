import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface RecoveryWakeHandle {
	cancel: () => void;
	isPending?: () => boolean;
}

/** In-process trusted-extension request; scheduler policy remains authoritative. */
export interface RecoveryWakeRequest {
	sessionId: string;
	token: string;
	due: number;
	guard: () => boolean;
	resume: () => void;
	handle?: Promise<RecoveryWakeHandle | null>;
}
export async function requestRecoveryWake(
	pi: ExtensionAPI,
	input: Omit<RecoveryWakeRequest, "token" | "handle">
): Promise<RecoveryWakeHandle | null> {
	const request: RecoveryWakeRequest = { ...input, token: randomUUID() };
	pi.events.emit("pi-schedule:recovery-wake", request);
	return request.handle ? await request.handle : null;
}
