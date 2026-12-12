import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	getAgentDir,
	getSettingsListTheme,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Key, SettingsList } from "@earendil-works/pi-tui";
import { parseTasks } from "../subagent/tasks.ts";

const KEY = "plan-mode";
const READ = new Set(["read", "grep", "find", "ls", "question", "google_search", "pdf", "subagent"]);
const choices = ["Execute plan", "Execute plan (clear planning context)", "Stay in plan mode", "Exit plan mode"];
const heading = /^\s*(?:#{1,6}\s*)?(?:\*\*)?Plan:(?:\*\*)?\s*\n\s*1[.)]\s+\S/im;
type State = { tools: string[]; enabled: boolean; pendingClearPlan?: string; approved?: string };
const execute = (plan: string) =>
	`Plan mode is off. Implement the approved plan and verify the result. Stop if a user decision is required.\n\n${plan}`;

// One owner for /tools, presets and plan mode. Never save the filtered selection as the original.
export default function planMode(pi: ExtensionAPI) {
	let state: State;
	let defaults: string[] = [];
	let candidate: string | undefined;
	let compacted = false;
	let paused = false;
	const presets: Record<string, string[]> = { implement: [] };
	// Optional tool presets must never disable the plan gate if the file is missing or broken.
	try {
		const config = JSON.parse(readFileSync(join(getAgentDir(), "presets.json"), "utf8"));
		for (const [name, list] of Object.entries(config)) {
			if (Array.isArray(list) && list.every((item) => typeof item === "string")) presets[name] = list;
		}
	} catch {
		/* /plan and /tools work without presets */
	}
	pi.registerFlag("plan", { type: "boolean", default: false, description: "Start read-only planning" });
	pi.registerFlag("preset", { type: "string", description: "Select a tool preset" });
	pi.events.on("usage:pause", (value) => {
		paused = value === true;
	});

	function apply(ctx: ExtensionContext, next: State, save = true) {
		const available = new Set(pi.getAllTools().map((t) => t.name));
		state = { ...next, tools: next.tools.filter((t) => available.has(t)) };
		candidate = undefined;
		compacted = false;
		pi.setActiveTools(state.enabled ? state.tools.filter((t) => READ.has(t)) : state.tools);
		if (save) pi.appendEntry(KEY, state);
		ctx.ui.setStatus(KEY, state.enabled ? "⏸ plan" : undefined);
		pi.events.emit("plan:active", state.enabled);
	}

	function restore(ctx: ExtensionContext, startup = false) {
		const branch = ctx.sessionManager.getBranch();
		const entry = branch.findLast((e) => e.type === "custom" && e.customType === KEY);
		const saved =
			entry?.type === "custom" ? (entry.data as State & { toolsBeforePlanMode?: string[] }) : undefined;
		// Pi leaves the previous branch's tools active when the target has no system message.
		const recorded = branch.some((e) => e.type === "message" && e.message.role === "system");
		let tools = saved?.tools ?? saved?.toolsBeforePlanMode ?? (recorded ? pi.getActiveTools() : defaults);
		const preset = startup ? pi.getFlag("preset") : undefined;
		const flag = startup && (pi.getFlag("plan") === true || preset === "plan");
		const select = typeof preset === "string" && preset !== "plan" && !saved?.enabled;
		const valid = select && Object.hasOwn(presets, preset);
		if (valid) tools = [...new Set([...defaults, ...presets[preset]])];
		else if (select) ctx.ui.notify(`Unknown preset: ${preset}`, "error");
		apply(
			ctx,
			{
				tools,
				enabled: flag || !!saved?.enabled,
				pendingClearPlan: saved?.pendingClearPlan,
				approved: flag ? undefined : saved?.approved,
			},
			flag || valid,
		);
		compacted =
			!!state.approved && branch.some((e) => e.type === "compaction" && (!entry || e.timestamp > entry.timestamp));
	}
	pi.on("session_start", (event, ctx) => {
		defaults = pi.getActiveTools();
		restore(ctx, event.reason === "startup");
	});
	pi.on("session_tree", (_, ctx) => restore(ctx));
	pi.on("session_shutdown", () => {
		candidate = undefined;
	});

	function toggle(ctx: ExtensionContext, enable = !state.enabled) {
		if (!ctx.isIdle()) return ctx.ui.notify("Wait for the run to stop before changing modes.", "warning");
		if (enable !== state.enabled)
			apply(ctx, { tools: enable ? pi.getActiveTools() : state.tools, enabled: enable });
		ctx.ui.notify(`Plan mode ${enable ? "on" : "off"}.`, "info");
	}
	pi.registerCommand("plan", {
		description: "Toggle read-only planning [on|off]",
		handler: async (args, ctx) => {
			if (args && !["on", "off"].includes(args.trim())) return ctx.ui.notify("Usage: /plan [on|off]", "warning");
			toggle(ctx, args ? args.trim() === "on" : undefined);
		},
	});
	for (const key of [Key.shift("tab"), Key.ctrlAlt("p")]) {
		pi.registerShortcut(key, { description: "Toggle plan mode", handler: async (ctx) => toggle(ctx) });
	}

	function selectPreset(ctx: ExtensionContext, name: string) {
		if (name === "plan") return toggle(ctx, true);
		if (state.enabled || !ctx.isIdle())
			return ctx.ui.notify("Leave plan mode and wait for idle first.", "warning");
		if (!Object.hasOwn(presets, name)) return ctx.ui.notify(`Unknown preset: ${name}`, "error");
		apply(ctx, { enabled: false, tools: [...new Set([...defaults, ...presets[name]])] });
	}
	pi.registerShortcut(Key.ctrlShift("u"), {
		description: "Cycle tool presets",
		handler: async (ctx) => {
			const names = Object.keys(presets);
			const current = names.findIndex((name) => {
				const selection = new Set([...defaults, ...presets[name]]);
				return state.tools.length === selection.size && state.tools.every((t) => selection.has(t));
			});
			selectPreset(ctx, names[(current + 1) % names.length]);
		},
	});
	pi.registerCommand("preset", {
		description: "Select a tool preset",
		handler: async (args, ctx) => {
			const name = args.trim() || (await ctx.ui.select("Tools", ["plan", ...Object.keys(presets)]));
			if (name) selectPreset(ctx, name);
		},
	});
	pi.registerCommand("tools", {
		description: "Toggle tools for this branch",
		handler: async (_, ctx) => {
			if (ctx.mode !== "tui" || !ctx.isIdle() || state.enabled)
				return ctx.ui.notify("Use /tools outside plan mode while idle.", "warning");
			const enabled = new Set(pi.getActiveTools());
			const items = pi
				.getAllTools()
				.filter((t) => t.exposure !== "hidden")
				.map(({ name }) => ({
					id: name,
					label: name,
					currentValue: enabled.has(name) ? "on" : "off",
					values: ["on", "off"],
				}));
			await ctx.ui.custom<void>(
				(tui, _theme, _kb, done) =>
					new SettingsList(
						items,
						15,
						getSettingsListTheme(),
						(id, value) => {
							if (value === "on") enabled.add(id);
							else enabled.delete(id);
							apply(ctx, { enabled: false, tools: [...enabled] });
							tui.requestRender();
						},
						() => done(),
					),
			);
		},
	});

	pi.on("tool_call", (event) => {
		if (!state.enabled) return;
		if (!READ.has(event.toolName) || !state.tools.includes(event.toolName))
			return { block: true, reason: "Read-only plan mode" };
		if (event.toolName === "subagent" && parseTasks(event.input).items.some((t) => t.agent !== "fast")) {
			return { block: true, reason: "Plan mode permits only fast research." };
		}
	});
	pi.on("before_agent_start", (event, ctx) => {
		candidate = undefined;
		if (state.enabled) {
			if (state.pendingClearPlan) apply(ctx, { enabled: true, tools: state.tools });
			pi.setActiveTools(state.tools.filter((t) => READ.has(t)));
			event.systemPromptOptions.sections.plan =
				"Investigate only. Do not implement. Delegate only to fast if available. When ready, give numbered steps under Plan:.";
		} else if (state.approved) {
			// Do not carry an interrupted execution instruction into an unrelated user request.
			if (event.messageType === "user" && event.prompt !== execute(state.approved)) {
				apply(ctx, { enabled: false, tools: state.tools });
				return;
			}
			event.systemPromptOptions.sections.plan =
				"Planning has ended. Execute the approved plan with the current tools.";
		}
	});
	// Keep Pi's native summarizer, including its retry, authentication and file tracking.
	pi.on("session_compact", () => {
		compacted = true;
	});
	pi.on("context", (event) => {
		if (!compacted || !state.approved || state.enabled) return;
		return {
			messages: [
				{
					role: "user" as const,
					content: `Approved plan for reference, not a request to repeat completed steps:\n${state.approved}`,
					timestamp: Date.now(),
				},
				...event.messages,
			],
		};
	});
	pi.on("turn_end", (e) => {
		candidate = undefined;
		if (
			!state.enabled ||
			e.outcome !== "completed" ||
			e.message.role !== "assistant" ||
			e.message.stopReason !== "stop" ||
			e.toolResults.length
		)
			return;
		const text = e.message.content
			.filter((p) => p.type === "text")
			.map((p) => p.text)
			.join("\n")
			.trim();
		if (heading.test(text)) candidate = text;
	});
	pi.on("agent_settled", async (event, ctx) => {
		const plan = candidate;
		candidate = undefined;
		if (event.aborted || ctx.hasPendingMessages()) return;
		if (paused && plan) {
			ctx.ui.notify("Plan ready. Quota is low. Review the plan again after reset.", "warning");
			return;
		}
		if (state.approved) {
			apply(ctx, { enabled: false, tools: state.tools });
			return;
		}
		if (!plan || !ctx.hasUI || !state.enabled) return;
		const snapshot = state;
		const choice = await ctx.ui.select("Plan ready — what next?", choices, { blockedKind: "permission" });
		if (snapshot !== state || paused || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		if (choice === choices[0]) {
			apply(ctx, { enabled: false, tools: state.tools, approved: plan });
			pi.sendUserMessage(execute(plan));
		} else if (choice === choices[1]) {
			apply(ctx, { ...state, pendingClearPlan: plan });
			pi.sendUserMessage("/plan-execute-clear", { expandPromptTemplates: true });
		} else if (choice === choices[3]) toggle(ctx, false);
	});
	pi.registerCommand("plan-execute-clear", {
		description: "Retry the approved fresh-session handoff",
		handler: async (_, ctx) => {
			const { pendingClearPlan: plan, tools } = state;
			if (!plan || paused || !ctx.isIdle()) return ctx.ui.notify("No ready plan or session is busy.", "warning");
			const approval = ctx.sessionManager
				.getBranch()
				.findLast((e) => e.type === "custom" && e.customType === "approval-mode");
			const ask = approval?.type === "custom" && (approval.data as { mode?: string })?.mode === "ask";
			const result = await ctx.newSession({
				parentSession: ctx.sessionManager.getSessionFile(),
				setup: async (sm) => {
					if (ask) sm.appendCustomEntry("approval-mode", { mode: "ask" });
					sm.appendCustomEntry(KEY, { enabled: false, tools, approved: plan });
				},
				withSession: async (next) => {
					await next.sendUserMessage(execute(plan));
				},
			});
			if (result.cancelled) ctx.ui.notify("Cancelled. Retry with /plan-execute-clear.", "warning");
		},
	});
}
