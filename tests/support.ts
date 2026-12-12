import { EventEmitter } from "node:events";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function harness() {
	const handlers = new Map<string, Function[]>();
	const commands = new Map<string, Function>();
	const entries: any[] = [];
	let active = ["read", "edit", "subagent"];
	let editor = "";
	const sent: string[] = [];
	const ctx: any = {
		mode: "tui",
		hasUI: true,
		model: { provider: "openai-codex", id: "test" },
		ui: {
			notify() {},
			setStatus() {},
			setFooter() {},
			onTerminalInput() {
				return () => {};
			},
			getEditorText: () => editor,
			setEditorText: (s: string) => {
				editor = s;
			},
		},
		sessionManager: {
			getBranch: () => entries,
			getSessionFile: () => "parent",
			getLeafId: () => String(entries.length),
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort() {},
	};
	const pi = {
		events: new EventEmitter(),
		on(name: string, fn: Function) {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
		registerCommand(name: string, options: { handler: Function }) {
			commands.set(name, options.handler);
		},
		registerFlag() {},
		registerShortcut() {},
		getFlag: () => undefined,
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
		sendUserMessage: (s: string) => sent.push(s),
		sendMessage: (message: { content: string }) => sent.push(message.content),
		getActiveTools: () => [...active],
		setActiveTools: (names: string[]) => {
			active = names;
		},
		getAllTools: () => ["read", "bash", "edit", "subagent", "browser", "pdf"].map((name) => ({ name })),
	} as unknown as ExtensionAPI;
	return {
		pi,
		entries,
		ctx,
		sent,
		tools: () => active,
		command: (name: string, args = "") => commands.get(name)!(args, ctx),
		async fire(name: string, event: object = {}) {
			let result;
			for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
			return result;
		},
	};
}
