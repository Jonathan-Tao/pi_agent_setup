import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	getCurrentSystemPrompt,
	getCurrentTools,
	InMemoryCredentialStore,
	InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage as answer,
	fauxProvider,
	fauxToolCall,
	fauxText,
} from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { harness } from "./support.ts";
import plan from "../extensions/plan-mode/index.ts";

const proposed = "Plan:\n\n1. Test the handoff.";
test("SDK: approved execution gets a fresh prompt and tools. Research inherits the model and cannot write", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-test-"));
	const cwd = join(agentDir, "work");
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = old;
		rmSync(agentDir, { recursive: true, force: true });
	});
	for (const file of ["AGENTS.md", "agents", "presets.json", "extensions"])
		symlinkSync(resolve(file), join(agentDir, file));
	copyFileSync(resolve("settings.json"), join(agentDir, "settings.json"));
	mkdirSync(cwd);
	const fake = fauxProvider({ models: [{ id: "test-parent", reasoning: true }], tokensPerSecond: 100000 });
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
	});
	modelRuntime.registerNativeProvider(fake.provider);
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
	await loader.reload();
	const errors: unknown[] = [];
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime,
		model: fake.getModel(),
		thinkingLevel: "high",
		settingsManager,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(cwd),
	});
	t.after(() => session.dispose());
	assert.deepEqual(extensionsResult.errors, []);
	const approvals: string[] = [];
	await session.bindExtensions({
		mode: "rpc",
		uiContext: {
			setStatus() {},
			notify() {},
			select: async () => "Execute plan",
			confirm: async (title: string) => {
				approvals.push(title);
				return title === "Allow subagent?";
			},
		} as unknown as ExtensionUIContext,
		onError: (e) => errors.push(e),
	});
	const initial = session.getActiveToolNames();
	assert.deepEqual(
		initial.toSorted(),
		[
			"read",
			"bash",
			"edit",
			"write",
			"ls",
			"grep",
			"find",
			"google_search",
			"pdf",
			"question",
			"bg_start",
			"bg_kill",
			"bg_status",
			"bg_list",
		].sort(),
	);
	assert.match(session.systemPrompt, /prefer `fd`/);
	assert.doesNotMatch(session.systemPrompt, /grok|cubemx|\bsubagent\b/i);
	await session.prompt("/preset delegate");
	const before = session.getActiveToolNames().toSorted();
	assert.ok(before.includes("subagent"));
	await session.prompt("/plan on");
	assert.ok(!session.getActiveToolNames().includes("bash"));
	const requests: { prompt: string; tools: string[]; level?: string; model: string }[] = [];
	const reply =
		(msg: ReturnType<typeof answer>): import("@earendil-works/pi-ai/providers/faux").FauxResponseFactory =>
		(context, options, _state, model) => {
			requests.push({
				prompt: getCurrentSystemPrompt(context.messages),
				tools: getCurrentTools(context.messages)
					.map((t) => t.name)
					.sort(),
				level: options?.reasoning,
				model: model.id,
			});
			return msg;
		};
	fake.setResponses([
		reply(answer(fauxToolCall("subagent", { agent: "fast", task: "Check files" }), { stopReason: "toolUse" })),
		reply(answer(fauxToolCall("ls", { path: "." }), { stopReason: "toolUse" })),
		reply(answer([fauxText("First"), fauxText("Second")])),
		reply(answer(proposed)),
		reply(answer("Finished.")),
	]);
	await session.prompt("Investigate.");
	await session.waitForIdle();
	assert.deepEqual(errors, []);
	const results = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(results[0]?.isError, false, JSON.stringify(results[0]?.content));
	assert.match(JSON.stringify(results[0]?.content), /First.*Second/);
	assert.equal(requests.length, 5);
	assert.match(requests[0].prompt, /Investigate only/);
	assert.deepEqual(requests[1].tools, ["find", "google_search", "grep", "ls", "pdf", "read"]);
	assert.equal(requests[1].level, "low");
	assert.ok(requests.every((r) => r.model === "test-parent"));
	assert.deepEqual(requests.at(-1)?.tools, before);
	assert.doesNotMatch(requests.at(-1)!.prompt, /Investigate only/);
	assert.match(requests.at(-1)!.prompt, /Planning has ended/);
	assert.deepEqual(session.getActiveToolNames().toSorted(), before);
	await session.prompt("/approval ask");
	const offset = requests.length;
	fake.setResponses([
		reply(
			answer(fauxToolCall("subagent", { agent: "agent", task: "Check permissions" }), { stopReason: "toolUse" }),
		),
		reply(answer(fauxToolCall("write", { path: "blocked.txt", content: "no" }), { stopReason: "toolUse" })),
		reply(answer("Denied")),
		reply(answer("Done")),
	]);
	await session.prompt("Check delegation.");
	assert.equal(requests[offset + 1]?.level, "high");
	assert.ok(requests[offset + 1].tools.includes("write"));
	assert.ok(!requests[offset + 1].tools.includes("subagent"));
	assert.deepEqual(approvals, ["Allow subagent?", "Allow write?"]);
	assert.deepEqual(errors, []);
});

