import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { visibleWidth } from "@earendil-works/pi-tui";
import { format, limits } from "../extensions/usage/limits.ts";
import usage, { deadline } from "../extensions/usage/index.ts";
import { queueController } from "../extensions/force-queued-message.ts";
import subagents from "../extensions/subagent/index.ts";
import { harness } from "./support.ts";

const now = 2_000_000_000_000;
const batch = { outcome: "completed", toolResults: [{ toolName: "read" }] };
const stream = {
	provider: "openai-codex",
	data: {
		type: "codex.rate_limits",
		rate_limits: {
			primary: { used_percent: 95, window_minutes: 300, reset_at: now / 1000 + 30 },
			secondary: { used_percent: 98.5, window_minutes: 10080, reset_at: now / 1000 + 60 },
		},
	},
};

test("Codex HTTP and WebSocket metadata use remaining quota and the last limiting reset", () => {
	const list = limits(stream.data.rate_limits);
	assert.equal(deadline(list), now + 60000);
	assert.equal(format(list[1], now), "Week 1.5% ↻ 1m");
	assert.equal(limits({ "x-codex-primary-used-percent": "95.5" }, true)[0].remaining, 4.5);
	assert.equal(deadline(limits({ primary: { used_percent: 96 } })), undefined);
	for (const used_percent of [null, -1, 101, "bad", "", Infinity])
		assert.deepEqual(limits({ primary: { used_percent } }), []);
});

test("footer handles narrow screens and unknown limits without reporting dollars", async () => {
	const h = harness();
	usage(h.pi);
	let footer: any;
	h.ctx.cwd = "/project/🪐";
	h.ctx.getContextUsage = () => ({ percent: 40, contextWindow: 400000 });
	h.pi.getThinkingLevel = () => "high";
	h.ctx.ui.setFooter = (factory: Function) => {
		footer = factory(
			{ requestRender() {} },
			{ fg: (_: string, t: string) => t },
			{
				onBranchChange: () => () => {},
				getGitBranch: () => "main",
				getExtensionStatuses: () => new Map(),
			},
		);
	};
	await h.fire("session_start");
	try {
		assert.match(footer.render(120)[1], /Quota \?/);
		await h.fire("provider_stream_event", stream);
		assert.match(footer.render(120)[1], /5h 5%.*Week 1.5%/);
		for (const width of [1, 4, 25, 80, 120])
			for (const line of footer.render(width)) {
				assert.ok(visibleWidth(line) <= width);
				assert.doesNotMatch(line, /\$/);
			}
	} finally {
		footer.dispose();
	}
});

for (const mode of [
	"on",
	"default",
	"off",
	"shutdown",
	"draft",
	"escape",
	"dialog",
	"branch",
	"unknown",
	"error",
	"question",
	"model",
	"input",
]) {
	test(`quota handoff: ${mode}`, async (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
		const h = harness();
		let input: (data: string) => void = () => {};
		h.ctx.ui.onTerminalInput = (fn: typeof input) => {
			input = fn;
			return () => {};
		};
		const pauses: boolean[] = [];
		h.pi.events.on("usage:pause", (p) => pauses.push(p as boolean));
		usage(h.pi);
		await h.fire("session_start");
		let aborted = 0,
			compacted = 0;
		h.ctx.abort = () => aborted++;
		h.ctx.compact = (opts: any) => {
			compacted++;
			assert.match(opts.customInstructions, /approved plan/);
			if (mode === "error") opts.onError(new Error("out of quota"));
			else opts.onComplete({ summary: "checkpoint" });
		};
		if (mode !== "default") await h.command("continue", "on");
		if (mode === "unknown")
			await h.fire("after_provider_response", { headers: { "x-codex-primary-used-percent": "95" } });
		else await h.fire("provider_stream_event", stream);
		assert.equal(pauses.at(-1), true);
		await h.fire("turn_end", mode === "question" ? { ...batch, toolResults: [{ toolName: "question" }] } : batch);
		assert.equal(aborted, 1);
		await h.fire("agent_settled", { aborted: true });
		await setImmediate();
		assert.equal(compacted, 1);
		assert.equal(h.entries.at(-1).data.status, mode === "error" ? "transcript" : "saved");
		if (mode === "shutdown") await h.fire("session_shutdown");
		if (mode === "off") await h.command("continue", "off");
		if (mode === "draft") h.ctx.ui.setEditorText("do not send");
		if (mode === "escape") input("\x1b");
		if (mode === "dialog") await h.fire("ui_prompt_start");
		if (mode === "branch") await h.fire("session_tree");
		if (mode === "model") await h.fire("model_select");
		if (mode === "input") await h.fire("before_agent_start", { messageType: "user" });
		t.mock.timers.tick(35000);
		assert.equal(h.sent.length, 0);
		t.mock.timers.tick(30000);
		t.mock.timers.tick(90000);
		assert.equal(h.sent.length, mode === "on" ? 1 : 0);
	});
}

test("quota blocks new children and does not resume a finished answer", async () => {
	const h = harness();
	let tool: any;
	h.pi.registerTool = (t) => {
		tool = t;
	};
	subagents(h.pi);
	usage(h.pi);
	await h.fire("session_start");
	h.pi.events.emit("usage:child", limits(stream.data.rate_limits));
	await assert.rejects(tool.execute("id", {}, undefined, undefined, h.ctx), /paused/);
	await h.fire("turn_end", { outcome: "completed", toolResults: [] });
	await h.fire("agent_settled", { aborted: false });
	assert.equal(h.entries.length, 0);
});

for (const action of ["submit", "escape", "shutdown", "edit", "quota", "tree"]) {
	test(`forced queue: ${action}`, async () => {
		const h = harness();
		const q = queueController(h.pi);
		let busy = true;
		h.ctx.hasPendingMessages = () => busy;
		h.ctx.isIdle = () => !busy;
		h.ctx.abort = () => {
			busy = false;
			h.ctx.ui.setEditorText("steer 1\n\nsteer 2\n\nfollow up");
		};
		h.ctx.ui.setEditorText("draft");
		assert.equal(q.submit(h.ctx), false);
		h.ctx.ui.setEditorText("");
		assert.equal(q.submit(h.ctx), true);
		assert.equal(q.submit(h.ctx), true);
		if (action === "escape") q.cancel();
		if (action === "shutdown") await h.fire("session_shutdown");
		if (action === "tree") await h.fire("session_tree");
		if (action === "edit") h.ctx.ui.setEditorText("new draft");
		if (action === "quota") h.pi.events.emit("usage:pause", true);
		await h.fire("agent_settled", { aborted: true });
		await h.fire("agent_settled", { aborted: true });
		assert.deepEqual(h.sent, action === "submit" ? ["steer 1\n\nsteer 2\n\nfollow up"] : []);
		assert.equal(Boolean(h.ctx.ui.getEditorText()), action !== "submit");
	});
}
