import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import background from "../extensions/background-terminals/index.ts";
import usage from "../extensions/usage/index.ts";
import { harness } from "./support.ts";

test(
	"background completion during quota pause is delivered once with the next prompt",
	{ timeout: 8000 },
	async (t) => {
		const h = harness();
		const tools = new Map<string, any>();
		h.pi.registerTool = (tool) => {
			tools.set(tool.name, tool);
		};
		h.pi.registerMessageRenderer = () => {};
		h.ctx.cwd = tmpdir();
		h.ctx.hasUI = false;
		const ready = Promise.withResolvers<void>();
		const results: unknown[] = [];
		h.pi.sendMessage = (_, options) => {
			results.push(options);
			ready.resolve();
		};
		background(h.pi);
		await h.fire("session_start");
		t.after(async () => {
			await h.fire("session_shutdown");
		});
		const start = (command: string) =>
			tools.get("bg_start").execute("id", { command, title: "fixture" }, undefined, undefined, h.ctx);
		await start(`node -e "setTimeout(()=>console.log(42),100)"`);
		h.pi.events.emit("usage:pause", true);
		await assert.rejects(start("echo blocked"), /paused/);
		await ready.promise;
		await h.fire("agent_settled");
		assert.deepEqual(results, [{ deliverAs: "nextTurn", triggerTurn: false }]);
	},
);

test(
	"SDK stops between the last tool result and the next model call and saves a summary",
	{ timeout: 10000 },
	async (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-quota-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const fake = fauxProvider({
			provider: "openai-codex",
			models: [{ id: "offline-check" }],
			tokensPerSecond: 100000,
		});
		const modelRuntime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
		});
		modelRuntime.registerNativeProvider(fake.provider);
		const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 2 }, cacheWarming: "off" });
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir: cwd,
			settingsManager,
			noExtensions: true,
			noContextFiles: true,
			noThemes: true,
			noSkills: true,
			noPromptTemplates: true,
			extensionFactories: [usage],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			modelRuntime,
			model: fake.getModel(),
			tools: ["ls"],
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
			resourceLoader,
		});
		t.after(() => session.dispose());
		const saved = Promise.withResolvers<void>();
		const notices: string[] = [];
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				setFooter() {},
				setStatus() {},
				getEditorText: () => "",
				onTerminalInput: () => () => {},
				notify(message: string) {
					notices.push(message);
					saved.resolve();
				},
			} as unknown as ExtensionUIContext,
			onError: (err) => saved.reject(err),
		});
		const extra: string[] = [];
		const checkpoint = (context: { messages: readonly unknown[] }, options?: { signal?: AbortSignal }) => {
			if (!options?.signal?.aborted) extra.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("Handoff summary.");
		};
		fake.setResponses([
			fauxAssistantMessage("First response."),
			async (_, options, _state, model) => {
				await options?.onResponse?.(
					{
						status: 200,
						headers: {
							"x-codex-primary-used-percent": "95",
							"x-codex-primary-reset-at": String(Math.ceil(Date.now() / 1000) + 120),
						},
					},
					model,
				);
				return fauxAssistantMessage(fauxToolCall("ls", { path: "." }), { stopReason: "toolUse" });
			},
			checkpoint,
			checkpoint,
			checkpoint,
		]);
		await session.prompt("Earlier task.");
		await session.prompt("List files and continue.");
		await saved.promise;
		assert.match(notices.join(" "), /Handoff saved/);
		const branch = session.sessionManager.getBranch();
		const stops = branch.flatMap((e) =>
			e.type === "message" && e.message.role === "assistant" ? [e.message.stopReason] : [],
		);
		// Pi can persist an aborted assistant marker after the tool batch. No further work may run.
		assert.deepEqual(
			stops.filter((reason) => reason !== "aborted"),
			["stop", "toolUse"],
		);
		assert.ok(extra.length > 0 && extra.every((request) => request.includes("Save a handoff for a quota pause")));
		assert.ok(branch.some((e) => e.type === "message" && e.message.role === "toolResult" && !e.message.isError));
		assert.ok(branch.some((e) => e.type === "compaction" && e.summary.includes("summary")));
	},
);
