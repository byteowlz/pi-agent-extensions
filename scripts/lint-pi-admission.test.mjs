import { test } from "bun:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { lintSource } from "./lint-pi-admission.mjs";

const inspect = (source) => lintSource(ts, "fixture.ts", source);

test("throws and promise rejections at each native admission boundary fail the lint", () => {
	assert.equal(
		inspect(`
		pi.on("before_agent_start", () => { throw Error("not admitted"); });
		pi.on("before_provider_request", () => Promise.reject(Error("not admitted")));
		pi.on("tool_call", () => { throw Error("not admitted"); });
	`).length,
		3
	);
});

test("uniquely resolved local callback/helper rethrows count", () => {
	assert.match(
		inspect(`
		function validate() { throw Error("not admitted"); }
		const providerDecision = async () => { validate(); };
		pi.on("before_provider_request", providerDecision);
	`)[0],
		/before_provider_request: call ctx\.abort/
	);
	assert.equal(
		inspect(`
		pi.on("before_provider_request", () => {
			try { validate(); } catch { throw Error("not admitted"); }
		});
	`).length,
		1
	);
});

test("caught validation errors, explicit blocks, and non-admission code are allowed", () => {
	assert.deepEqual(
		inspect(`
		function validate() { throw Error("not admitted"); }
		pi.on("before_agent_start", (event, ctx) => {
			try { validate(); } catch { ctx.abort(); return; }
		});
		pi.on("tool_call", () => {
			try { validate(); } catch { return { block: true }; }
		});
		pi.registerTool({ execute() { throw Error("stop tool side effect"); } });
		async function background() { throw Error("not an admission validator"); }
		pi.on("before_agent_start", () => { void background(); });
	`),
		[]
	);
	assert.equal(
		inspect(`
		function sync() { throw Error("not admitted"); }
		pi.on("before_agent_start", () => { void sync(); });
	`).length,
		1,
		"void does not detach synchronous throws"
	);
});
