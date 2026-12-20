/** Independent installation check. Deploy a copy outside pi-subagents so updates cannot remove it. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AGENT_HOME = path.join(os.homedir(), ".pi", "agent");
const LOCK_FILE = "pi-harness-lock.json";

// These are compatibility sentinels, not behavioral proofs. Behavioral tests
// must pass before an upgrade is promoted. An unexpected source swap fails
// separately, even if its public names happen to match.
const REQUIRED: readonly [string, readonly RegExp[]][] = [
	["src/extension/orchestration-mode.ts", [/registerCommand\("orchestrate"/, /registerFlag\("orchestrate"/, /capabilityCeiling/, /applyPolicy/]],
	["src/extension/index.ts", [/registerOrchestrationMode\(pi,\s*slashCommandsEnabled\)/, /orchestrationMode\.applyPolicy/, /registerClefDecisions\(pi\)/, /readEngineeringPolicy\(\)/]],
	["src/extension/clef-decisions.ts", [/name: "clef_decide"/]],
	["src/shared/engineering-policy.ts", [/ENGINEERING\.md/]],
	["src/workflows/workflow-resources.ts", [/name: "reviewed-implementation"/, /name: "evidence-qualification"/]],
	["src/agents/builtin-names.ts", [/"verifier"/]],
	["agents/verifier.md", [/name: verifier/, /acceptanceRole: read-only/]],
	// Local guarantees that earlier package replacements silently displaced.
	["src/agents/skills.ts", [/configured skill instructions were loaded from disk/, /<instructions><!\[CDATA\[/, /snapshotsByRegistration/, /skillExclusions/]],
	["src/runs/shared/model-resolution.ts", [/hasExplicitChildExtensions/, /childOwnedQualifiedModel/, /deferQualifiedModelToChild/]],
	["src/api/preflight.ts", [/deferQualifiedModelToChild: hasExplicitChildExtensions\(agent\)/]],
	["src/runs/shared/subagent-control.ts", [/currentTool === "bash" \|\| isToolTimeoutExempt/]],
];

function readJson(file: string): unknown {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

function sourcePath(source: string, agentDir: string): string | undefined {
	if (source.startsWith("npm:") || source.startsWith("git:")) return undefined;
	return path.resolve(agentDir, source);
}

function revision(directory: string): string | undefined {
	try {
		return execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], {
			encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch { return undefined; }
}

function trackedFilesClean(directory: string): boolean {
	try {
		const output = execFileSync("git", ["-C", directory, "status", "--porcelain", "--untracked-files=no"], {
			encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"],
		});
		return output.trim() === "";
	} catch { return false; }
}

export function verifyCandidate(directory: string): string[] {
	const errors: string[] = [];
	const packageFile = path.join(directory, "package.json");
	try {
		const pkg = readJson(packageFile) as { name?: string };
		if (pkg.name !== "pi-subagents") errors.push("Not a pi-subagents package: " + packageFile);
	} catch { errors.push("Missing or unreadable pi-subagents package: " + packageFile); }
	for (const [relative, patterns] of REQUIRED) {
		const file = path.join(directory, relative);
		let content: string;
		try { content = fs.readFileSync(file, "utf8"); }
		catch { errors.push("Missing required customization: " + relative); continue; }
		for (const pattern of patterns) if (!pattern.test(content)) errors.push("Missing required contract " + pattern + " in " + relative);
	}
	return errors;
}

export function verifyInstalled(agentDir = AGENT_HOME): string[] {
	const errors: string[] = [];
	let lock: { source?: string; commit?: string };
	let settings: { packages?: Array<string | { source?: string }> };
	try { lock = readJson(path.join(agentDir, LOCK_FILE)) as typeof lock; }
	catch { return ["Pi harness lock is missing or invalid: " + path.join(agentDir, LOCK_FILE)]; }
	try { settings = readJson(path.join(agentDir, "settings.json")) as typeof settings; }
	catch { return ["Pi settings are missing or invalid."]; }
	if (!lock.source || !lock.commit || !/^[0-9a-f]{40}$/.test(lock.commit)) return ["Pi harness lock has no valid source and full commit."];
	const sources = (settings.packages ?? []).map((item) => typeof item === "string" ? item : item.source ?? "")
		.filter((source) => source.includes("pi-subagents"));
	if (sources.length !== 1) errors.push("Expected exactly one pi-subagents package in Pi settings, found " + sources.length + ".");
	if (sources.length !== 1 || sources[0] !== lock.source) {
		errors.push("Installed pi-subagents source differs from the approved lock. Do not silently replace it during upgrades.");
	}
	const directory = sourcePath(lock.source, agentDir);
	if (!directory) return [...errors, "Approved pi-subagents source must be a local immutable checkout."];
	errors.push(...verifyCandidate(directory));
	const head = revision(directory);
	if (head !== lock.commit) errors.push("Pinned pi-subagents revision differs from the approved lock (expected " + lock.commit.slice(0, 12) + ", got " + (head?.slice(0, 12) ?? "none") + ").");
	if (!trackedFilesClean(directory)) errors.push("Pinned pi-subagents tracked files have changed or Git status is unavailable.");
	return errors;
}

/** Separate Pi extension: it survives replacing/removing the pi-subagents package. */
export default function registerHarnessIntegrity(pi: ExtensionAPI): void {
	let errors: string[] = [];
	pi.on("session_start", (_event, ctx) => {
		errors = verifyInstalled();
		if (errors.length === 0) return;
		const message = "Pi harness integrity failed: " + errors.join("; ");
		if (ctx.hasUI) ctx.ui.notify(message, "error");
		else console.error(message);
	});
	pi.on("session_tree", () => { errors = verifyInstalled(); });
	pi.on("before_agent_start", (event) => {
		if (errors.length > 0) event.systemPromptOptions.sections.pi_harness_integrity =
			"Pi harness integrity check failed. Explicit orchestration and custom workflow contracts cannot be assumed available. Report this instead of silently substituting a different workflow. " + errors.join("; ");
	});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const errors = process.argv[2] === "--candidate"
		? verifyCandidate(path.resolve(process.argv[3] || "."))
		: verifyInstalled(process.argv[2] === "--installed" && process.argv[3] ? path.resolve(process.argv[3]) : AGENT_HOME);
	if (errors.length) { for (const error of errors) console.error("FAIL: " + error); process.exitCode = 1; }
	else console.log("PASS: Pi harness contracts and installation identity verified.");
}
