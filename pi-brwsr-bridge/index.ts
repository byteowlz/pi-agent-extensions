import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { browserTools, toolRoute } from "./browser-tool.js";
import { registerBrowserSetup } from "./setup.js";
import { ensureBrowserSsh } from "./ssh-access.js";

const namePattern = /^[a-zA-Z0-9][\w-]{0,39}$/;
const explanations: Record<string, string> = {
	bridge_unavailable: "Run /browser-setup on the browser machine to check its daemon.",
	bridge_upgrade_required: "Update and restart the brwsr daemon, then rebuild and reload the browser extension.",
	browser_app_unavailable: "Could not activate the configured browser application on its machine.",
	browser_disconnected:
		"No browser profile is connected. Run /browser-setup on the browser machine (Pi /reload does not reload Helium).",
	profile_unavailable: "The selected browser profile is not connected.",
	ambiguous_profile: "More than one profile is connected. Set a profile ID in this destination.",
	unknown_chat_destination: "That destination is not configured. Run /browser to choose a destination.",
	already_attached: "That browser profile already has an attached session. Use it or detach it explicitly first.",
	agent_session_not_found: "The exact running session is not visible on that host. Check pi-tui-rpc or its paired Oqto host.",
	ssh_preflight_failed: "SSH connection or host verification failed. No launch was sent.",
	ssh_provider_missing: "Update pi-ssh-key and /reload, or run /ssh-key-load and then /browser.",
	ssh_access_not_granted: "SSH access was not granted; no launch was sent.",
	ssh_key_not_accepted: "SSH did not accept the selected key; no launch was sent.",
	host_not_found: "Pair the source Oqto host on the chosen browser machine first.",
};

export default function brwsr(pi: ExtensionAPI) {
	let opening = false;
	const tools = browserTools(pi);
	registerBrowserSetup(pi);
	pi.on("session_start", () => tools.off());
	pi.registerCommand("browser-tools-off", {
		description: "Disable the brwsr-bridge tool in this Pi session",
		handler: async (_args, ctx) => {
			tools.off();
			ctx.ui.notify("brwsr-bridge tool disabled.", "info");
		},
	});
	pi.registerCommand("browser", {
		description: "Open this live Pi session in a configured brwsr browser",
		handler: async (args, ctx) => {
			if (!ctx.hasUI || opening) return;
			const session = ctx.sessionManager.getSessionId();
			let name = args.trim();
			if (name && !namePattern.test(name)) {
				ctx.ui.notify("Usage: /browser [destination]", "error");
				return;
			}
			opening = true;
			try {
				const cli = process.env.BRWSR_BRIDGE_CLI || "brwsr-bridge";
				if (!name) {
					const listed = await pi.exec(cli, ["chat-destinations"], { timeout: 5000 });
					const { value } = JSON.parse(listed.stdout) as { value?: string[] };
					if (listed.code || !Array.isArray(value) || !value.length || !value.every((item) => namePattern.test(item)))
						throw new Error("invalid_destinations");
					name = (value.length === 1 ? value[0] : await ctx.ui.select("Open this session in a browser", value)) ?? "";
					if (!name) return;
				}
				if (ctx.sessionManager.getSessionId() !== session) {
					ctx.ui.notify("The Pi session changed. Run /browser again from the intended session.", "warning");
					return;
				}
				const routeInfo = await pi.exec(cli, ["chat-route", "--destination", name], { timeout: 5000 });
				const route = JSON.parse(routeInfo.stdout);
				if (routeInfo.code || route.outcome !== "ok" || !(route.ssh === null || typeof route.ssh === "string"))
					throw new Error("invalid_destinations");
				const current = () => ctx.sessionManager.getSessionId() === session;
				if (route.ssh !== null) await ensureBrowserSsh(pi, ctx, route.ssh, current);
				if (!current()) return;
				const result = await pi.exec(
					cli,
					[
						"chat-open",
						"--session",
						session,
						"--destination",
						name,
						"--pid",
						String(process.pid),
						"--expected-ssh",
						route.ssh ?? "",
					],
					{ timeout: 40000 }
				);
				const reply = JSON.parse(result.stdout) as { outcome?: string; code?: string; tool_route?: unknown };
				if (reply.outcome === "ok" && !result.code) {
					const route = toolRoute(reply.tool_route);
					if (route && ctx.sessionManager.getSessionId() === session) {
						tools.enable(cli, route, session);
						ctx.ui.notify(
							`Opened in ${name}. brwsr-bridge tools are ready for this Pi. Request input control from the browser to type there.`,
							"info"
						);
					} else ctx.ui.notify(`Opened in ${name}, but no tool route was confirmed for this Pi session.`, "warning");
				} else if (reply.outcome === "uncertain")
					ctx.ui.notify("Open was not confirmed. Check the destination browser before trying again.", "warning");
				else
					ctx.ui.notify(
						(reply.code && Object.hasOwn(explanations, reply.code) ? explanations[reply.code] : undefined) ??
							"Could not open this session in brwsr.",
						"error"
					);
			} catch (error) {
				const code = error instanceof Error ? error.message : "";
				ctx.ui.notify(
					Object.hasOwn(explanations, code)
						? explanations[code]
						: "brwsr did not confirm the request. Check the destination and bridge installation.",
					"error"
				);
			} finally {
				opening = false;
			}
		},
	});
}
