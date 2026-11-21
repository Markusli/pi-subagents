import { randomUUID } from "node:crypto";
import { stableJsonDigest } from "../shared/launch-contract.ts";
import {
	createWorkflowResourcePermit,
	type WorkflowResourceHostAuthority,
	type WorkflowResourcePermit,
} from "../shared/workflow-child-permit.ts";
import type { WorkflowResourceProvenance } from "../shared/types.ts";
import { buildStructuredWorkflowScript, isPlainRecord, unsupportedChildFieldAdvice } from "./structured-workflow-scripts.ts";

const RESOURCE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const MAX_ARGS_BYTES = 16 * 1024;
export const MAX_ARGS_FIELDS = 16;
export const MAX_ARGS_ITEMS = 64;
export const MAX_ARGS_DEPTH = 8;
const MAX_STRING_BYTES = 16 * 1024;

export interface ResolvedWorkflowResource {
	script: string;
	permit: WorkflowResourcePermit;
	provenance: WorkflowResourceProvenance;
}

export type WorkflowResourceResolution =
	| { ok: true; resource: ResolvedWorkflowResource }
	| { ok: false; error: string };

export interface WorkflowResourceDefinition {
	name: string;
	version: number;
	/** Trusted synchronous validation/expansion. The extension owns semantic command binding. */
	resolve: (args: Readonly<Record<string, unknown>>) => { script: string; hostCommands?: readonly WorkflowResourceHostAuthority[] } | { error: string };
}

export interface WorkflowResourceRegistration {
	dispose(): void;
}

export interface RegisterWorkflowResourceInput {
	sessionId: string;
	definition: WorkflowResourceDefinition;
}

interface WorkflowResourceRegistry {
	version: 1;
	bySession: Map<string, Map<string, WorkflowResourceDefinition>>;
}

function registry(): WorkflowResourceRegistry {
	const key = Symbol.for("pi-subagents.workflow-resources.v1");
	const globalObject = globalThis as Record<PropertyKey, unknown>;
	const existing = globalObject[key];
	if (existing === undefined) {
		const created: WorkflowResourceRegistry = { version: 1, bySession: new Map() };
		globalObject[key] = created;
		return created;
	}
	if (!isPlainRecord(existing) || existing.version !== 1 || !(existing.bySession instanceof Map)) throw new Error("Malformed or unsupported workflow resource registry.");
	return existing as unknown as WorkflowResourceRegistry;
}

/** Session ID scopes lookup, not authentication. Dispose on session_shutdown; issued permits remain valid. */
export function registerWorkflowResource(input: RegisterWorkflowResourceInput): WorkflowResourceRegistration {
	if (!isPlainRecord(input) || Object.keys(input).some((key) => key !== "sessionId" && key !== "definition")) throw new Error("Workflow registration requires only sessionId and definition.");
	const { sessionId, definition } = input;
	if (typeof sessionId !== "string" || !sessionId || sessionId.trim() !== sessionId || sessionId.length > 256 || sessionId.includes("\0")) throw new Error("Workflow registration requires a non-empty trimmed sessionId of at most 256 characters without NUL.");
	if (!isPlainRecord(definition) || Object.keys(definition).some((key) => !["name", "version", "resolve"].includes(key))) throw new Error("Workflow definition requires only name, version and resolve.");
	const { name, version, resolve } = definition;
	if (typeof name !== "string" || !RESOURCE_NAME_PATTERN.test(name)) throw new Error("Workflow definition requires a safe resource name.");
	if (!Number.isSafeInteger(version) || version < 1) throw new Error("Workflow definition version must be a positive safe integer.");
	if (typeof resolve !== "function") throw new Error("Workflow definition requires a synchronous resolve function.");
	if (findWorkflowResource(name) || STRUCTURED_WORKFLOW_RESOURCE_NAMES.includes(name)) throw new Error(`Workflow resource '${name}' is a protected builtin.`);
	const current = registry();
	const bucket = current.bySession.get(sessionId) ?? new Map<string, WorkflowResourceDefinition>();
	if (!(bucket instanceof Map)) throw new Error("Malformed workflow resource session registry.");
	if (bucket.has(name)) throw new Error(`Workflow resource '${name}' is already registered in this session; dispose it first.`);
	const snapshot = Object.freeze({ name, version, resolve });
	bucket.set(name, snapshot);
	current.bySession.set(sessionId, bucket);
	let disposed = false;
	return {
		dispose() {
			if (disposed) return;
			disposed = true;
			if (bucket.get(name) === snapshot) bucket.delete(name);
			if (bucket.size === 0 && current.bySession.get(sessionId) === bucket) current.bySession.delete(sessionId);
		},
	};
}

