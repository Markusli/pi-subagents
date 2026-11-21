import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runSingleStepInner } from "../../src/runs/background/subagent-runner.ts";
import { createFakeChildSessions } from "../support/fake-child-session.ts";

const roots: string[] = [];

function fixture(expectedLaunchContractDigest?: string) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-launch-contract-parity-"));
	roots.push(cwd);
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
		definitionDigest: "a".repeat(64),
		launchBindingTask: "Do work",
		waitToolEnabled: false,
		...(expectedLaunchContractDigest ? { expectedLaunchContractDigest } : {}),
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

function externalFixture(expectedLaunchContractDigest: string, launchContractDigest: string) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-launch-contract-external-"));
	roots.push(cwd);
	const queueDir = path.join(cwd, "queue");
	fs.mkdirSync(queueDir);
	const fake = createFakeChildSessions(() => queueDir);
	const markerPath = path.join(cwd, "external-started");
	const step = {
		agent: "external",
		task: "Do external work",
		context: "fresh" as const,
		runner: { type: "external-cli" as const, command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "started")`] },
		systemPrompt: "Prompt",
		waitToolEnabled: false,
		launchContractDigest,
		expectedLaunchContractDigest,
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
	return { fake, markerPath, step, ctx };
}

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("launch-contract parity", () => {
	it("detached runner accepts the matching final binding and starts exactly one child", async () => {
		const baseline = fixture();
		const first = await runSingleStepInner(baseline.step, baseline.ctx);
		assert.equal(first.exitCode, 0, first.error);
		assert.match(first.launchContractDigest ?? "", /^[0-9a-f]{64}$/);
		assert.equal(baseline.fake.sessions.length, 1);

		const matching = fixture(first.launchContractDigest);
		const second = await runSingleStepInner(matching.step, matching.ctx);
		assert.equal(second.exitCode, 0, second.error);
		assert.equal(second.launchContractDigest, first.launchContractDigest);
		assert.equal(matching.fake.sessions.length, 1);
	});

	it("detached runner rejects a mismatched final binding before child-session creation", async () => {
		const mismatched = fixture("0".repeat(64));
		const result = await runSingleStepInner(mismatched.step, mismatched.ctx);
		assert.equal(result.exitCode, 1);
		assert.match(result.error ?? "", /Launch contract changed after preflight/);
		assert.match(result.launchContractDigest ?? "", /^[0-9a-f]{64}$/);
		assert.equal(mismatched.fake.sessions.length, 0, "mismatch must fail before ChildSessionFactory.create");
	});

	it("detached external runner rejects a stale final binding before external dispatch", async () => {
		const stale = externalFixture("0".repeat(64), "a".repeat(64));
		const result = await runSingleStepInner(stale.step, stale.ctx);
		assert.equal(result.exitCode, 1);
		assert.match(result.error ?? "", /Launch contract changed after preflight/);
		assert.equal(fs.existsSync(stale.markerPath), false, "mismatch must fail before the external process starts");
	});

	it("detached external runner starts the external process for a matching final binding", async () => {
		const digest = "a".repeat(64);
		const matching = externalFixture(digest, digest);
		const result = await runSingleStepInner(matching.step, matching.ctx);
		assert.equal(result.exitCode, 0, result.error);
		assert.equal(fs.readFileSync(matching.markerPath, "utf-8"), "started");
	});
});