test("startup applies the selected preset before the plan restriction", async () => {
	const h = harness();
	h.pi.getFlag = (name) => (name === "plan" ? true : "web-dev");
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = resolve(".");
	try {
		plan(h.pi);
	} finally {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = old;
	}
	await h.fire("session_start", { reason: "startup" });
	assert.deepEqual(h.tools(), ["read", "subagent"]);
	await h.command("plan", "off");
	assert.deepEqual(h.tools(), ["read", "edit", "subagent", "browser"]);
});

const turn = {
	outcome: "completed",
	message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: proposed }] },
	toolResults: [],
};
test("plan gate, tree navigation, disabled tools, cancellation and fresh handoff retry", async () => {
	const h = harness();
	plan(h.pi);
	await h.fire("session_start", { reason: "startup" });
	await h.command("plan", "on");
	const branch = h.entries.slice();
	assert.deepEqual(h.tools(), ["read", "subagent"]);
	for (const name of ["bash", "edit", "browser", "unknown", "pdf"])
		assert.ok((await h.fire("tool_call", { toolName: name }))?.block);
	const mixed = {
		tasks: [
			{ agent: "fast", task: "a" },
			{ agent: "agent", task: "b" },
		],
	};
	assert.ok((await h.fire("tool_call", { toolName: "subagent", input: mixed }))?.block);
	assert.equal(
		await h.fire("tool_call", { toolName: "subagent", input: { agent: "fast", task: "read" } }),
		undefined,
	);
	await h.command("preset", "web-dev");
	assert.ok(!h.tools().includes("browser"));
	await h.command("plan", "off");
	assert.deepEqual(h.tools(), ["read", "edit", "subagent"]);
	h.entries.splice(0, h.entries.length, ...branch);
	await h.fire("session_tree");
	assert.deepEqual(h.tools(), ["read", "subagent"]);
	h.entries.length = 0;
	await h.fire("session_tree");
	assert.deepEqual(h.tools(), ["read", "edit", "subagent"]);
	h.entries.push(...branch);
	await h.fire("session_tree");
	h.ctx.ui.select = async () => "Execute plan (clear planning context)";
	await h.fire("turn_end", turn);
	await h.fire("agent_settled", { aborted: true });
	assert.equal(h.sent.length, 0);
	await h.fire("turn_end", turn);
	await h.fire("agent_settled", { aborted: false });
	assert.deepEqual(h.sent, ["/plan-execute-clear"]);
	h.ctx.newSession = async () => ({ cancelled: true });
	await h.command("plan-execute-clear");
	assert.ok(!h.tools().includes("edit"));
	h.ctx.newSession = async (opts: any) => {
		await opts.setup({
			appendCustomEntry(_key: string, state: any) {
				assert.equal(state.enabled, false);
			},
		});
		await opts.withSession({ sendUserMessage: (text: string) => h.sent.push(text) });
		return { cancelled: false };
	};
	await h.command("plan-execute-clear");
	assert.ok(h.sent[1].includes(proposed));
});
