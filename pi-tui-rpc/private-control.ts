import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type {
	PrivateControlCall,
	PrivateUiOwner,
	PrivateUiServerFrame,
	PrivateUiStatusFrame,
} from "../runtime-interactions/private-ui.js";

type Control = Omit<PrivateControlCall, "context" | "response">;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const slug = (v: unknown): v is string => typeof v === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(v);

/** Public domain actions on the protected controller connection. No credential values or grant issuer. */
export class PrivateControls {
	private active = new Map<string, AbortController>();
	constructor(
		private send: (client: string, frame: PrivateUiServerFrame) => void,
		private owner: (client: string) => PrivateUiOwner | undefined,
		private dispatch: (call: Control) => Promise<unknown>
	) {}
	handle(client: string, value: unknown, reply: (frame: unknown) => void): boolean {
		if (!record(value) || value.type !== "private_ui_control") return false;
		const status = (status: PrivateUiStatusFrame["status"]) => reply({ type: "private_ui_status", version: 1, status });
		if (
			Object.keys(value).some((k) => !["type", "version", "namespace", "action", "params"].includes(k)) ||
			value.version !== 1 ||
			!slug(value.namespace) ||
			!slug(value.action) ||
			!record(value.params)
		) {
			status("invalid_request");
			return true;
		}
		const owner = this.owner(client);
		if (!owner || owner.signal.aborted) {
			status("not_controller");
			return true;
		}
		if (this.active.size >= 16) {
			status("busy");
			return true;
		}
		const operationId = randomUUID();
		const controller = new AbortController();
		const issuedAt = Date.now();
		const monoDeadline = performance.now() + 120_000;
		const expired = () => Date.now() < issuedAt || Date.now() >= issuedAt + 120_000 || performance.now() >= monoDeadline;
		const cancel = () => finish({ status: "cancelled" });
		const timer = setTimeout(cancel, 120_000);
		timer.unref();
		const finish = (result: unknown) => {
			if (!this.active.delete(operationId)) return;
			clearTimeout(timer);
			owner.signal.removeEventListener("abort", cancel);
			controller.signal.removeEventListener("abort", cancel);
			controller.abort();
			this.send(client, {
				type: "private_ui_control_result",
				version: 1,
				operationId,
				result: expired() ? { status: "expired" } : result,
			});
		};
		this.active.set(operationId, controller);
		owner.signal.addEventListener("abort", cancel, { once: true });
		controller.signal.addEventListener("abort", cancel, { once: true });
		reply({ type: "private_ui_control_started", version: 1, operationId });
		void Promise.resolve()
			.then(() => {
				if (expired()) {
					controller.abort();
					return { status: "expired" };
				}
				if (controller.signal.aborted || this.owner(client)?.key !== owner.key) return { status: "cancelled" };
				return this.dispatch({
					namespace: value.namespace as string,
					action: value.action as string,
					params: value.params as Record<string, unknown>,
					signal: controller.signal,
					owner,
				});
			})
			.then((result) => {
				if (!this.active.has(operationId)) return;
				if (controller.signal.aborted || this.owner(client)?.key !== owner.key) {
					finish({ status: "cancelled" });
					return;
				}
				// Only JSON metadata fits this lane; private domain values must never be returned here.
				const bytes = JSON.stringify(result);
				if (bytes === undefined || Buffer.byteLength(bytes) > 65_536) {
					finish({ status: "failed" });
					return;
				}
				finish(JSON.parse(bytes));
			})
			.catch(() => finish({ status: "failed" })); // Never quote renderer/child/handler exceptions.
		return true;
	}
	reset() {
		for (const controller of [...this.active.values()]) controller.abort();
	}
}
