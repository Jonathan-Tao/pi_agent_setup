import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { format, observe, type Window } from "./limits.ts";

const KEY = "quota-handoff";
const instructions =
	"Save a handoff for a quota pause. Include the task, constraints, approved plan, progress, changed files, checks and results, outstanding questions, blockers, and first unfinished action. Never infer approval.";
const resume =
	"Resume the unfinished task from the quota handoff. Check recent tool results before continuing. Respect plan mode and stop for unresolved decisions.";
const modelKey = (ctx: ExtensionContext) => `${ctx.model?.provider}/${ctx.model?.id}`;

type Handoff = { windows: Window[]; model: string; status: "saving" | "saved" | "transcript" };
export function deadline(windows: Window[]) {
	const low = windows.filter((w) => w.remaining <= 5);
	if (!low.length || low.some((w) => !w.reset)) return;
	return Math.max(...low.map((w) => w.reset!));
}

export default function usage(pi: ExtensionAPI) {
	const windows = new Map<string, Window>();
	let ctx: ExtensionContext | undefined;
	let auto = false;
	let paused = false;
	let pending = false;
	let manual = false;
	let dialogs = 0;
	let handoff: Handoff | undefined;
	let timer: NodeJS.Timeout | undefined;
	let redraw: (() => void) | undefined;
	let removeInput: (() => void) | undefined;
	let leaf: string | null = null;
	const current = () => [...windows.values()].filter((w) => !w.reset || w.reset > Date.now());
	const low = () => current().some((w) => w.remaining <= 5);

	function setPaused(value: boolean) {
		if (paused !== value) pi.events.emit("usage:pause", value);
		paused = value;
		ctx?.ui.setStatus(
			KEY,
			paused
				? `quota paused · ${auto && !manual && deadline(current()) ? "auto" : "manual"}`
				: auto
					? "continue: on"
					: undefined,
		);
	}
	function clear() {
		clearTimeout(timer);
		timer = undefined;
		handoff = undefined;
		pending = manual = false;
		setPaused(false);
	}
	function schedule() {
		clearTimeout(timer);
		const ticket = handoff;
		const when = ticket && deadline(ticket.windows);
		if (!auto || manual || !when || !ticket || ticket.status !== "saved" || !ctx) return;
		timer = setTimeout(
			() => {
				if (ticket !== handoff || !ctx || !auto || manual) return;
				if (Date.now() < when) return schedule();
				if (
					low() ||
					dialogs ||
					!ctx.isIdle() ||
					ctx.hasPendingMessages() ||
					ctx.ui.getEditorText() ||
					modelKey(ctx) !== ticket.model ||
					ctx.sessionManager.getLeafId() !== leaf
				) {
					manual = true;
					setPaused(true);
					ctx.ui.notify("Quota reset. Resume manually because the session changed or needs input.", "warning");
					return;
				}
				// Consume the ticket before dispatch. Do not retry automatically on a new limit error.
				auto = false;
				clear();
				pi.appendEntry(KEY, null);
				pi.sendMessage({ customType: "quota-resume", content: resume, display: true }, { triggerTurn: true });
			},
			Math.min(2_147_000_000, Math.max(0, when + 2000 - Date.now())),
		);
		timer.unref();
	}
	function update(values: Window[]) {
		if (!ctx || ctx.model?.provider !== "openai-codex" || !values.length) return;
		for (const w of values) windows.set(w.name, w);
		if (low()) setPaused(true);
		else if (!handoff && !pending) setPaused(false);
		if (handoff && low()) {
			handoff.windows = current();
			schedule();
		}
		redraw?.();
	}
	observe(pi, update);
	pi.events.on("usage:child", (data) => update(data as Window[]));
	pi.on("cache_warming_decision", () => (paused ? { action: "stop" } : undefined));
	pi.on("ui_prompt_start", () => {
		dialogs++;
	});
	pi.on("ui_prompt_end", () => {
		dialogs = Math.max(0, dialogs - 1);
	});
	pi.on("turn_end", (event, turn) => {
		if (!ctx || !low() || pending || turn.signal?.aborted || event.outcome === "aborted") return;
		const unfinished = event.toolResults.length > 0 || event.outcome === "error" || turn.hasPendingMessages();
		if (!unfinished) return;
		manual =
			turn.hasPendingMessages() ||
			!!turn.ui.getEditorText() ||
			event.toolResults.some(
				(r) =>
					r.toolName === "question" ||
					(r.isError && r.content.some((p) => p.type === "text" && /denied|cancelled|approval/i.test(p.text))),
			);
		pending = true;
		setPaused(true);
		// Pi has committed this entire batch. Returning continue:false would not stop its next request.
		turn.abort();
	});
	pi.on("agent_settled", () => {
		if (!ctx || !pending) return;
		pending = false;
		const ticket: Handoff = { windows: current(), model: modelKey(ctx), status: "saving" };
		handoff = ticket;
		pi.appendEntry(KEY, ticket);
		const finish = (status: Handoff["status"]) => {
			if (!ctx || handoff !== ticket) return;
			if (status !== "saved") manual = true;
			handoff = { ...ticket, status };
			pi.appendEntry(KEY, handoff);
			leaf = ctx.sessionManager.getLeafId();
			setPaused(true);
			ctx.ui.notify(
				status === "saved"
					? "Quota pause. Handoff saved. See /usage."
					: "Could not compact. The original transcript is intact. Resume manually.",
				"warning",
			);
			schedule();
		};
		// Run outside the settlement dispatch. Manual compaction first waits for idle.
		setImmediate(() => {
			if (!ctx || handoff !== ticket) return;
			if (!ctx.isIdle() || ctx.hasPendingMessages() || current().some((w) => w.remaining === 0))
				return finish("transcript");
			ctx.compact({
				customInstructions: instructions,
				onComplete: () => finish("saved"),
				onError: (error) => {
					// A short session is already a complete checkpoint. Do not force another model call.
					const small = /nothing to compact|already compacted/i.test(error.message);
					finish(small ? "saved" : "transcript");
				},
			});
		});
	});
	pi.on("before_agent_start", (event) => {
		if (!ctx || event.messageType !== "user") return;
		if (handoff) {
			auto = false;
			pi.appendEntry(KEY, null);
		}
		clear();
		if (low()) setPaused(true);
	});
	pi.registerCommand("continue", {
		description: "Opt in to one automatic quota resume [on|off]",
		handler: async (args, c) => {
			if (!ctx || !["on", "off"].includes(args.trim()))
				return c.ui.notify("Usage in the TUI: /continue on|off", "info");
			auto = args.trim() === "on";
			setPaused(paused);
			schedule();
			c.ui.notify(`Automatic quota resume ${auto ? "on" : "off"}.`, "info");
		},
	});
	pi.registerCommand("usage", {
		description: "Show remaining quota and handoff status",
		handler: async (_, c) => {
			const text = current()
				.map((w) => `${format(w)}${w.reset ? ` (${new Date(w.reset).toLocaleString()})` : ""}`)
				.join("\n");
			c.ui.notify(
				`${text || "Quota unavailable"}\nHandoff: ${handoff?.status ?? "none"}. Auto-resume: ${auto && !manual ? "on" : "off"}.`,
				"info",
			);
		},
	});

	function restore(c: ExtensionContext) {
		auto = false;
		clear();
		windows.clear();
		const entry = c.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === KEY);
		const saved = entry?.type === "custom" ? (entry.data as Handoff | null) : null;
		if (saved?.model !== modelKey(c)) return;
		handoff = saved;
		manual = true;
		update(saved.windows);
		c.ui.notify("Quota handoff found. Resume manually when ready.", "info");
	}
	pi.on("session_tree", (_, c) => {
		if (ctx) restore(c);
	});
	pi.on("model_select", () => {
		auto = false;
		windows.clear();
		clear();
	});
	pi.on("session_start", (_, c) => {
		if (c.mode !== "tui") return;
		ctx = c;
		restore(c);
		removeInput = c.ui.onTerminalInput((data) => {
			if (auto && matchesKey(data, "escape")) {
				auto = false;
				clearTimeout(timer);
				setPaused(paused);
			}
		});
		c.ui.setFooter((tui, theme, data) => {
			redraw = () => tui.requestRender();
			const unsubscribe = data.onBranchChange(redraw);
			const tick = setInterval(() => {
				if (paused && !pending && !handoff && !low()) setPaused(false);
				tui.requestRender();
			}, 30000);
			tick.unref();
			return {
				invalidate() {},
				dispose() {
					clearInterval(tick);
					unsubscribe();
					redraw = undefined;
				},
				render(width) {
					const branch = data.getGitBranch();
					const path = c.cwd.replace(homedir(), "~") + (branch ? ` (${branch})` : "");
					const model = `${c.model?.id ?? "no model"} · ${pi.getThinkingLevel()}`;
					const usage = c.getContextUsage();
					const context =
						usage?.percent == null
							? "Context ?"
							: `Context ${Math.round(usage.percent)}%/${Math.round(usage.contextWindow / 1000)}k`;
					const quota =
						current()
							.map((w) =>
								theme.fg(w.remaining <= 5 ? "error" : w.remaining <= 15 ? "warning" : "muted", format(w)),
							)
							.join(" · ") || "Quota ?";
					const pair = (l: string, r: string) =>
						truncateToWidth(l + " ".repeat(Math.max(1, width - visibleWidth(l) - visibleWidth(r))) + r, width);
					const lines = [pair(path, model), pair(context, quota)];
					for (const status of data.getExtensionStatuses().values())
						for (const line of status.split("\n")) lines.push(truncateToWidth(line, width));
					return lines;
				},
			};
		});
	});
	pi.on("session_shutdown", () => {
		removeInput?.();
		ctx = undefined;
		auto = false;
		clearTimeout(timer);
		handoff = undefined;
	});
}
