// Pi catches extension hook exceptions and keeps going. A provider denial needs
// ctx.abort(); a tool denial needs { block: true }. This is a structural lint,
// not a proof that a validator, runtime, or third-party extension is fail-closed.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const HOOKS = new Set(["before_agent_start", "before_provider_request", "tool_call"]);
const SOURCE = /\.[cm]?[jt]sx?$/u;
const EXCLUDED = /(^|\/)(?:archive|fixtures?|node_modules|tests?|vendor)(\/|$)|\.(?:test|spec|d)\.[cm]?[jt]sx?$/iu;

export function lintSource(ts, file, source) {
	const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	const bindings = new Map();
	const hooks = [];

	function collect(node) {
		if (ts.isFunctionDeclaration(node) && node.name && node.body) add(node.name.text, node);
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isFunctionLike(node.initializer))
			add(node.name.text, node.initializer);
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "on") {
			const [name, callback] = node.arguments;
			if (name && ts.isStringLiteralLike(name) && HOOKS.has(name.text) && callback) hooks.push([name.text, callback]);
		}
		ts.forEachChild(node, collect);
	}

	function add(name, declaration) {
		const entries = bindings.get(name) ?? [];
		entries.push(declaration);
		bindings.set(name, entries);
	}

	function functionOf(candidate) {
		let expression = candidate;
		while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
		if (ts.isFunctionLike(expression)) return expression;
		if (!ts.isIdentifier(expression)) return undefined;
		const choices = bindings.get(expression.text);
		// Ambiguous or imported call targets are not an interprocedural proof.
		return choices?.length === 1 ? choices[0] : undefined;
	}

	function promiseRejection(node) {
		if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
		const { expression, name } = node.expression;
		return ts.isIdentifier(expression) && expression.text === "Promise" && name.text === "reject";
	}

	collect(ast);
	const findings = [];
	for (const [hook, registered] of hooks) {
		const root = functionOf(registered)?.body;
		if (!root) continue;
		const inspected = new Set([root]);
		const reported = new Set();
		function report(node) {
			if (reported.has(node)) return;
			reported.add(node);
			const loc = ast.getLineAndCharacterOfPosition(node.getStart(ast));
			const remedy = hook === "tool_call" ? "return { block: true }" : "call ctx.abort() and return";
			findings.push(
				`${file}:${loc.line + 1}:${loc.character + 1}: ${hook}: ${remedy}; Pi catches exceptions and this is not a denial`
			);
		}
		function inspectCallee(call) {
			const fn = functionOf(call.expression);
			if (!fn?.body || inspected.has(fn.body)) return;
			// A deliberately detached async rejection is not the return or
			// exception of this hook. Inspect its argument expressions below.
			if (ts.isVoidExpression(call.parent) && fn.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword)) return;
			inspected.add(fn.body);
			inspect(fn.body);
		}
		function inspect(node) {
			if (ts.isFunctionLike(node)) return;
			if (ts.isTryStatement(node) && node.catchClause) {
				// Errors in the try body are translated by local code, not Pi.
				// A throw/rejection in the catch or finally still escapes.
				inspect(node.catchClause.block);
				if (node.finallyBlock) inspect(node.finallyBlock);
				return;
			}
			if (ts.isThrowStatement(node) || promiseRejection(node)) report(node);
			if (ts.isCallExpression(node)) inspectCallee(node);
			ts.forEachChild(node, inspect);
		}
		inspect(root);
	}
	return findings;
}

function main(cwd, args) {
	const ts = createRequire(resolve(cwd, "package.json"))("typescript");
	const root = args.shift() ?? cwd;
	const files = execFileSync("git", ["-C", root, "ls-files", "-z", "--", ...(args.length ? args : ["."])], { encoding: "utf8" })
		.split("\0")
		.filter((file) => SOURCE.test(file) && !EXCLUDED.test(file));
	const findings = files.flatMap((file) => lintSource(ts, file, readFileSync(resolve(root, file), "utf8")));
	if (findings.length) {
		for (const finding of findings) console.error(finding);
		return 1;
	}
	console.log(`Pi admission hook lint: checked ${files.length} files`);
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
	process.exitCode = main(process.cwd(), process.argv.slice(2));
