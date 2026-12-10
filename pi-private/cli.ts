import { sealLeftovers } from "./age-store.js";
import { launch, loadConfig, prepare } from "./launch.js";
import { privacyCommand } from "./privacy-command.js";

const args = process.argv.slice(2);
const profile = args[0] === "nohistory" ? "nohistory" : "private";
if (profile === "nohistory") args.shift();
const command = args[0];
const vaultDir = (command === "--resume" || command === "--seal") && args.length === 2 ? args[1] : undefined;
if (["repo", "session", "status"].includes(command)) {
	try {
		console.log(privacyCommand(args.join(" "), { cwd: process.cwd(), sessionId: process.env.PI_PRIVATE_SESSION_ID || null }));
	} catch (error) {
		console.error((error as Error).message);
		process.exitCode = 1;
	}
} else if (args.length !== 0 && !vaultDir) {
	console.error("Usage: bun pi-private/cli.ts [nohistory] [--resume|--seal VAULT_DIR]");
	process.exitCode = 2;
} else {
	try {
		if (process.platform === "win32") throw new Error("native Windows private launcher is unverified; no unsafe fallback");
		if (command === "--seal" && vaultDir) {
			const plan = prepare(profile, loadConfig(), vaultDir, false);
			await sealLeftovers(plan);
			console.log(`Individual session files sealed with age: ${plan.vaultDir}`);
		} else console.log(await launch(profile, process.cwd(), "plain", undefined, vaultDir));
	} catch (error) {
		console.error(String(error));
		process.exitCode = 1;
	}
}
