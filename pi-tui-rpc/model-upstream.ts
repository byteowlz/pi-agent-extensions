/**
 * The provider a gateway model is routed to, as configuration rather than a guess.
 *
 * pi-eavs registers every gateway model under the Pi provider `eavs` with the id
 * `<configured eavs provider>/<model>` (its catalog's provider id, e.g.
 * `anthropic-api/claude-sonnet-5`, `openrouter/google/gemini`). Clients that show a
 * provider mark could only see `eavs`. The first segment is the gateway's own
 * configured provider id, so it is reported as `upstream`. Nothing is derived from
 * a model name, and providers other than the gateway report no upstream.
 */

const GATEWAY_PROVIDERS = new Set(["eavs"]);
const UPSTREAM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function modelUpstream(provider: string | undefined, id: string | undefined): string | undefined {
	if (!provider || !id || !GATEWAY_PROVIDERS.has(provider)) return undefined;
	const slash = id.indexOf("/");
	// A bare id has no configured provider segment; that is unknown, not the model name.
	if (slash < 1 || slash === id.length - 1) return undefined;
	const upstream = id.slice(0, slash);
	return UPSTREAM.test(upstream) ? upstream : undefined;
}
