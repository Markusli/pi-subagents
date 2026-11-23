import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { discoverAgents } from "../agents/agents.ts";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import { intersectSubagentCapabilityCeilings } from "../runs/shared/capability-ceiling.ts";

const STATE_TYPE = "pi-subagents-orchestration-mode";
const MANAGEMENT_ACTIONS = new Set([
	"list", "children.list", "preflight", "status", "interrupt", "stop", "resume", "steer",
	"mission.list", "mission.show", "mission.update", "mission.resolve-decision", "mission.close",
	"doctor", "guide", "command.status", "command.yield", "command.cancel",
]);
const FIXED_WORKFLOW_ROLES: Readonly<Record<string, readonly string[]>> = {
	"reviewed-implementation": ["worker", "reviewer"],
	"evidence-qualification": ["verifier"],
};
const PROMPT = `<orchestration_mode>
You are the coordinator of this Pi session, not a separate orchestrator child. The routing contract in ~/.pi/agent/ROUTING.md remains authoritative. Own the outcome, evidence, sequencing, and completion decision until it is proven or genuinely blocked.

Use bounded read-only inspection directly when it can close an evidence gap. Delegate shell/data execution and leaf implementation to the appropriate worker. Delegate when a separate context, specialized capability, isolation, independent challenge, or parallelism materially helps. Choose the semantic agent role first; model overrides must remain within its configured model scope and thinking ceiling. Do not manufacture another orchestration state machine.

For consequential child launches, use the package's exact-launch preflight and bind the returned expectedLaunchContractDigest. A preflight receipt does not constitute execution or completion. Distinguish source evidence from a child's claims. Keep bulk artifacts out of the coordinator context and independently check decision-critical evidence. A worker owns leaf implementation; the coordinator handles cross-child decisions. Require independent review when the task or policy requires it, but do not delegate scientific judgment to a weaker reviewer for ceremony.

Prefer the native lifecycle for status, interrupt, stop, resume, and steer. Reuse the last implementation writer where reasonable, and revalidate changed evidence after repairs. Preserve user-specified acceptance workflows, rather than replacing failed workflow evidence with ad-hoc children. Finish when the requested outcome is evidenced; optional follow-ups do not prolong a completed task. A supported blocked state is terminal.
</orchestration_mode>`;

export interface OrchestrationMode {
	isEnabled(): boolean;
	applyPolicy(params: SubagentParamsLike, cwd: string): { params: SubagentParamsLike; error?: string };
}

