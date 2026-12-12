import { getMarkdownTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { runChild } from "./subagent/session.ts";

export default function byTheWay(pi: ExtensionAPI) {
	let active: AbortController | undefined;
	let paused = false;
	pi.events.on("usage:pause", (value) => {
		paused = value === true;
		if (paused) active?.abort();
	});
	let closed = false;
	pi.on("session_shutdown", () => {
		closed = true;
		active?.abort();
	});
	pi.on("session_tree", () => active?.abort());
	pi.registerEntryRenderer<{ question: string; answer: string }>(
		"btw-result",
		(entry) => new Markdown(`**${entry.data?.question}**\n\n${entry.data?.answer}`, 0, 0, getMarkdownTheme()),
	);
	pi.registerCommand("btw", {
		description: "Ask a separate read-only question. Use /btw stop to cancel.",
		handler: async (args, ctx) => {
			if (args.trim() === "stop") {
				active?.abort();
				return;
			}
			if (paused || active) return ctx.ui.notify("Side questions are paused or busy.", "warning");
			const question = args.trim() || (await ctx.ui.input("Side question"))?.trim();
			if (!question || paused || closed || active) return;
			active = new AbortController();
			const { signal } = active;
			ctx.ui.setStatus("btw", "btw…");
			try {
				const answer = await runChild(pi, ctx, { agent: "fast", task: question }, signal);
				if (!signal.aborted) pi.appendEntry("btw-result", { question, answer });
			} catch (error) {
				if (!signal.aborted) ctx.ui.notify(String(error), "error");
			} finally {
				active = undefined;
				if (!closed) ctx.ui.setStatus("btw", undefined);
			}
		},
	});
}
