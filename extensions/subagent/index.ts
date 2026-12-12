import { truncateHead, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { dispatch, schema, type Rows } from "./tasks.ts";
import { runChild } from "./session.ts";

export default function subagents(pi: ExtensionAPI) {
	let active: AbortController | undefined;
	let paused = false;
	let planning = false;
	pi.events.on("plan:active", (enabled) => {
		planning = enabled === true;
	});
	pi.events.on("usage:pause", (enabled) => {
		paused = enabled === true;
		if (paused) active?.abort(new Error("Paused for quota"));
	});
	pi.on("session_shutdown", () => active?.abort());
	pi.registerTool({
		name: "subagent",
		label: "Subagents",
		defaultActive: false,
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Delegate agent + task, tasks[] in parallel, or chain[] with {previous}. fast is read-only. agent can implement outside plan mode. Up to 8 tasks, 50 KB combined output.",
		promptSnippet: "Delegate isolated research or implementation",
		parameters: schema,
		async execute(_id, input, signal, update, ctx) {
			if (paused || active) throw new Error("Delegation is paused or busy");
			active = new AbortController();
			const stop = signal ? AbortSignal.any([signal, active.signal]) : active.signal;
			let current: Rows = [];
			const report = (rows: Rows) => {
				current = rows;
				if (!stop.aborted)
					update?.({
						content: [{ type: "text", text: "Delegating" }],
						details: { rows: rows.map((r) => ({ ...r })) },
					});
			};
			const ticker = setInterval(() => report(current), 1000);
			try {
				const rows = await dispatch(
					input,
					stop,
					(job) => {
						if (planning && job.agent !== "fast") throw new Error("Only fast is allowed while planning");
						return runChild(pi, ctx, job, stop);
					},
					report,
				);
				const isError = rows.some((r) => r.status !== "done");
				const summary = rows.map((r, i) => `${i + 1}. ${r.agent}: ${r.status}`).join("\n");
				const body = rows.map((r, i) => `[${i + 1}] ${r.output}`).join("\n\n");
				const clipped = truncateHead(body, { maxBytes: 50000, maxLines: 1980 });
				const text = `${summary}\n\n${clipped.content}${clipped.truncated ? "\n[Truncated. Expand for full output.]" : ""}`;
				return { content: [{ type: "text", text }], details: { rows }, isError };
			} finally {
				clearInterval(ticker);
				active = undefined;
			}
		},
		renderCall: (_, theme) => new Text(theme.fg("toolTitle", "Subagents"), 0, 0),
		renderResult(result, { expanded }, theme) {
			const rows = (result.details as { rows?: Rows } | undefined)?.rows;
			if (!rows) return new Text(result.content.map((p) => (p.type === "text" ? p.text : "")).join("\n"), 0, 0);
			const icons = { done: "✓", running: "●", queued: "○", failed: "✗", skipped: "–" };
			const lines = rows.map((r) => {
				const elapsed = r.started ? ` ${Math.floor(((r.ended ?? Date.now()) - r.started) / 1000)}s` : "";
				const task = expanded ? r.task : truncateToWidth(r.task.replace(/\s+/g, " "), 56);
				return `${icons[r.status]} ${r.agent}  ${task}${elapsed}${expanded ? `\n${r.output}` : ""}`;
			});
			return new Text(
				[
					theme.fg("muted", `${rows.filter((r) => r.status === "done").length}/${rows.length} complete`),
					...lines,
				].join("\n"),
				0,
				0,
			);
		},
	});
}
