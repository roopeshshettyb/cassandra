import type { ZodType } from 'zod';
import type { Id, Message, Note } from './storage';

export type Awaitable<T> = T | Promise<T>;

// Same fields as the backend's ToolCallRecord, so stored messages need no conversion.
export interface ToolCall {
	toolName: string;
	toolCallId: string;
	input: Record<string, unknown>;
	output?: unknown;
	error?: string;
}

// What the agent knows about the turn in progress. Built once per turn from storage, then passed unchanged to
// prompt, to every tool, and with the reply to afterTurn, so all three see the same turn.
export interface TurnContext {
	chatId: Id;
	// The caller's message, trimmed, and the id storage gave it.
	message: string;
	messageId: Id;
	// Up to memory.historyLimit messages before this one, oldest first, with their tool calls.
	history: Message[];
	// The rolling summary of the messages older than history. null when memory.summary is off or none exists yet.
	summary: string | null;
	// Newest content per subject, subjects in the order they first appeared. content '' means the subject was cleared.
	notes: Note[];
	// The chat's language before this turn: the one detected from the previous reply.
	language: string | null;
}

// What prompt reads. For every turn it is that turn's TurnContext. The one exception is a speech-to-speech call's
// instructions, built once when the call opens: message is '', messageId is null, and chatId is null too when the caller
// has no chat yet.
export type PromptContext = Omit<TurnContext, 'chatId' | 'messageId'> & { chatId: Id | null; messageId: Id | null };

export interface AfterTurnContext extends TurnContext {
	// The reply exactly as it streamed to the client.
	reply: string;
}

export interface Tool<Ctx = unknown> {
	name: string;
	description: string;
	schema: ZodType;
	// args are already parsed by schema. The model never sees or writes ctx, so a tool can trust it for ownership checks.
	run(args: any, ctx: Ctx, turn: TurnContext): unknown;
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
	// Omitted means the provider's default. The agent sends 0.7 for replies, 0 for afterTurn, titles and evals, 0.2 for summaries.
	temperature?: number;
	signal?: AbortSignal;
}

export type LlmEvent =
	| { type: 'text'; text: string }
	// input is the model's arguments, JSON-parsed when they parse and the raw string when they do not. The agent validates it.
	| { type: 'tool_call'; toolCallId: string; toolName: string; input: unknown }
	// The agent prices usage by the model it asked for, so the event carries no model name.
	| { type: 'usage'; inputTokens: number; outputTokens: number };

export interface LlmProvider {
	model: string;
	// ctx lets a provider pick a per-customer API key.
	stream(request: LlmRequest, ctx: unknown): AsyncIterable<LlmEvent>;
}
