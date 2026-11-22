import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { verifyCandidate, verifyInstalled } from "../../scripts/pi-harness-integrity.ts";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("customization contract is present in the candidate package", () => {
	assert.deepEqual(verifyCandidate(repository), []);
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-harness-bad-candidate-"));
	try {
		fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: "pi-subagents" }));
		assert.match(verifyCandidate(directory).join(";"), /Missing required customization: src\/extension\/orchestration-mode.ts/);
	} finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("installation identity check rejects replacement, duplicates and revision drift", () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-harness-lock-"));
	const commit = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const write = (name: string, value: unknown) => fs.writeFileSync(path.join(directory, name), JSON.stringify(value));
	try {
		write("pi-harness-lock.json", { source: repository, commit });
		write("settings.json", { packages: [repository] });
		assert.deepEqual(verifyInstalled(directory), []);
		write("settings.json", { packages: [repository, "/tmp/pi-subagents-unsafe"] });
		assert.match(verifyInstalled(directory).join(";"), /exactly one pi-subagents package/);
		write("settings.json", { packages: ["/tmp/pi-subagents-unsafe"] });
		assert.match(verifyInstalled(directory).join(";"), /differs from the approved lock/);
		write("settings.json", { packages: [repository] });
		write("pi-harness-lock.json", { source: repository, commit: "0".repeat(40) });
		assert.match(verifyInstalled(directory).join(";"), /revision differs/);
	} finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
