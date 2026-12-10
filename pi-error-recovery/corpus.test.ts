import { expect, test } from "bun:test";
import { classifierRequest, prepareCorpus, sanitizeError, templateKey } from "./corpus.js";

test("validation input echoes never enter the retained description", () => {
	const raw =
		'422 {"error":{"type":"invalid_request","message":"Invalid content","details":[{"msg":"Expected a string","input":{"messages":[{"content":"PRIVATE TRANSCRIPT"}]}}]}}';
	expect(sanitizeError(raw)).toBe("invalid_request; Invalid content; Expected a string");
	expect(sanitizeError(raw)).not.toContain("PRIVATE TRANSCRIPT");
});
test("error text is redacted and bounded before inference", () => {
	const text = sanitizeError(
		"Bearer secret-authorization api_key=secret-password sk-abc123 eavs-secret123 https://private.example/token /home/user/project/file user@example.com req_abcdefgh"
	);
	for (const secret of [
		"secret-authorization",
		"secret-password",
		"sk-abc123",
		"eavs-secret123",
		"private.example",
		"/home/user",
		"user@example.com",
		"req_abcdefgh",
	])
		expect(text).not.toContain(secret);
	expect(sanitizeError("x".repeat(5000))).toHaveLength(2048);
});
test("dedupe retains counts and hashed source membership; reset variants share a split template", () => {
	const rows = prepareCorpus([
		{
			id: "a",
			text: '500 {"error":{"message":"Overloaded"},"request_id":"first"}',
			count: 3,
			providers: ["p"],
			sessions: ["s1"],
		},
		{
			id: "b",
			text: '500 {"error":{"message":"Overloaded"},"request_id":"second"}',
			count: 2,
			providers: ["p"],
			sessions: ["s2"],
		},
	]);
	expect(rows).toHaveLength(1);
	expect(rows[0].count).toBe(5);
	expect(rows[0].sessions).toEqual(["s1", "s2"]);
	expect(rows[0].label).toBeNull();
	expect(templateKey("limit resets at 12:30:00 PM")).toBe(templateKey("limit resets at 11:20:00 PM"));
});
test("classifier receives error data and a closed category set, never a proposed action", () => {
	const wire = classifierRequest("unsupported reasoning_effort", "fixture/d3");
	expect(wire).toHaveProperty("questions.kind.type", "choice");
	expect(JSON.stringify(wire)).not.toContain("execute");
});
