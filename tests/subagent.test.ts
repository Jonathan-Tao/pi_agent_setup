import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { allowed, finalText } from "../extensions/subagent/session.ts";
import { dispatch, parseTasks } from "../extensions/subagent/tasks.ts";
import { protectedPath } from "../extensions/approval-mode.ts";

const active = ["read", "grep", "edit", "bash", "subagent", "bg_start", "browser"];
test("child permissions intersect the current selection and never include delegation", () => {
	assert.deepEqual(allowed("fast", active), ["read", "grep"]);
	assert.deepEqual(allowed("agent", active), ["read", "grep", "edit", "bash"]);
	assert.deepEqual(allowed("agent", []), []);
	assert.throws(() => parseTasks({ agent: "unknown", task: "bad" }));
	assert.throws(() => parseTasks({ tasks: [], chain: [] }));
	assert.throws(() => parseTasks({ tasks: Array(9).fill({ agent: "fast", task: "go" }) }));
	assert.ok(protectedPath("/tmp", "../proc/1/mem"));
	assert.ok(protectedPath("/tmp", "@/dev/null"));
});
test("all final blocks are collected and partial answers fail", () => {
	assert.equal(finalText(fauxAssistantMessage([fauxText("a"), fauxText("b")])), "a\nb");
	assert.throws(() => finalText(fauxAssistantMessage("partial", { stopReason: "length" })));
	assert.throws(
		() => finalText(fauxAssistantMessage("", { stopReason: "error", errorMessage: "no quota" })),
		/no quota/,
	);
});
test("one writer at a time, bounded readers, ordered partial failures", async () => {
	let active = 0,
		writers = 0,
		peak = 0,
		peakWriters = 0;
	const tasks = Array.from({ length: 8 }, (_, i) => ({ agent: i % 2 ? "fast" : "agent", task: String(i) }));
	const rows = await dispatch(
		{ tasks },
		new AbortController().signal,
		async ({ agent, task }) => {
			peak = Math.max(peak, ++active);
			if (agent === "agent") peakWriters = Math.max(peakWriters, ++writers);
			await setImmediate();
			active--;
			if (agent === "agent") writers--;
			if (task === "2") throw new Error("expected failure");
			return task;
		},
		() => {},
	);
	assert.equal(peak, 4);
	assert.equal(peakWriters, 1);
	assert.equal(rows[2].status, "failed");
	assert.deepEqual(
		rows.map((r) => r.task),
		tasks.map((t) => t.task),
	);
	assert.equal(rows.filter((r) => r.status === "done").length, 7);
});
test("chain replacement is literal. Failures and cancellation stop later steps", async () => {
	const chain = ["first", "use {previous}", "last"].map((task) => ({ agent: "fast", task }));
	const seen: string[] = [];
	const ctl = new AbortController();
	const rows = await dispatch(
		{ chain },
		ctl.signal,
		async (job) => {
			seen.push(job.task);
			if (seen.length > 1) throw new Error("stop");
			return "$&";
		},
		() => {},
	);
	assert.deepEqual(seen, ["first", "use $&"]);
	assert.deepEqual(
		rows.map((r) => r.status),
		["done", "failed", "skipped"],
	);
	const cancelled = await dispatch(
		{ chain },
		ctl.signal,
		async () => {
			ctl.abort();
			return "late";
		},
		() => {},
	);
	assert.deepEqual(
		cancelled.map((r) => r.status),
		["failed", "skipped", "skipped"],
	);
});
