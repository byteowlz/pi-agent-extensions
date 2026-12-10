import assert from "node:assert/strict";
import { test } from "node:test";
import { projectCatalog } from "./catalog.js";
import { eavsProvider } from "./provider.js";
import { CatalogError } from "./transport.js";

const origin = "https://gateway.example";
const row = {
	type: "classifier",
	api: "typesafe-system-one",
	provider: "local",
	id: "vendor/next-version",
	name: "Next Version",
	input: ["text"],
	request_path: "/local/v1/systemone",
};
const catalog = (classifiers?: unknown) => ({
	schema_version: 1,
	scope: "key-filtered-chat-candidates",
	providers: [],
	classifiers,
});

test("advertises only typed System One models on the configured gateway", () => {
	assert.deepEqual(projectCatalog(origin, catalog()).classifiers, []);
	const result = projectCatalog(origin, catalog([{ ...row, headers: { authorization: "ignore" } }]));
	assert.equal(result.models.length, 0);
	assert.equal(result.classifiers[0]?.id, "local/vendor/next-version");
	assert.equal(result.classifiers[0]?.baseUrl, `${origin}/local/v1`);
	assert.equal(result.classifiers[0]?.headers, undefined);
	assert.deepEqual(projectCatalog(origin, catalog([{ ...row, api: "future-api" }])).classifiers, []);
	for (const bad of [
		[row, row],
		[{ ...row, provider: "v1" }],
		[{ ...row, input: ["text", "image"] }],
		[{ ...row, request_path: "https://elsewhere.invalid/v1/systemone" }],
		[{ ...row, request_path: "/other/v1/systemone" }],
	]) {
		assert.throws(() => projectCatalog(origin, catalog(bad)));
	}
});

test("classifiers are not chat or persisted metadata and are withdrawn on failed refresh", async () => {
	const credential = { type: "api_key" as const, key: "eavs-synthetic-key", env: { EAVS_SERVER: origin } };
	let error: CatalogError | undefined;
	const provider = eavsProvider({
		fetchCatalog: async () => {
			if (error) throw error;
			return catalog([row]);
		},
	});
	const refresh = async () =>
		provider.refreshModels?.({
			credential,
			signal: new AbortController().signal,
			allowNetwork: true,
			publish: async ({ persist, update }) => {
				assert.ok(persist === undefined || persist === null || persist.models.length === 0);
				update?.();
				return true;
			},
		});
	await refresh();
	assert.equal(provider.getModels().length, 0);
	const known = provider.getAllModels?.()[0];
	assert.ok(known?.type === "classifier");
	const forged = await provider.classify?.(
		{ ...known, baseUrl: "https://other.invalid/local/v1" },
		{ state: "synthetic", questions: {} },
		{ apiKey: credential.key }
	);
	assert.equal(forged?.stopReason, "error");
	error = new CatalogError("transient");
	await assert.rejects(refresh);
	assert.equal(provider.getAllModels?.().length, 0);
	error = undefined;
	await refresh();
	assert.equal(provider.getAllModels?.().length, 1);
	error = new CatalogError("auth");
	await assert.rejects(refresh);
	assert.equal(provider.getAllModels?.().length, 0);
});
