import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	parseFrontmatter,
	SessionManager,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { observe } from "../usage/limits.ts";
import webTools from "../web-tools.ts";
import type { Task } from "./tasks.ts";

const readOnly = ["read", "grep", "find", "ls", "google_search", "pdf"];
export function allowed(role: Task["agent"], active: string[]) {
	const names = role === "fast" ? readOnly : [...readOnly, "edit", "write", "bash"];
	return names.filter((name) => active.includes(name));
}

// Route child calls through the parent, including its approval and plan gates.
function proxies(ctx: ExtensionToolContext, names: string[]): ToolDefinition[] {
	return ctx.tools
		.filter((tool) => names.includes(tool.name))
		.map(({ name, label, description, parameters }) => ({
			name,
			label,
			description,
			parameters,
			promptSnippet: label,
			async execute(_id, args, signal) {
				const { result, isError } = await ctx.executeTool(name, args, { signal });
				return { ...result, isError };
			},
		}));
}

export function finalText(msg?: AssistantMessage) {
	if (!msg || msg.stopReason !== "stop")
		throw new Error(msg?.errorMessage || `Child stopped: ${msg?.stopReason ?? "no answer"}`);
	return msg.content
		.filter((p) => p.type === "text")
		.map((p) => p.text)
		.join("\n")
		.trim();
}

export async function runChild(pi: ExtensionAPI, ctx: ExtensionContext, request: Task, signal: AbortSignal) {
	signal.throwIfAborted();
	const { cwd, model } = ctx;
	if (!model) throw new Error("No active model");
	const role = request.agent;
	const { body } = parseFrontmatter(await readFile(join(getAgentDir(), "agents", `${role}.md`), "utf8"));
	const names = allowed(role, pi.getActiveTools());
	const nested = "executeTool" in ctx;
	const customTools = nested ? proxies(ctx as ExtensionToolContext, names) : [];
	// /btw is a command, so it has no executeTool. Register only read-only tools there.
	const tools = nested ? customTools.map((t) => t.name) : names;
	const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: getAgentDir(),
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		appendSystemPromptOverride: () => [body],
		extensionFactories: [
			(child) => {
				if (!nested) webTools(child);
				observe(child, (data) => {
					if (!signal.aborted && data.length) pi.events.emit("usage:child", data);
				});
				const native = ctx.modelRegistry.getRegisteredNativeProvider(model.provider);
				const config = ctx.modelRegistry.getRegisteredProviderConfig(model.provider);
				if (native) child.registerProvider(native);
				else if (config) child.registerProvider(model.provider, config);
			},
		],
	});
	await resourceLoader.reload();
	signal.throwIfAborted();
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		model,
		thinkingLevel: role === "fast" ? "low" : ctx.thinkingLevel,
		settingsManager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(cwd),
		tools,
		customTools,
	});
	const cancel = () => {
		void session.abort();
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		if (extensionsResult.errors.length) throw new Error(extensionsResult.errors[0].error);
		await session.bindExtensions({ mode: "print" });
		if (
			session.model?.id !== model.id ||
			session.model.provider !== model.provider ||
			session.getActiveToolNames().length !== tools.length ||
			session.getActiveToolNames().some((n) => !tools.includes(n))
		) {
			throw new Error("Unexpected child model or tool selection");
		}
		let last: AssistantMessage | undefined;
		session.subscribe((event) => {
			if (event.type !== "message_end" || event.message.role !== "assistant") return;
			last = event.message;
			if (!signal.aborted)
				pi.appendUsage({
					kind: "subagent",
					note: role,
					model: last.model,
					provider: last.provider,
					usage: last.usage,
				});
		});
		signal.throwIfAborted();
		await session.prompt(`Task: ${request.task}`, { expandPromptTemplates: false });
		signal.throwIfAborted();
		return finalText(last);
	} finally {
		signal.removeEventListener("abort", cancel);
		session.dispose();
	}
}
