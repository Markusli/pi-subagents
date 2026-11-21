import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveWorkflowResource } from "../../src/workflows/workflow-resources.ts";
import { runWorkflowScript } from "../../src/workflows/scripted-workflow.ts";
import { consumeWorkflowResourcePermit } from "../../src/shared/workflow-child-permit.ts";

test("reviewed implementation runs a writer and fresh reviewer, then accepts only a clean review", async () => {
	const resolved = resolveWorkflowResource("reviewed-implementation", { task: "Fix bounded issue", maxReviewRounds: 2 });
	assert.equal(resolved.ok, true);
	if (!resolved.ok) return;
	const consumed = consumeWorkflowResourcePermit(resolved.resource.permit, resolved.resource.script);
	assert.equal(typeof consumed, "object");
	const launches: Array<{ key: string; agent?: string }> = [];
	const result = await runWorkflowScript({
		script: resolved.resource.script,
		async launch(key, params) {
			launches.push({ key, agent: params.agent });
			if (key === "implement") return { key, ok: true, runId: "writer-1", output: "fixed", artifactPaths: [] };
			if (key === "review-1") return { key, ok: true, runId: "reviewer-1", output: "clean", structuredOutput: { verdict: "clean", findings: [] }, artifactPaths: [] };
			throw new Error("Unexpected workflow lane " + key);
		},
		async status(key) { return { key, ok: true, output: "complete", artifactPaths: [] }; },
	});
	assert.deepEqual(launches, [{ key: "implement", agent: "worker" }, { key: "review-1", agent: "reviewer" }]);
	assert.deepEqual(result.value, { verdict: "accepted", writerRunId: "writer-1", reviewerRunId: "reviewer-1", reviewRounds: 1 });
	assert.equal(resolveWorkflowResource("reviewed-implementation", { task: "Fix", maxReviewRounds: 10 }).ok, false);
});

test("evidence qualification requires fixed claims and isolates the verifier with source-state checks", async () => {
	const resolved = resolveWorkflowResource("evidence-qualification", { contract: "Preserve data identity", claims: [{ id: "identity", claim: "IDs preserved" }] });
	assert.equal(resolved.ok, true);
	if (!resolved.ok) return;
	const hostCalls: string[] = [];
	const children: Array<{ agent: string; worktree?: boolean }> = [];
	const result = await runWorkflowScript({
		script: resolved.resource.script,
		async host(key) {
			hostCalls.push(key);
			return { key, kind: "command", ok: true, state: "passed", exitCode: 0, stdout: "same\n", stderr: "", outputPath: "state.txt", durationMs: 1 };
		},
		async launch(key, params) {
			children.push({ agent: params.agent, worktree: params.worktree });
			return { key, ok: true, runId: "verifier-1", output: "verified", structuredOutput: { findings: [{ id: "identity", status: "verified", evidence: ["independent check passed"] }], residualRisks: [] }, artifactPaths: [] };
		},
		async status(key) { return { key, ok: true, output: "complete", artifactPaths: [] }; },
	});
	assert.deepEqual(children, [{ agent: "verifier", worktree: true }]);
	assert.deepEqual(hostCalls, ["source-state-before", "source-state-after"]);
	assert.equal((result.value as { verdict: string }).verdict, "qualified");
	assert.equal(resolveWorkflowResource("evidence-qualification", { contract: "Fix", claims: [{ id: "a", claim: "A" }, { id: "a", claim: "B" }] }).ok, false);
});
