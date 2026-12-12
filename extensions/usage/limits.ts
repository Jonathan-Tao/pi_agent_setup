import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type Window = { name: "primary" | "secondary"; remaining: number; minutes?: number; reset?: number };
const names = ["primary", "secondary"] as const;
function numeric(value: unknown) {
	if (typeof value !== "number" && !(typeof value === "string" && /^\d+(\.\d+)?$/.test(value))) return;
	const n = Number(value);
	return Number.isFinite(n) && n >= 0 ? n : undefined;
}
export function limits(data: unknown, headers = false): Window[] {
	if (!data || typeof data !== "object") return [];
	const source = data as Record<string, unknown>;
	const windows: Window[] = [];
	for (const name of names) {
		const field = (key: string) =>
			headers
				? source[`x-codex-${name}-${key.replaceAll("_", "-")}`]
				: (source[name] as Record<string, unknown> | undefined)?.[key];
		const used = numeric(field("used_percent"));
		if (used === undefined || used > 100) continue;
		const seconds = numeric(field("reset_at") ?? field("resets_at"));
		const reset = seconds && seconds < 1e11 ? seconds * 1000 : undefined;
		if (reset && reset <= Date.now()) continue;
		windows.push({ name, remaining: 100 - used, minutes: numeric(field("window_minutes")), reset });
	}
	return windows;
}
export function observe(pi: ExtensionAPI, update: (values: Window[]) => void) {
	pi.on("after_provider_response", (e, ctx) => {
		if (ctx.model?.provider === "openai-codex") update(limits(e.headers, true));
	});
	pi.on("provider_stream_event", (e) => {
		if (e.provider !== "openai-codex") return;
		const raw = e.data as { type?: string; rate_limits?: unknown } | undefined;
		if (raw?.type === "codex.rate_limits") update(limits(raw.rate_limits));
	});
}
export function format(w: Window, now = Date.now()) {
	const m = w.minutes;
	const label = !m ? w.name : m === 10080 ? "Week" : m % 60 ? `${m}m` : `${m / 60}h`;
	if (w.reset && w.reset <= now) return `${label} ?`;
	const left = `${label} ${Number(w.remaining.toFixed(1))}%`;
	if (!w.reset) return `${left} ↻ ?`;
	const t = Math.ceil((w.reset - now) / 60000);
	return `${left} ↻ ${t >= 1440 ? `${Math.floor(t / 1440)}d${Math.floor((t % 1440) / 60)}h` : t >= 60 ? `${Math.floor(t / 60)}h${t % 60}m` : `${t}m`}`;
}
