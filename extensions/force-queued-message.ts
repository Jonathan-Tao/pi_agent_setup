import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export function queueController(pi: ExtensionAPI) {
	let pending: string | undefined;
	let paused = false;
	function cancel() {
		pending = undefined;
	}
	pi.events.on("usage:pause", (value) => {
		paused = value === true;
		if (paused) cancel();
	});
	pi.on("session_shutdown", cancel);
	pi.on("session_tree", cancel);
	pi.on("input", cancel);
	pi.on("agent_settled", ({ aborted }, ctx) => {
		const text = pending;
		cancel();
		if (
			!text ||
			!aborted ||
			paused ||
			!ctx.isIdle() ||
			ctx.hasPendingMessages() ||
			ctx.ui.getEditorText() !== text
		)
			return;
		// Consume exactly once. Pi restores steering then follow-ups, joined by blank lines.
		ctx.ui.setEditorText("");
		try {
			pi.sendUserMessage(text);
		} catch (error) {
			ctx.ui.setEditorText(text);
			throw error;
		}
	});
	return {
		cancel,
		submit(ctx: ExtensionContext) {
			if (pending !== undefined) return true;
			if (paused || ctx.isIdle() || !ctx.hasPendingMessages() || ctx.ui.getEditorText() !== "") return false;
			// The TUI's abort handler synchronously dequeues into the editor. Leave the
			// text visible until idle. Escape or a user edit cancels automatic delivery.
			ctx.abort();
			pending = ctx.ui.getEditorText() || undefined;
			return true;
		},
	};
}

export default function forceQueue(pi: ExtensionAPI) {
	const queue = queueController(pi);
	pi.on("session_start", (_, ctx) => {
		if (ctx.mode !== "tui") return;
		ctx.ui.setEditorComponent((tui, theme, kb) => {
			class QueueEditor extends CustomEditor {
				override handleInput(data: string) {
					if (kb.matches(data, "app.interrupt") || kb.matches(data, "app.clear")) queue.cancel();
					if (kb.matches(data, "tui.input.submit") && queue.submit(ctx)) return;
					super.handleInput(data);
				}
			}
			return new QueueEditor(tui, theme, kb);
		});
	});
}