export function registerOrchestrationMode(pi: ExtensionAPI): OrchestrationMode {
	let enabled = false;
	const restrictToUserRoles = (params: SubagentParamsLike, cwd: string, additionalRoles: readonly string[] = []): SubagentParamsLike => {
		const roles = [...new Set([
			...discoverAgents(cwd, "user").agents.filter((agent) => agent.source === "user").map((agent) => agent.name),
			...additionalRoles,
		])].sort();
		return {
			...params,
			agentScope: "user",
			capabilityCeiling: intersectSubagentCapabilityCeilings(params.capabilityCeiling, {
				version: 1, allowedAgents: roles, denyExtensions: false, sources: ["orchestration-mode:user-role-catalog"],
			}),
		};
	};
	const persist = () => pi.appendEntry(STATE_TYPE, { enabled });
	const restore = (ctx: ExtensionContext) => {
		// State belongs to the active transcript branch, never a global setting.
		const branch = ctx.sessionManager.getBranch();
		const last = [...branch].reverse().find((entry) => entry.type === "custom" && entry.customType === STATE_TYPE);
		enabled = last?.type === "custom" && last.data != null && typeof last.data === "object"
			&& (last.data as { enabled?: unknown }).enabled === true;
	};
	const set = (value: boolean, ctx: ExtensionContext) => {
		if (enabled !== value) {
			enabled = value;
			persist();
		}
		ctx.ui.notify(`Pi orchestration mode ${enabled ? "ON" : "OFF"}`, "info");
	};
	pi.registerFlag("orchestrate", { description: "Start in explicit Pi orchestration mode", type: "boolean" });
	pi.registerCommand("orchestrate", {
		description: "Toggle mode or use /orchestrate on|off|status",
		handler: async (args, ctx) => {
			const action = (args ?? "").trim().toLowerCase();
			if (action === "status") { ctx.ui.notify(`Pi orchestration mode is ${enabled ? "ON" : "OFF"}`, "info"); return; }
			if (action && !["on", "off", "toggle"].includes(action)) { ctx.ui.notify("Usage: /orchestrate [on|off|status]", "warning"); return; }
			set(action === "on" || (action !== "off" && !enabled), ctx);
		},
	});
	pi.on("session_start", (_event, ctx) => {
		restore(ctx);
		if (pi.getFlag("orchestrate") === true && !enabled) set(true, ctx);
	});
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.on("before_agent_start", (event) => {
		if (!enabled) return;
		// Explicit mode requests delegation up front. The modern harness normally
		// keeps subagent behind its lazy loader on supported models; activate once
		// without replacing or re-registering any tool definitions.
		const active = pi.getActiveTools();
		const available = new Set(pi.getAllTools().map((tool) => tool.name));
		const needed = ["subagent", "subagent_supervisor", "contact_supervisor", "bg_wait"]
			.filter((name) => available.has(name) && !active.includes(name));
		if (needed.length > 0) pi.setActiveTools([...active, ...needed]);
		const selected = event.systemPromptOptions.selectedTools;
		if (selected) for (const name of needed) if (!selected.includes(name)) selected.push(name);
		event.systemPromptOptions.sections.pi_orchestration_mode = PROMPT;
	});
	return {
		isEnabled: () => enabled,
		applyPolicy: (params, cwd) => {
			if (!enabled) return { params };
			// Only the coordinator's public calls go through this function. Owned
			// workflow children and scheduled runs retain their own launch authority.
			const action = typeof params.action === "string" ? params.action : undefined;
			if (action) {
				if (!MANAGEMENT_ACTIONS.has(action)) return { params, error: `Pi orchestration mode does not permit management action '${action}'.` };
				// Exact-launch preflight must resolve with the same user-owned role
				// scope as the subsequent launch, or its digest will not match.
				if (action !== "preflight" && action !== "resume" && action !== "steer") return { params };
				if (action !== "preflight") return { params: restrictToUserRoles(params, cwd) };
				if (typeof params.agent !== "string") return { params, error: "Orchestration preflight requires an explicit semantic agent role." };
				const roles = discoverAgents(cwd, "user").agents.filter((agent) => agent.source === "user").map((agent) => agent.name);
				if (!roles.includes(params.agent)) return { params, error: `Agent '${params.agent}' is not a user-owned orchestration role.` };
				return { params: restrictToUserRoles(params, cwd) };
			}
			if (params.workflow !== undefined || params.workflowScript !== undefined) {
				// The newer harness provides a native named parallel workflow. Keep
				// parallel child launches available rather than forcing sequential calls.
				if (params.workflowScript === undefined && typeof params.workflow === "string" && Object.hasOwn(FIXED_WORKFLOW_ROLES, params.workflow)
					&& params.args && typeof params.args === "object") {
					const requiredRoles = FIXED_WORKFLOW_ROLES[params.workflow]!;
					const available = discoverAgents(cwd, "user").agents;
					if (requiredRoles.some((role) => !available.some((agent) => agent.name === role))) {
						return { params, error: `Workflow '${params.workflow}' requires available roles: ${requiredRoles.join(", ")}.` };
					}
					return { params: restrictToUserRoles(params, cwd, requiredRoles) };
				}
				if (params.workflow !== "parallel" || !params.args || typeof params.args !== "object") {
					return { params, error: "Pi orchestration mode accepts direct semantic children or the native parallel workflow." };
				}
				const tasks = (params.args as { tasks?: unknown }).tasks;
				if (!Array.isArray(tasks) || tasks.length === 0) return { params, error: "Parallel orchestration requires a non-empty tasks array." };
				const roles = discoverAgents(cwd, "user").agents.filter((agent) => agent.source === "user").map((agent) => agent.name);
				if (!tasks.every((task) => task && typeof task === "object" && roles.includes((task as { agent?: string }).agent ?? "") && typeof (task as { task?: unknown }).task === "string")) {
					return { params, error: "All parallel orchestration children must have user-owned semantic roles and tasks." };
				}
				return { params: restrictToUserRoles(params, cwd) };
			}
			if (typeof params.agent !== "string" || typeof params.task !== "string") {
				return { params, error: "Pi orchestration mode requires an agent and a bounded task." };
			}
			let roles: string[];
			try {
				roles = discoverAgents(cwd, "user").agents.filter((agent) => agent.source === "user").map((agent) => agent.name);
			} catch (error) {
				return { params, error: `Cannot resolve orchestration role catalog: ${String(error)}` };
			}
			if (!roles.includes(params.agent)) return { params, error: `Agent '${params.agent}' is not a user-owned orchestration role.` };
			return { params: restrictToUserRoles(params, cwd) };
		},
	};
}
