import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const ID = /^[a-p]{32}$/;
const HELIUM = "Helium (macOS)";
const CHROME = "Google Chrome";
const START =
	"Start brwsr-bridge daemon in a separate terminal on the browser machine, then open the extension and check /browser-setup again.";
const RELOAD =
	"In the intended browser profile, reload brwsr-bridge at chrome://extensions/ and open its toolbar panel. Then run /browser-setup again.";

type Reply = { outcome?: string; connected?: boolean; profiles?: number; code?: string };
async function run(pi: ExtensionAPI, args: string[]): Promise<Reply> {
	const cli = process.env.BRWSR_BRIDGE_CLI || "brwsr-bridge";
	const result = await pi.exec(cli, args, { timeout: 6000, cwd: homedir() });
	if (!result.stdout.trim()) throw new Error("cli_unavailable");
	return JSON.parse(result.stdout) as Reply;
}

async function register(pi: ExtensionAPI, ctx: ExtensionCommandContext) {
	const { ui } = ctx;
	const browser = await ui.select(
		"Register the bridge for which browser?",
		process.platform === "darwin" ? [HELIUM, CHROME] : [CHROME]
	);
	if (browser !== HELIUM && browser !== CHROME) return;
	const id = (
		await ui.input(
			"At chrome://extensions/, enable Developer mode, load browser-bridge/dist/extension if needed, and copy its ID."
		)
	)?.trim();
	if (id === undefined) return;
	if (!ID.test(id)) {
		ui.notify("Expected a 32-letter Chromium extension ID (a–p). No changes made.", "error");
		return;
	}
	if (
		!(await ui.confirm(
			"Register brwsr-bridge native host?",
			`Allow only extension ${id} to connect through ${browser} on this machine?`
		))
	)
		return;
	const result = await run(pi, ["install", id, "--browser", browser === HELIUM ? "helium" : "chrome"]);
	if (result.outcome === "ok") ui.notify(`Native host registered. ${RELOAD}`, "info");
	else if (result.code === "host_already_installed")
		ui.notify(
			`A registration already exists and was not overwritten. ${RELOAD} If it stays disconnected, verify that the registration matches the copied extension ID.`,
			"warning"
		);
	else ui.notify(`Native-host registration failed (${result.code ?? "unknown"}).`, "error");
}

export function registerBrowserSetup(pi: ExtensionAPI) {
	pi.registerCommand("browser-setup", {
		description: "Check the local brwsr-bridge connection or register its native host",
		async handler(args, ctx) {
			if (!ctx.hasUI) return;
			const mode = args.trim();
			if (mode && mode !== "status" && mode !== "register") {
				ctx.ui.notify("Usage: /browser-setup [status|register]", "error");
				return;
			}
			try {
				if (mode === "register") {
					await register(pi, ctx);
					return;
				}
				const status = await run(pi, ["status"]);
				if (status.outcome !== "ok") {
					ctx.ui.notify(
						status.code === "bridge_unavailable" ? START : "brwsr-bridge status failed. Check the local bridge configuration.",
						"error"
					);
					return;
				}
				if (status.connected) {
					ctx.ui.notify(`brwsr-bridge is connected (${status.profiles ?? 1} profile(s)). Run /browser.`, "info");
					return;
				}
				ctx.ui.notify(`The local daemon is running, but no browser profile connected. ${RELOAD}`, "warning");
				if (
					mode !== "status" &&
					(await ctx.ui.confirm(
						"Register a native host?",
						"Do this for an unpacked brwsr-bridge extension that has not been registered on this machine."
					))
				)
					await register(pi, ctx);
			} catch {
				ctx.ui.notify("Could not run brwsr-bridge. Check that the current CLI is on PATH or set BRWSR_BRIDGE_CLI.", "error");
			}
		},
	});
}
