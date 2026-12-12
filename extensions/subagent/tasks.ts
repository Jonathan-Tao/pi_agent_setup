import { Type } from "typebox";

const role = Type.Union([Type.Literal("fast"), Type.Literal("agent")]);
const task = Type.String({ minLength: 1 });
const batch = Type.Array(Type.Object({ agent: role, task }, { additionalProperties: false }), {
	minItems: 1,
	maxItems: 8,
});
export const schema = Type.Object(
	{
		agent: Type.Optional(role),
		task: Type.Optional(task),
		tasks: Type.Optional(batch),
		chain: Type.Optional(batch),
	},
	{ additionalProperties: false },
);
export type Task = { agent: "agent" | "fast"; task: string };
export function parseTasks(value: unknown) {
	const input = value as { agent?: string; task?: string; tasks?: Task[]; chain?: Task[] };
	const single = input.agent !== undefined || input.task !== undefined;
	const items = single ? [input as Task] : (input.tasks ?? input.chain);
	if (
		Number(single) + Number(input.tasks !== undefined) + Number(input.chain !== undefined) !== 1 ||
		!Array.isArray(items) ||
		!items.length ||
		items.length > 8 ||
		items.some((t) => !t || !["fast", "agent"].includes(t.agent) || typeof t.task !== "string" || !t.task.trim())
	) {
		throw new Error("Supply agent + task, tasks, or chain with 1–8 fast or agent tasks.");
	}
	return { items, chain: !!input.chain };
}

type Row = Task & {
	status: "queued" | "running" | "done" | "failed" | "skipped";
	output: string;
	started?: number;
	ended?: number;
};
export async function dispatch(
	input: unknown,
	signal: AbortSignal,
	run: (task: Task) => Promise<string>,
	progress: (rows: Row[]) => void,
) {
	const { items, chain } = parseTasks(input);
	const rows: Row[] = items.map(({ agent, task }) => ({ agent, task, status: "queued", output: "" }));
	let previous = "";
	let stopped = false;
	async function perform(row: Row) {
		if (signal.aborted || stopped) {
			row.status = "skipped";
			return;
		}
		row.status = "running";
		row.started = Date.now();
		progress(rows);
		try {
			const task = chain ? row.task.replaceAll("{previous}", () => previous) : row.task;
			row.output = await run({ agent: row.agent, task });
			signal.throwIfAborted();
			if (!row.output.trim()) throw new Error("No final answer");
			row.status = "done";
			if (chain) previous = row.output;
		} catch (error) {
			row.status = "failed";
			row.output = error instanceof Error ? error.message : String(error);
			if (chain) stopped = true;
		} finally {
			row.ended = Date.now();
			progress(rows);
		}
	}
	// Only one worker can mutate the workspace. The other three are read-only.
	async function worker(queue: Row[]) {
		for (let row = queue.shift(); row; row = queue.shift()) await perform(row);
	}
	if (chain) await worker([...rows]);
	else {
		const readers = rows.filter((r) => r.agent === "fast");
		await Promise.all([
			worker(rows.filter((r) => r.agent === "agent")),
			worker(readers),
			worker(readers),
			worker(readers),
		]);
	}
	return rows;
}
export type Rows = Awaited<ReturnType<typeof dispatch>>;
