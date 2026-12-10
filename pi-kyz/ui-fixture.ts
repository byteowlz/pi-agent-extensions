/** Synthetic widget harness shared by protected-entry and saved-picker tests. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
export function uiFixture<Widget>(
	make: (
		tui: { requestRender(): void },
		theme: ExtensionContext["ui"]["theme"],
		done: (value: unknown) => void,
		signal: AbortSignal
	) => Widget
) {
	const controller = new AbortController();
	const results: unknown[] = [];
	const component = make(
		{
			requestRender() {
				/* Tests inspect rendered frames directly. */
			},
		},
		{ fg: (_color: string, text: string) => text } as ExtensionContext["ui"]["theme"],
		(value) => results.push(value),
		controller.signal
	);
	return { component, controller, results };
}
