import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, it } from "node:test";
import { EXTERNAL_JOB_PROVIDER_REGISTRY_KEY, registerExternalJobProvider } from "../../src/api/external-job-provider.ts";
import { serviceExternalJobBridgeRequests } from "../../src/runs/shared/external-job-bridge.ts";
import { resolveEffectiveAcceptance } from "../../src/runs/shared/acceptance.ts";
import { runSingleStepInner } from "../../src/runs/background/subagent-runner.ts";

// Archived failing request cca1afb8-1f1a-4edf-9a14-ad1b011d516b: an orchestrator
// dispatched one Spot run-spec path to experiment-spot-cpu and the provider
// rejected the task because the acceptance contract had been appended to it.
const ARCHIVED_MANIFEST = "experiments/ukmo-spatial-generalization-20261202/run-exposure-witness.yaml";
const PROVIDER = "archived-spot-fixture";

const tempDirs: string[] = [];

afterEach(() => {
	delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for(EXTERNAL_JOB_PROVIDER_REGISTRY_KEY)];
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "external-job-task-contract-"));
	tempDirs.push(dir);
	return dir;
}

/** The installed Spot provider's task contract: exactly one repository-relative path. */
function spotTaskFromPrompt(prompt: string): string {
	const marker = "\n<Task>\n";
	const index = prompt.lastIndexOf(marker);
	if (index < 0) throw new Error("Spot external-job prompt is missing the <Task> boundary.");
	const task = prompt.slice(index + marker.length).trim();
	if (!task || task.includes("\n") || task.includes("\0")) {
		throw new Error("Spot external-job task must be exactly one repository-relative manifest path.");
	}
	return task;
}

function serviceSpotProvider(state: { task?: string; error?: string }): void {
	registerExternalJobProvider({
		name: PROVIDER,
		start: (input) => {
			try {
				state.task = spotTaskFromPrompt(input.prompt);
			} catch (error) {
				state.error = error instanceof Error ? error.message : String(error);
				throw error;
			}
			return { providerJobId: "spot-fixture-1", state: "running" };
		},
		status: () => ({ providerJobId: "spot-fixture-1", state: "completed" }),
		reattach: () => ({ providerJobId: "spot-fixture-1", state: "completed" }),
		result: () => ({ providerJobId: "spot-fixture-1", state: "completed", output: "Spot execution spot-fixture-1: completed." }),
	});
}

async function runSpotStep(cwd: string, task: string) {
	const acceptance = resolveEffectiveAcceptance({ task, agentName: "experiment-spot-cpu", mode: "single" });
	assert.notEqual(acceptance.level, "none", "the archived request carried an acceptance contract");
	let done = false;
	const pending = runSingleStepInner({
		agent: "experiment-spot-cpu",
		task,
		context: "fresh",
		runner: { type: "external-job", provider: PROVIDER, options: { kind: "spot-cpu" } },
		effectiveAcceptance: acceptance,
		waitToolEnabled: false,
	}, {
		cwd,
		id: "archived-request-replay",
		flatIndex: 0,
		flatStepCount: 1,
		previousOutput: "",
		placeholder: "{previous}",
		outputFile: path.join(cwd, "output.log"),
		sessionEnabled: false,
	});
	pending.then(() => { done = true; }, () => { done = true; });
	while (!done) {
		serviceExternalJobBridgeRequests(cwd);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return pending;
}

it("delivers the archived Spot run-spec path to the provider unchanged", async () => {
	const cwd = tempDir();
	const provider = {};
	serviceSpotProvider(provider);

	const result = await runSpotStep(cwd, ARCHIVED_MANIFEST);

	assert.equal(provider.error, undefined, provider.error);
	assert.equal(provider.task, ARCHIVED_MANIFEST);
	assert.equal(result.exitCode, 0);
});

it("keeps the caller's acceptance criteria in the provider prompt's system section", async () => {
	const cwd = tempDir();
	let prompt = "";
	registerExternalJobProvider({
		name: PROVIDER,
		start: (input) => {
			prompt = input.prompt;
			return { providerJobId: "spot-fixture-1", state: "running" };
		},
		status: () => ({ providerJobId: "spot-fixture-1", state: "completed" }),
		reattach: () => ({ providerJobId: "spot-fixture-1", state: "completed" }),
		result: () => ({ providerJobId: "spot-fixture-1", state: "completed", output: "Spot execution spot-fixture-1: completed." }),
	});

	await runSpotStep(cwd, ARCHIVED_MANIFEST);

	const boundary = prompt.indexOf("\n<Task>\n");
	assert.ok(boundary > 0, "prompt keeps the <Task> boundary");
	assert.match(prompt.slice(0, boundary), /## Acceptance Contract/);
	assert.equal(prompt.slice(boundary + "\n<Task>\n".length), ARCHIVED_MANIFEST);
});

it("still rejects a task that is not exactly one manifest path", async () => {
	const cwd = tempDir();
	const provider = {};
	serviceSpotProvider(provider);

	const result = await runSpotStep(cwd, `${ARCHIVED_MANIFEST}\n${ARCHIVED_MANIFEST}`);

	assert.match(provider.error ?? "", /exactly one repository-relative manifest path/);
	assert.equal(result.exitCode, 1);
});
