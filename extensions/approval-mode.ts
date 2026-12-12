import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";

const safe = new Set(["read", "grep", "find", "ls", "question", "pdf", "google_search", "bg_status", "bg_list"]);
const blocked = [
	/\brm\s+(-[a-z]*r[a-z]*f|--recursive).*(\s\/\s|\s\/$|\s~\/|\s\$HOME\b)/i,
	/\bmkfs(\.|$|\s)/i,
	/\bdd\s+.*\bof=\/dev\//i,
	/:\(\)\s*\{\s*:\|:&\s*\};?/i,
	/\bchmod\s+(-R\s+)?777\s+\//i,
	/\b(shutdown|reboot|poweroff|halt|userdel|deluser)\b/i,
];
export function protectedPath(cwd: string, path: string) {
	let target = resolve(cwd, path.replace(/^@/, "").replace(/^~(?=\/|$)/, homedir()));
	for (;;) {
		if (/^\/(proc|dev|sys)(\/|$)/.test(target)) return true;
		try {
			return /^\/(proc|dev|sys)(\/|$)/.test(realpathSync(target));
		} catch {
			if (target === dirname(target)) return true;
			target = dirname(target);
		}
	}
}

export default function approval(pi: ExtensionAPI) {
	let ask = false;
	pi.registerFlag("approval", { type: "string", description: "Confirm commands and changes: ask or auto" });
	function set(ctx: ExtensionContext, next: boolean, save = true) {
		ask = next;
		if (save) pi.appendEntry("approval-mode", { mode: ask ? "ask" : "auto" });
		ctx.ui.setStatus("approval-mode", ask ? "approval: ask" : undefined);
	}
	function restore(ctx: ExtensionContext) {
		const entry = ctx.sessionManager
			.getBranch()
			.findLast((e) => e.type === "custom" && e.customType === "approval-mode");
		const saved = entry?.type === "custom" ? (entry.data as { mode?: string })?.mode : undefined;
		set(ctx, (pi.getFlag("approval") || saved) === "ask", false);
	}
	pi.on("session_start", (_, ctx) => restore(ctx));
	pi.on("session_tree", (_, ctx) => restore(ctx));
	pi.registerShortcut(Key.ctrlShift("a"), {
		description: "Toggle approvals",
		handler: async (ctx) => set(ctx, !ask),
	});
	pi.registerCommand("approval", {
		description: "Set approvals [ask|auto]",
		handler: async (args, ctx) => {
			const next = args.trim() || (await ctx.ui.select("Confirm commands and changes?", ["ask", "auto"]));
			if (next === "auto" || next === "ask") set(ctx, next === "ask");
			else if (next) ctx.ui.notify("Usage: /approval [ask|auto]", "warning");
		},
	});
	pi.on("tool_call", async ({ toolName, input }, ctx) => {
		if (safe.has(toolName)) return;
		const file = "path" in input ? String(input.path ?? "") : "";
		const command =
			["bash", "powershell", "bg_start"].includes(toolName) && "command" in input
				? String(input.command ?? "")
				: "";
		if (
			(["edit", "write"].includes(toolName) ||
				(toolName === "browser" && input.action === "screenshot" && file)) &&
			(!file || protectedPath(ctx.cwd, file))
		)
			return { block: true, reason: "Protected or missing path" };
		if (blocked.some((pattern) => pattern.test(command)) || /\bsudo\b/.test(command))
			return { block: true, reason: "Blocked system command" };
		if (!ask) return;
		const detail = command || file || JSON.stringify(input).slice(0, 500);
		if (!ctx.hasUI || !(await ctx.ui.confirm(`Allow ${toolName}?`, detail, { signal: ctx.signal }))) {
			return { block: true, reason: "Approval denied" };
		}
	});
}
