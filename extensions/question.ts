import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function question(pi: ExtensionAPI) {
	pi.registerTool({
		name: "question",
		label: "Question",
		executionMode: "sequential",
		exposure: "model-only",
		description: "Ask for a decision or clarification. Omit options for free text.",
		promptSnippet: "Ask the user a question",
		promptGuidelines: ["Use question instead of guessing when you need a decision or clarification."],
		parameters: Type.Object({
			question: Type.String({ minLength: 1 }),
			options: Type.Optional(
				Type.Array(Type.Object({ label: Type.String(), description: Type.Optional(Type.String()) })),
			),
		}),
		async execute(_id, { question, options = [] }, signal, _update, ctx) {
			if (!ctx.hasUI) throw new Error("No interactive UI. Ask the user in your response.");
			const items = options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`);
			const other = "Type something…";
			const selection = items.length ? await ctx.ui.select(question, [...items, other], { signal }) : other;
			const answer = selection === other ? (await ctx.ui.input(question, "", { signal }))?.trim() : selection;
			return {
				content: [
					{ type: "text", text: answer ? `User answered: ${answer}` : "Question cancelled. Wait for user input." },
				],
				details: { question, answer: answer || null },
				terminate: !answer,
			};
		},
	});
}
