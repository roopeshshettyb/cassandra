import type { ZodType } from 'zod';

export type Awaitable<T> = T | Promise<T>;

// Same fields as the backend's ToolCallRecord, so stored messages need no conversion.
export interface ToolCall {
	toolName: string;
	toolCallId: string;
	input: Record<string, unknown>;
	output?: unknown;
	error?: string;
}

export interface Tool<Ctx = unknown> {
	name: string;
	description: string;
	schema: ZodType;
	run(args: any, ctx: Ctx): unknown;
}

export type LlmMessage =
	| { role: 'system' | 'user'; content: string }
	| { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
	| { role: 'tool'; toolCallId: string; content: string };

export interface LlmTool {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

export interface LlmRequest {
	messages: LlmMessage[];
	tools?: LlmTool[];
	model?: string;
	signal?: AbortSignal;
}

export type LlmEvent =
	| { type: 'text'; text: string }
	| { type: 'tool_call'; toolCallId: string; toolName: string; input: Record<string, unknown> }
	| { type: 'usage'; model: string; inputTokens: number; outputTokens: number };

export interface LlmProvider {
	model: string;
	// ctx lets a provider pick a per-customer API key.
	stream(request: LlmRequest, ctx: unknown): AsyncIterable<LlmEvent>;
}
