import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

// Probe before any launch effect. Only an OpenSSH authentication denial calls
// the existing key provider; trust failures and uncertain effects never retry.
export async function ensureBrowserSsh(pi: ExtensionAPI, ctx: ExtensionCommandContext, host: string, current: () => boolean) {
	if (!/^[\w][\w.@-]{0,120}$/.test(host)) throw new Error("invalid_ssh_host");
	const probe = () =>
		pi.exec(
			"ssh",
			[
				"-T",
				"-o",
				"BatchMode=yes",
				"-o",
				"StrictHostKeyChecking=yes",
				"-o",
				"ClearAllForwardings=yes",
				"-o",
				"ForwardAgent=no",
				"-o",
				"ConnectTimeout=5",
				"--",
				host,
				"true",
			],
			{ timeout: 8000 }
		);
	const first = await probe();
	if (!first.code) return;
	if (!current() || first.code !== 255 || !/^\S+@\S+: Permission denied \([^\r\n]+\)\.\s*$/m.test(first.stderr))
		throw new Error("ssh_preflight_failed");
	let approval: Promise<boolean> | undefined;
	pi.events.emit("pi-ssh-key:request-for-host/v1", {
		host,
		ctx,
		accept(result: Promise<boolean>) {
			approval = result;
		},
	});
	if (!approval) throw new Error("ssh_provider_missing");
	if (!(await approval) || !current()) throw new Error("ssh_access_not_granted");
	if ((await probe()).code) throw new Error("ssh_key_not_accepted");
}
