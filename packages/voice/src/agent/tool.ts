import { z, type ZodType } from 'zod';
import type { LlmTool, Tool, ToolCall, TurnContext } from '../types/llm';

// Kept from LangChain's ToolNode, which the agents were tuned against: the model reads a failed call as this text.
export const TOOL_ERROR_SUFFIX = '\n Please fix your mistakes.';

// Infers args from the schema, so run is typed without restating it.
export function tool<S extends ZodType, Ctx = unknown>(definition: {
	name: string;
	description: string;
	schema: S;
	run(args: z.output<S>, ctx: Ctx, turn: TurnContext): unknown;
}): Tool<Ctx> {
	return definition;
}

const described = new WeakMap<Tool<any>, LlmTool>();

// Converted once per tool object, so a tools function that returns the same objects every turn pays nothing.
export function describeTool(t: Tool<any>): LlmTool {
	const cached = described.get(t);
	if (cached) return cached;
	const { $schema: _, ...parameters } = z.toJSONSchema(t.schema, { io: 'input' }) as Record<string, unknown>;
	const result = { name: t.name, description: t.description, parameters };
	described.set(t, result);
	return result;
}

export interface ToolOutcome {
	// Stored on the message.
	record: ToolCall;
	// What the model reads back.
	modelText: string;
}

// Never throws: a bad argument or a throwing tool becomes an error the model can read.
export async function runTool<Ctx>(
	t: Tool<Ctx> | undefined,
	call: { toolCallId: string; toolName: string; input: unknown },
	ctx: Ctx,
	turn: TurnContext,
): Promise<ToolOutcome> {
	const input = isPlainObject(call.input) ? call.input : {};
	const base = { toolName: call.toolName, toolCallId: call.toolCallId, input };
	let error: string;
	if (!t) {
		error = `Unknown tool ${call.toolName}`;
	} else {
		const parsed = t.schema.safeParse(call.input);
		if (!parsed.success) {
			error = `Invalid arguments: ${z.prettifyError(parsed.error)}`;
		} else {
			try {
				const output = await t.run(parsed.data, ctx, turn);
				return { record: { ...base, output }, modelText: typeof output === 'string' ? output : JSON.stringify(output ?? null) };
			} catch (e) {
				error = e instanceof Error ? e.message : String(e);
			}
		}
	}
	return { record: { ...base, error }, modelText: `Error: ${error}${TOOL_ERROR_SUFFIX}` };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
