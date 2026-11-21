import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runSingleStepInner } from "../../src/runs/background/subagent-runner.ts";
import { buildEffectiveSystemPrompt } from "../../src/runs/shared/effective-system-prompt.ts";
import { resolveLaunchBinding } from "../../src/shared/launch-contract.ts";
import type { ResolvedSkill } from "../../src/agents/skills.ts";
import { createFakeChildSessions } from "../support/fake-child-session.ts";
import { makeAgent } from "../support/helpers.ts";

const roots: string[] = [];

function tempRoot(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-skill-admission-"));
	roots.push(root);
	return root;
}

function writeSkill(root: string, name: string): string {
	const skillPath = path.join(root, "skills", name, "SKILL.md");
	fs.mkdirSync(path.dirname(skillPath), { recursive: true });
	fs.writeFileSync(skillPath, `---\nname: ${name}\ndescription: test skill\n---\nbody\n`, "utf-8");
	return skillPath;
}

function fixture(boundSkills: Array<{ name: string; path: string }>) {
	const cwd = tempRoot();
	const queueDir = path.join(cwd, "queue");
	fs.mkdirSync(queueDir);
	const fake = createFakeChildSessions(() => queueDir);
	const step = {
		agent: "worker",
		task: "Do work",
		context: "fresh" as const,
		model: "mock/model",
		tools: ["read"],
		systemPrompt: "Prompt",
		systemPromptMode: "append" as const,
		inheritProjectContext: true,
		inheritGlobalContext: true,
		inheritSkills: true,
		skills: boundSkills.map((skill) => skill.name),
		boundSkills,
		definitionDigest: "a".repeat(64),
		launchBindingTask: "Do work",
		waitToolEnabled: false,
	};
	const ctx = {
		cwd,
		id: "runner",
		flatIndex: 0,
		flatStepCount: 1,
		previousOutput: "",
		placeholder: "{previous}",
		outputFile: path.join(cwd, "out.log"),
		sessionEnabled: false,
		childSessions: fake.factory,
	};
	return { fake, step, ctx };
}

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("async bound-skill admission", () => {
	it("starts the child when the persisted bound skill is still readable", async () => {
		const root = tempRoot();
		const skillPath = writeSkill(root, "worker-skill");
		const readable = fixture([{ name: "worker-skill", path: skillPath }]);
		const result = await runSingleStepInner(readable.step, readable.ctx);
		assert.equal(result.exitCode, 0, result.error);
		assert.equal(readable.fake.sessions.length, 1);
	});

	it("rejects before child-session creation when the persisted bound skill is gone", async () => {
		const root = tempRoot();
		const skillPath = writeSkill(root, "worker-skill");
		const unavailable = fixture([{ name: "worker-skill", path: skillPath }]);
		fs.rmSync(skillPath);
		const result = await runSingleStepInner(unavailable.step, unavailable.ctx);
		assert.equal(result.exitCode, 1);
		assert.match(result.error ?? "", /Bound skill 'worker-skill' is no longer readable/);
		assert.equal(unavailable.fake.sessions.length, 0, "missing skill must fail before ChildSessionFactory.create");
	});

	it("rejects before child-session creation when the persisted skill path is not a file", async () => {
		const root = tempRoot();
		const skillPath = writeSkill(root, "worker-skill");
		const unavailable = fixture([{ name: "worker-skill", path: skillPath }]);
		fs.rmSync(skillPath);
		fs.mkdirSync(skillPath);
		const result = await runSingleStepInner(unavailable.step, unavailable.ctx);
		assert.equal(result.exitCode, 1);
		assert.match(result.error ?? "", /no longer readable/);
		assert.equal(unavailable.fake.sessions.length, 0);
	});
});

describe("launch contract skill location binding", () => {
	function digestFor(skillPath: string): string {
		const root = path.dirname(path.dirname(path.dirname(skillPath)));
		const resolvedSkills: ResolvedSkill[] = [{
			name: "worker-skill",
			path: skillPath,
			content: "body\n",
			description: "test skill",
			source: "package",
		}];
		const agent = makeAgent("worker", { systemPrompt: "Prompt" });
		const systemPrompt = buildEffectiveSystemPrompt({ agent, resolvedSkills, cwd: root });
		return resolveLaunchBinding({
			agent,
			task: "Do work",
			model: "mock/model",
			systemPrompt,
			skills: resolvedSkills.map((skill) => skill.name),
			toolPlan: { effectiveToolAllowlist: ["read"], excludeTools: [], extensionArgs: [], effectiveMcpTools: undefined },
		}).launchContractDigest;
	}

	it("changes the digest when only the resolved skill path changes", () => {
		const first = writeSkill(tempRoot(), "worker-skill");
		const second = writeSkill(tempRoot(), "worker-skill");
		assert.notEqual(digestFor(first), digestFor(second));
	});
});
