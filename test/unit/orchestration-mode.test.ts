import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerOrchestrationMode } from "../../src/extension/orchestration-mode.ts";
import { clearAgentDiscoveryCache, discoverAgents } from "../../src/agents/agents.ts";

function harness() {
	const events = new Map<string, (...args: any[]) => unknown>();
	const commands = new Map<string, (args: string, ctx: any) => unknown>();
	const branch: any[] = [];
	let activeTools = ["read", "subagents_enable"];
	const ctx = {
		cwd: process.cwd(),
		ui: { notify: () => undefined },
		sessionManager: { getBranch: () => branch },
	};
	const pi = {
		getAllTools: () => ["read", "subagents_enable", "subagent", "subagent_supervisor", "contact_supervisor", "bg_wait"].map((name) => ({ name })),
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => { activeTools = names; },
		registerFlag: () => undefined,
		getFlag: () => false,
		registerCommand: (name: string, config: { handler: (args: string, ctx: any) => unknown }) => commands.set(name, config.handler),
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
		on: (name: string, cb: (...args: any[]) => unknown) => events.set(name, cb),
	};
	const mode = registerOrchestrationMode(pi as never);
	return { mode, events, commands, branch, ctx, get activeTools() { return [...activeTools]; } };
}

test("orchestration is explicit, branch-local, and appends instructions without rewriting the cacheable prompt", async () => {
	const h = harness();
	const event = { systemPrompt: "unchanged", systemPromptOptions: { sections: {} as Record<string, string> } };
	h.events.get("session_start")?.({}, h.ctx);
	h.events.get("before_agent_start")?.(event, h.ctx);
	assert.deepEqual(event.systemPromptOptions.sections, {});
	await h.commands.get("orchestrate")?.("on", h.ctx);
	h.events.get("before_agent_start")?.(event, h.ctx);
	assert.equal(event.systemPrompt, "unchanged");
	assert.match(event.systemPromptOptions.sections.pi_orchestration_mode, /<orchestration_mode>/);
	assert.ok(h.activeTools.includes("subagent"));
	assert.equal(h.mode.isEnabled(), true);
	h.branch.push({ type: "custom", customType: "pi-subagents-orchestration-mode", data: { enabled: false } });
	h.events.get("session_tree")?.({}, h.ctx);
	assert.equal(h.mode.isEnabled(), false);
});

test("normal mode retains ordinary execution, explicit mode validates semantic roles", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mode-roles-"));
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	writeFileSync(join(agentDir, "agents", "worker.md"), "---\nname: worker\ndescription: Worker\n---\n", "utf-8");
	const previous = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		clearAgentDiscoveryCache();
		assert.equal(discoverAgents(root, "user").agents.find((agent) => agent.name === "worker")?.source, "user");
		const h = harness();
		const unowned = { agent: "not-a-role", task: "run" };
		assert.equal(h.mode.applyPolicy(unowned, process.cwd()).error, undefined);
		await h.commands.get("orchestrate")?.("on", h.ctx);
		assert.match(h.mode.applyPolicy(unowned, process.cwd()).error ?? "", /not a user-owned/);
		const preflight = h.mode.applyPolicy({ action: "preflight", agent: "worker", task: "run" }, process.cwd());
		assert.equal(preflight.error, undefined);
		assert.equal(preflight.params.agentScope, "user");
		const launch = h.mode.applyPolicy({ agent: "worker", task: "run" }, process.cwd());
		assert.equal(launch.params.agentScope, "user");
		assert.deepEqual(preflight.params.capabilityCeiling, launch.params.capabilityCeiling);
		assert.ok(launch.params.capabilityCeiling?.allowedAgents?.includes("worker"));
		assert.match(h.mode.applyPolicy({ action: "create", agent: "worker" }, process.cwd()).error ?? "", /does not permit/);
		assert.match(h.mode.applyPolicy({ workflow: "parallel", args: { tasks: [{ agent: "worker", task: "bounded change" }] } }, process.cwd()).error ?? "", /package-owned/);
		assert.match(h.mode.applyPolicy({ workflow: "parallel", args: { tasks: [{ agent: "not-a-role", task: "run" }] } }, process.cwd()).error ?? "", /package-owned/);
		assert.match(h.mode.applyPolicy({ workflow: true }, process.cwd()).error ?? "", /direct semantic/);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		clearAgentDiscoveryCache();
		rmSync(root, { recursive: true, force: true });
	}
});

test("fixed review and qualification workflows admit only their required built-ins without user role definitions", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mode-workflows-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const previous = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		clearAgentDiscoveryCache();
		const discovered = discoverAgents(root, "user").agents;
		for (const role of ["worker", "reviewer", "verifier"]) {
			assert.equal(discovered.find((agent) => agent.name === role)?.source, "builtin");
		}
		const h = harness();
		await h.commands.get("orchestrate")?.("on", h.ctx);
		const implementation = h.mode.applyPolicy({
			workflow: "reviewed-implementation", args: { task: "Fix a bounded bug" },
		}, root);
		assert.equal(implementation.error, undefined);
		assert.equal(implementation.params.agentScope, "user");
		assert.deepEqual(implementation.params.capabilityCeiling?.allowedAgents, ["reviewer", "worker"]);
		const qualification = h.mode.applyPolicy({
			workflow: "evidence-qualification", args: { contract: "Verify", claims: [{ id: "a", claim: "A" }] },
		}, root);
		assert.equal(qualification.error, undefined);
		assert.deepEqual(qualification.params.capabilityCeiling?.allowedAgents, ["verifier"]);
		const direct = h.mode.applyPolicy({ agent: "worker", task: "unapproved direct role" }, root);
		assert.match(direct.error ?? "", /not a user-owned/);
		assert.match(h.mode.applyPolicy({
			workflow: "reviewed-implementation", workflowScript: "return 1", args: { task: "Fix" },
		}, root).error ?? "", /accepts direct semantic children/);
		assert.match(h.mode.applyPolicy({
			workflow: "parallel", args: { tasks: [{ agent: "worker", task: "bypass" }] },
		}, root).error ?? "", /package-owned/);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		clearAgentDiscoveryCache();
		rmSync(root, { recursive: true, force: true });
	}
});
