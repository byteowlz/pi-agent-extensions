import { expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createSavedPicker } from "./picker-prompt";
import { uiFixture } from "./ui-fixture";
import { type SavedField, validPickerReply, validSavedField } from "./vault-picker";

const items: SavedField[] = [
	{ service: "github", key: "work", field: "token", revision: "a".repeat(64) },
	{ service: "vendor", key: "research", field: "password", revision: "b".repeat(64) },
];
function fixture(query = "", list = items) {
	return uiFixture((tui, theme, done, signal) => createSavedPicker(list, query, tui, theme, done, signal));
}

test("non-prefix fuzzy search selects metadata only, with focus and bounded native rows", () => {
	const f = fixture("gwt");
	f.component.focused = true;
	expect(f.component.focused).toBe(true);
	for (const width of [20, 80, 140])
		for (const line of f.component.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	expect(f.component.render(80).join("\n")).toContain("github/work");
	expect(f.component.render(80).join("\n")).not.toContain("vendor/research");
	f.component.handleInput("\r");
	expect(f.results).toEqual([items[0]]);
	f.component.dispose();
});
test("pasted Enter never confirms, and cancellation/expiry dispose one owned picker", () => {
	const f = fixture();
	f.component.handleInput("\x1b[200~gwt\x1b[201~\r");
	expect(f.results).toEqual([]);
	f.component.handleInput("\r");
	expect(f.results).toEqual([items[0]]);
	const cancelled = fixture();
	cancelled.controller.abort();
	cancelled.component.handleInput("\r");
	expect(cancelled.results).toEqual([null]);
	const escaped = fixture();
	escaped.component.handleInput("\x1b");
	expect(escaped.results).toEqual([null]);
});
test("no-match/empty states are useful and control/bidi names cannot alter terminal layout", () => {
	const empty = fixture("", []);
	expect(empty.component.render(80).join("\n")).toContain("No saved fields");
	empty.component.handleInput("\r");
	expect(empty.results).toEqual([]);
	empty.component.dispose();
	const f = fixture("zzzz");
	expect(f.component.render(80).join("\n")).toContain("No matching fields");
	f.component.dispose();
	const unsafe = fixture("", [{ ...items[0], key: "work\u202e" }]);
	expect(unsafe.component.render(80).join("\n")).not.toContain("\u202e");
	unsafe.component.dispose();
});
test("picker protocol is explicitly v2, strict value-free catalog, bounded and without duplicate refs", () => {
	expect(validPickerReply({ status: "ready", version: 2 })).toBe(true);
	expect(validPickerReply({ status: "ready", version: 1 })).toBe(false);
	expect(validPickerReply({ status: "catalog", items })).toBe(true);
	for (const reply of [
		{ status: "catalog", items: [items[0], items[0]] },
		{ status: "catalog", items: [{ ...items[0], value: "must-not-be-present" }] },
		{ status: "catalog", items: Array(1025).fill(items[0]) },
		{ status: "stored", revision: "a".repeat(64) },
	])
		expect(validPickerReply(reply)).toBe(false);
	expect(validSavedField({ ...items[0], revision: "A".repeat(64) })).toBe(false);
});
