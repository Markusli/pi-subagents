import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentConfig } from "../../agents/agents.ts";
import type { ResolvedSkill } from "../../agents/skills.ts";

export type LaunchAdmissionFailureCode = "missing_skill" | "unsupported_mode";

export interface LaunchAdmissionFailure {
	code: LaunchAdmissionFailureCode;
	message: string;
}

/**
 * Minimal persisted skill identity a detached runner can re-check without
 * re-resolving by name (which could silently bind a different snapshot).
 */
export type BoundSkillAdmissionSnapshot = Pick<ResolvedSkill, "name" | "path">;

/**
 * Admission checks that must agree between preview and real execution.
 *
 * Native Pi children use the host SDK read tool. In the SDK used by this
 * package that tool accepts absolute paths and delegates access to the host
 * filesystem; the launch tool plan separately guarantees read is available
 * whenever bound skills may need supporting files.
 *
 * External runners do not share that filesystem/tool contract, so skills
 * cannot be bound to them without an explicit runner-specific skill contract.
 */
export function validateResolvedSkillAdmission(input: {
	agent: Pick<AgentConfig, "name" | "runner">;
	resolvedSkills: readonly BoundSkillAdmissionSnapshot[];
}): LaunchAdmissionFailure | undefined {
	const { agent, resolvedSkills } = input;
	if (resolvedSkills.length === 0) return undefined;
	if (agent.runner?.type === "external-cli" || agent.runner?.type === "external-job") {
		return {
			code: "unsupported_mode",
			message: "Agent '" + agent.name + "' uses runner.type='" + agent.runner.type + "' and cannot bind Pi skills because that runner does not share the native child filesystem/read contract.",
		};
	}
	for (const skill of resolvedSkills) {
		try {
			const stat = fs.statSync(skill.path);
			if (!stat.isFile()) throw new Error("not a regular file");
			fs.accessSync(skill.path, fs.constants.R_OK);
			fs.accessSync(path.dirname(skill.path), fs.constants.R_OK | fs.constants.X_OK);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return {
				code: "missing_skill",
				message: "Bound skill '" + skill.name + "' is no longer readable at '" + skill.path + "': " + detail,
			};
		}
	}
	return undefined;
}