function jsonByteLength(value: unknown): number {
	try {
		const encoded = JSON.stringify(value);
		if (encoded === undefined) throw new Error("must contain JSON data");
		return Buffer.byteLength(encoded, "utf8");
	} catch (error) {
		throw new Error(`must contain plain JSON data: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function validatePlainJson(value: unknown, path: string, depth = 0): void {
	if (depth > MAX_ARGS_DEPTH) throw new Error(`${path} is too deeply nested.`);
	if (value === null || typeof value === "boolean") return;
	if (typeof value === "string") {
		if (!value.trim()) throw new Error(`${path} must not be empty.`);
		if (Buffer.byteLength(value, "utf8") > MAX_STRING_BYTES) throw new Error(`${path} exceeds ${MAX_STRING_BYTES} bytes.`);
		return;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`${path} must be finite.`);
		return;
	}
	if (Array.isArray(value)) {
		if (value.length > MAX_ARGS_ITEMS) throw new Error(`${path} contains too many items.`);
		for (const [index, entry] of value.entries()) validatePlainJson(entry, `${path}[${index}]`, depth + 1);
		return;
	}
	if (!isPlainRecord(value)) throw new Error(`${path} must contain plain JSON data.`);
	if (Object.keys(value).length > MAX_ARGS_FIELDS) throw new Error(`${path} contains too many fields.`);
	for (const [key, entry] of Object.entries(value)) {
		if (!key.trim()) throw new Error(`${path} contains an empty field name.`);
		validatePlainJson(entry, `${path}.${key}`, depth + 1);
	}
}

export function normalizeWorkflowArgs(value: unknown): { args: Record<string, unknown> } | { error: string } {
	if (value === undefined) return { args: {} };
	if (!isPlainRecord(value)) return { error: "workflow args must be a plain JSON object." };
	try {
		validatePlainJson(value, "workflow args");
		if (jsonByteLength(value) > MAX_ARGS_BYTES) return { error: `workflow args exceed ${MAX_ARGS_BYTES} bytes.` };
		return { args: JSON.parse(JSON.stringify(value)) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

export function deepFreezeWorkflowArgs<T extends Record<string, unknown>>(args: T): Readonly<T> {
	deepFreezeWorkflowValue(args);
	return args;
}

function deepFreezeWorkflowValue(value: unknown): void {
	if (!Array.isArray(value) && !isPlainRecord(value)) return;
	for (const entry of Object.values(value)) deepFreezeWorkflowValue(entry);
	Object.freeze(value);
}

function resolveRunCi(args: Readonly<Record<string, unknown>>): ReturnType<WorkflowResourceDefinition["resolve"]> {
	const allowed = new Set(["command", "timeoutMs"]);
	const unsupported = Object.keys(args).filter((key) => !allowed.has(key));
	if (unsupported.length > 0) return { error: `workflow 'run-ci' args contain unsupported fields: ${unsupported.join(", ")}.` };
	const command = args.command === undefined ? "npm test" : args.command;
	if (command !== "npm test" && command !== "npm run typecheck") return { error: "workflow 'run-ci' args.command must be 'npm test' or 'npm run typecheck'." };
	const timeoutMs = args.timeoutMs === undefined ? 120_000 : args.timeoutMs;
	if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 86_400_000) return { error: "workflow 'run-ci' args.timeoutMs must be an integer from 1 to 86400000." };
	const params = { kind: "command", command, timeoutMs, role: "ci" };
	return {
		script: `return await runs.host("ci", ${JSON.stringify(params)});`,
		hostCommands: [{ key: "ci", command }],
	};
}

function resolveParallel(args: Readonly<Record<string, unknown>>): ReturnType<WorkflowResourceDefinition["resolve"]> {
	const unsupported = Object.keys(args).filter((key) => key !== "tasks");
	if (unsupported.length > 0) return { error: `workflow 'parallel' args contain unsupported fields: ${unsupported.join(", ")}. Pass args.tasks: [{ agent, task, cwd?, model? }, ...]. ${unsupportedChildFieldAdvice(unsupported, true)}` };
	try {
		return { script: buildStructuredWorkflowScript("tasks", args.tasks, undefined, true) };
	} catch (error) {
		return { error: `workflow 'parallel' args.${error instanceof Error ? error.message : String(error)}` };
	}
}

function resolveReview(args: Readonly<Record<string, unknown>>): ReturnType<WorkflowResourceDefinition["resolve"]> {
	const unsupported = Object.keys(args).filter((key) => key !== "task");
	if (unsupported.length > 0) return { error: `workflow 'review' args contain unsupported fields: ${unsupported.join(", ")}.` };
	const task = args.task;
	if (typeof task !== "string" || !task.trim()) return { error: "workflow 'review' requires a non-empty string args.task." };
	return {
		script: `return (await runs.run("review", { agent: "reviewer", task: ${JSON.stringify(task.trim())} })).output;`,
	};
}

function resolveReviewedImplementation(args: Readonly<Record<string, unknown>>): ReturnType<WorkflowResourceDefinition["resolve"]> {
	const allowed = new Set(["task", "skill", "maxReviewRounds"]);
	const unsupported = Object.keys(args).filter((key) => !allowed.has(key));
	if (unsupported.length > 0) return { error: `workflow 'reviewed-implementation' args contain unsupported fields: ${unsupported.join(", ")}.` };
	const task = args.task;
	const skill = args.skill;
	const maxReviewRounds = args.maxReviewRounds ?? 2;
	if (typeof task !== "string" || !task.trim()) return { error: "workflow 'reviewed-implementation' requires a non-empty string args.task." };
	if (skill !== undefined && (typeof skill !== "string" || !skill.trim())) return { error: "workflow 'reviewed-implementation' args.skill must be a non-empty string when provided." };
	if (!Number.isInteger(maxReviewRounds) || (maxReviewRounds as number) < 1 || (maxReviewRounds as number) > 3) return { error: "workflow 'reviewed-implementation' args.maxReviewRounds must be an integer from 1 to 3." };
	const reviewRounds = maxReviewRounds as number;
	const reviewSchema = {
		type: "object",
		properties: {
			verdict: { type: "string", enum: ["clean", "blockers"] },
			findings: { type: "array", items: { type: "string" }, maxItems: 32 },
		},
		required: ["verdict", "findings"],
		additionalProperties: false,
	};
	const writerParams = {
		agent: "worker",
		task: task.trim(),
		...(typeof skill === "string" ? { skill: skill.trim() } : {}),
	};
	const script = `
let writer = await runs.run("implement", ${JSON.stringify(writerParams)});
for (let round = 1; round <= ${reviewRounds}; round += 1) {
  const review = await runs.run("review-" + round, {
    agent: "reviewer",
    acceptance: false,
    task: "Fresh independent review of the current working-tree diff against the operator-approved implementation contract below. The contract's explicit constraints are authoritative: do not require a prohibited change merely to improve evidence. Use the current writer evidence when judging whether a contract is already proven; if more evidence is materially required, request the smallest in-scope verification that can establish it.\\n\\nImplementation contract:\\n" + ${JSON.stringify(task.trim())} + "\\n\\nCurrent writer evidence:\\n" + (writer.output || "<no writer evidence>") + "\\n\\nInspect the actual changed files and relevant contracts. Return verdict=clean only when there are no concrete actionable correctness, regression, test, or unnecessary-complexity findings caused or exposed by this diff. Return verdict=blockers with concise in-scope findings otherwise. Do not edit files or delegate.",
    outputSchema: ${JSON.stringify(reviewSchema)}
  });
  if (review.structuredOutput.verdict === "clean") {
    if (typeof state !== "undefined") state.set("nextReadyAction", "Continue the mission after accepted implementation through its remaining delivery and verification work.");
    return { verdict: "accepted", writerRunId: writer.runId, reviewerRunId: review.runId, reviewRounds: round };
  }
  if (round === ${reviewRounds}) throw new Error("Independent review still has blockers after the configured review-round cap.");
  if (!writer.runId) throw new Error("Implementation worker did not return a resumable run id for repair.");
  writer = await runs.run("repair-" + round, {
    resume: writer.runId,
    task: "Address only these independent review findings while preserving every explicit constraint in the original implementation contract. Do not widen scope or violate a prohibited-change constraint. When a finding is fundamentally an evidence gap, prefer the smallest in-scope non-mutating verification that proves the existing behavior. Return the concrete fixes and/or verification evidence for the next fresh reviewer.\\n\\nOriginal implementation contract:\\n" + ${JSON.stringify(task.trim())} + "\\n\\nReview findings:\\n" + review.structuredOutput.findings.join("\\n")
  });
}
throw new Error("Reviewed implementation did not settle.");`;
	return { script };
}

function resolveEvidenceQualification(args: Readonly<Record<string, unknown>>): ReturnType<WorkflowResourceDefinition["resolve"]> {
	const allowed = new Set(["contract", "claims", "skill"]);
	const unsupported = Object.keys(args).filter((key) => !allowed.has(key));
	if (unsupported.length > 0) return { error: `workflow 'evidence-qualification' args contain unsupported fields: ${unsupported.join(", ")}.` };
	const contract = args.contract;
	if (typeof contract !== "string" || !contract.trim()) return { error: "workflow 'evidence-qualification' requires a non-empty string args.contract." };
	const claims = args.claims;
	if (!Array.isArray(claims) || claims.length === 0) return { error: "workflow 'evidence-qualification' requires a non-empty array args.claims." };
	const ids: string[] = [];
	const normalizedClaims: Array<{ id: string; claim: string }> = [];
	for (const [index, entry] of claims.entries()) {
		if (!isPlainRecord(entry) || Object.keys(entry).some((key) => key !== "id" && key !== "claim")) {
			return { error: `workflow 'evidence-qualification' args.claims[${index}] must be a plain object with only id and claim.` };
		}
		const id = entry.id;
		const claim = entry.claim;
		if (typeof id !== "string" || !id.trim()) return { error: `workflow 'evidence-qualification' args.claims[${index}].id must be a non-empty string.` };
		if (typeof claim !== "string" || !claim.trim()) return { error: `workflow 'evidence-qualification' args.claims[${index}].claim must be a non-empty string.` };
		const trimmedId = id.trim();
		if (ids.includes(trimmedId)) return { error: `workflow 'evidence-qualification' args.claims contains duplicate id '${trimmedId}'.` };
		ids.push(trimmedId);
		normalizedClaims.push({ id: trimmedId, claim: claim.trim() });
	}
	const skill = args.skill;
	if (skill !== undefined && (typeof skill !== "string" || !skill.trim())) return { error: "workflow 'evidence-qualification' args.skill must be a non-empty string when provided." };
	const outputSchema = {
		type: "object",
		properties: {
			findings: {
				type: "array",
				minItems: ids.length,
				maxItems: ids.length,
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						status: { type: "string", enum: ["verified", "contradicted", "unverified"] },
						evidence: { type: "array", items: { type: "string" }, minItems: 1 },
					},
					required: ["id", "status", "evidence"],
					additionalProperties: false,
				},
			},
			residualRisks: { type: "array", items: { type: "string" } },
		},
		required: ["findings", "residualRisks"],
		additionalProperties: false,
	};
	const skillParam = typeof skill === "string" ? `,\n  skill: ${JSON.stringify(skill.trim())}` : "";
	const sourceStateCommand = 'git rev-parse HEAD && git status --porcelain -- ":/" ":(exclude).pi/subagents"';
	const task = [
		"Qualify every claim in the supplied fixed qualification contract using executable or local evidence.",
		"For each claim, decompose it, run independent positive checks plus targeted negative and falsification probes, and prefer independent formulations or synthetic cases. Treat existing tests as evidence to challenge, not an oracle. Use mutation or metamorphic probes when useful. Never repair or modify the subject source or evidence; use disposable temporary paths for probes. Report contradicted or unverified instead of guessing. Do not contact a supervisor.",
		"Return exactly one finding per supplied claim with id, a status of verified, contradicted, or unverified, and non-empty evidence strings, plus residualRisks.",
		"",
		"Qualification contract:",
		contract.trim(),
		"",
		"Claims:",
		JSON.stringify(normalizedClaims),
	].join("\n");
	const script = `
const sourceBefore = await runs.host("source-state-before", { kind: "command", command: ${JSON.stringify(sourceStateCommand)}, timeoutMs: 10000 });
if (!sourceBefore.ok || sourceBefore.state !== "passed") throw new Error("Unable to capture source checkout state before verification.");
const verifier = await runs.run("verifier", {
  agent: "verifier",
  context: "fresh",
  worktree: true,
  acceptance: false,
  outputSchema: ${JSON.stringify(outputSchema)},
  task: ${JSON.stringify(task)}${skillParam}
});
const sourceAfter = await runs.host("source-state-after", { kind: "command", command: ${JSON.stringify(sourceStateCommand)}, timeoutMs: 10000 });
if (!sourceAfter.ok || sourceAfter.state !== "passed") throw new Error("Unable to capture source checkout state after verification.");
if (sourceAfter.stdout !== sourceBefore.stdout) throw new Error("Source checkout changed during evidence qualification; qualification rejected.");
if (!verifier.ok || verifier.structuredOutput === undefined || verifier.structuredOutput === null || typeof verifier.structuredOutput !== "object" || Array.isArray(verifier.structuredOutput)) {
  throw new Error("Verifier did not return structured qualification output.");
}
const expectedIds = ${JSON.stringify(ids)};
const findings = verifier.structuredOutput.findings;
const residualRisks = verifier.structuredOutput.residualRisks;
if (!Array.isArray(findings)) throw new Error("Verifier structured output is missing a findings array.");
if (!Array.isArray(residualRisks) || residualRisks.some((risk) => typeof risk !== "string")) throw new Error("Verifier structured output has an invalid residualRisks array.");
const byId = new Map();
for (const finding of findings) {
  if (!finding || typeof finding !== "object" || Array.isArray(finding)) throw new Error("Verifier finding is not an object.");
  if (typeof finding.id !== "string" || !expectedIds.includes(finding.id)) throw new Error("Verifier finding has an unexpected or missing id: " + String(finding.id));
  if (byId.has(finding.id)) throw new Error("Verifier returned duplicate findings for id: " + finding.id);
  if (finding.status !== "verified" && finding.status !== "contradicted" && finding.status !== "unverified") throw new Error("Verifier finding has an invalid status for id: " + finding.id);
  if (!Array.isArray(finding.evidence) || finding.evidence.length === 0 || finding.evidence.some((entry) => typeof entry !== "string" || !entry.trim())) throw new Error("Verifier finding has no evidence for id: " + finding.id);
  byId.set(finding.id, { id: finding.id, status: finding.status, evidence: finding.evidence });
}
if (byId.size !== expectedIds.length) throw new Error("Verifier findings do not cover every claim exactly once.");
const orderedFindings = expectedIds.map((id) => byId.get(id));
const verdict = orderedFindings.every((finding) => finding.status === "verified") ? "qualified" : "not-qualified";
return { verdict, findings: orderedFindings, residualRisks, verifierRunId: verifier.runId };
`;
	return { script, hostCommands: [
		{ key: "source-state-before", command: sourceStateCommand },
		{ key: "source-state-after", command: sourceStateCommand },
	] };
}

const WORKFLOW_RESOURCES: readonly WorkflowResourceDefinition[] = [
	{ name: "review", version: 1, resolve: resolveReview },
	{ name: "run-ci", version: 1, resolve: resolveRunCi },
	{ name: "parallel", version: 1, resolve: resolveParallel },
	{ name: "reviewed-implementation", version: 1, resolve: resolveReviewedImplementation },
	{ name: "evidence-qualification", version: 1, resolve: resolveEvidenceQualification },
];

function findWorkflowResource(name: string): WorkflowResourceDefinition | undefined {
	return WORKFLOW_RESOURCES.find((resource) => resource.name === name);
}

function listWorkflowResourceNames(): string[] {
	return WORKFLOW_RESOURCES.map((resource) => resource.name);
}

/** Internal resources for the data-only tasks/chain inputs: reserved against registration, never resolvable or listed by name. */
const STRUCTURED_WORKFLOW_RESOURCE_NAMES: readonly string[] = ["tasks", "chain"];
const STRUCTURED_WORKFLOW_RESOURCE_VERSION = 1;

/**
 * Expand data-only `tasks` or `chain` input into a package-owned workflow script with a one-use permit.
 * Only the executor calls this, after its own feature and input checks; public named lookup cannot reach it.
 */
export function resolveStructuredWorkflowResource(input: { kind: "tasks" | "chain"; steps: unknown; task?: unknown }): WorkflowResourceResolution {
	try {
		if (!isPlainRecord(input) || (input.kind !== "tasks" && input.kind !== "chain")) return { ok: false, error: "Structured workflow kind must be 'tasks' or 'chain'." };
		const { kind, steps, task } = input;
		if (!Array.isArray(steps) || steps.length === 0) return { ok: false, error: `${kind} must be a non-empty array.` };
		validatePlainJson(steps, kind);
		if (task !== undefined) {
			if (typeof task !== "string" || !task.trim()) return { ok: false, error: "task must be a non-empty string when provided." };
			validatePlainJson(task, "task");
		}
		if (jsonByteLength({ [kind]: steps, task }) > MAX_ARGS_BYTES) return { ok: false, error: `${kind} input exceeds ${MAX_ARGS_BYTES} bytes.` };
		const script = buildStructuredWorkflowScript(kind, JSON.parse(JSON.stringify(steps)), task, false);
		return { ok: true, resource: issueWorkflowResource(kind, STRUCTURED_WORKFLOW_RESOURCE_VERSION, script) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message.slice(0, 4096) : "Structured workflow resolution failed." };
	}
}

/** Resolve only extension-owned resources so policy can distinguish them from raw scripts; caller-provided script text is never consulted. */
export function resolveWorkflowResource(nameValue: unknown, argsValue?: unknown, sessionId?: string): WorkflowResourceResolution {
	try {
		const result = resolveResource(nameValue, argsValue, sessionId);
		return result.ok ? result : { ok: false, error: result.error.slice(0, 4096) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message.slice(0, 4096) : "Workflow resource resolution failed." };
	}
}

function resolveResource(nameValue: unknown, argsValue?: unknown, sessionId?: string): WorkflowResourceResolution {
	if (typeof nameValue !== "string" || !nameValue.trim()) return { ok: false, error: "workflow must be a non-empty resource name." };
	const name = nameValue.trim();
	if (!RESOURCE_NAME_PATTERN.test(name)) return { ok: false, error: "workflow must use a safe resource name." };
	const resource = findWorkflowResource(name) ?? (sessionId ? registry().bySession.get(sessionId)?.get(name) : undefined);
	if (!resource) return { ok: false, error: `Unknown workflow resource '${name}'. Available resources: ${listWorkflowResourceNames().join(", ")}.` };
	const normalizedArgs = normalizeWorkflowArgs(argsValue);
	if ("error" in normalizedArgs) return { ok: false, error: normalizedArgs.error };
	const resolved = resource.resolve(normalizedArgs.args);
	if (resolved && typeof (resolved as unknown as { then?: unknown }).then === "function") {
		void Promise.resolve(resolved).catch(() => {});
		throw new Error("Workflow resource resolve must be synchronous.");
	}
	if (!isPlainRecord(resolved)) throw new Error("Workflow resource resolve must return an expansion or error object.");
	if ("error" in resolved) {
		if (Object.keys(resolved).some((key) => key !== "error") || typeof resolved.error !== "string" || !resolved.error.trim()) throw new Error("Workflow resource returned an invalid error.");
		return { ok: false, error: resolved.error };
	}
	const { script, hostCommands } = resolved;
	if (Object.keys(resolved).some((key) => key !== "script" && key !== "hostCommands") || typeof script !== "string" || !script.trim()) throw new Error("Workflow resource returned an invalid expansion.");
	return { ok: true, resource: issueWorkflowResource(resource.name, resource.version, script, hostCommands) };
}

function issueWorkflowResource(name: string, version: number, script: string, hostCommands?: readonly WorkflowResourceHostAuthority[]): ResolvedWorkflowResource {
	const resourceId = randomUUID();
	const permit = createWorkflowResourcePermit({
		resourceName: name,
		resourceVersion: version,
		resourceId,
		scriptDigest: stableJsonDigest(script),
		authority: { host: hostCommands },
	});
	const provenance: WorkflowResourceProvenance = Object.freeze({
		kind: "workflow",
		name,
		version,
		invocation: "named",
		expansion: "resolved",
		id: resourceId,
	});
	return { script, permit, provenance };
}
