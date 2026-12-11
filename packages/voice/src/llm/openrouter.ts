import { OPENROUTER_DEFAULTS } from '../constants/agent';
import type { Awaitable, LlmEvent, LlmMessage, LlmProvider, LlmRequest } from '../types/llm';

export interface OpenRouterOptions<Ctx = unknown> {
	// A function is called per request with the turn's ctx, to use a different key per customer. Never logged.
	apiKey: string | ((ctx: Ctx) => Awaitable<string>);
	// Default 'google/gemini-3.1-flash-lite'.
	model?: string;
	// Any OpenAI-compatible chat completions endpoint. Default 'https://openrouter.ai/api/v1'.
	baseUrl?: string;
	// Sent as OpenRouter's `provider` field. Default { sort: 'latency' }: with default routing one upstream took 3 to 15 s
	// for a tool call that another answered in about 1 s. Pass null for an endpoint that is not OpenRouter.
	routing?: Record<string, unknown> | null;
	// Sent as max_tokens on every request. Default 1000: uncapped requests asked for 65,536 tokens and were refused
	// whole when the balance ran low.
	maxOutputTokens?: number;
}

interface BodyDefaults {
	model: string;
	routing: Record<string, unknown> | null;
	maxOutputTokens: number;
}

export function openRouter<Ctx = unknown>(options: OpenRouterOptions<Ctx>): LlmProvider {
	if (!options.apiKey) throw new Error('openRouter needs an apiKey');
	const defaults: BodyDefaults = {
		model: options.model ?? OPENROUTER_DEFAULTS.model,
		routing: options.routing === undefined ? OPENROUTER_DEFAULTS.routing : options.routing,
		maxOutputTokens: options.maxOutputTokens ?? OPENROUTER_DEFAULTS.maxOutputTokens,
	};
	const url = `${(options.baseUrl ?? OPENROUTER_DEFAULTS.baseUrl).replace(/\/+$/, '')}/chat/completions`;
	return {
		model: defaults.model,
		async *stream(request, ctx) {
			const apiKey = typeof options.apiKey === 'function' ? await options.apiKey(ctx as Ctx) : options.apiKey;
			const response = await fetch(url, {
				method: 'POST',
				signal: request.signal,
				headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
				body: JSON.stringify(toBody(request, defaults)),
			});
			// Status and the start of the body only, never the headers, so the key cannot reach a log.
			if (!response.ok || !response.body) throw new Error(`LLM request failed with ${response.status}: ${(await response.text()).slice(0, 500)}`);
			yield* toEvents(readSse(response.body));
		},
	};
}

// Each system string stays its own system message, in order, as the tuned prompts were sent through LangChain.
export function toBody(request: LlmRequest, defaults: BodyDefaults): Record<string, unknown> {
	return {
		model: request.model ?? defaults.model,
		messages: request.messages.map(toWireMessage),
		...(request.tools?.length && {
			tools: request.tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })),
		}),
		...(request.temperature !== undefined && { temperature: request.temperature }),
		max_tokens: defaults.maxOutputTokens,
		stream: true,
		stream_options: { include_usage: true },
		...(defaults.routing && { provider: defaults.routing }),
	};
}

function toWireMessage(message: LlmMessage): Record<string, unknown> {
	if (message.role === 'tool') return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
	if (message.role === 'assistant' && message.toolCalls?.length) {
		return {
			role: 'assistant',
			content: message.content,
			tool_calls: message.toolCalls.map((call) => ({
				id: call.toolCallId,
				type: 'function',
				function: { name: call.toolName, arguments: JSON.stringify(call.input) },
			})),
		};
	}
	return { role: message.role, content: message.content };
}

// The data payloads of a server-sent event stream, one string per event, until [DONE].
export async function* readSse(body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buffer = '';
	for await (const bytes of body as AsyncIterable<Uint8Array>) {
		buffer += decoder.decode(bytes, { stream: true });
		const blocks = buffer.split(/\r?\n\r?\n/);
		buffer = blocks.pop() ?? '';
		for (const block of blocks) {
			const data = dataOf(block);
			if (data === '[DONE]') return;
			if (data !== null) yield data;
		}
	}
	const data = dataOf(buffer + decoder.decode());
	if (data !== null && data !== '[DONE]') yield data;
}

// Lines starting with ':' are comments, such as OpenRouter's keep-alives. Other fields are ignored.
function dataOf(block: string): string | null {
	const lines = block
		.split(/\r?\n/)
		.filter((line) => line.startsWith('data:'))
		.map((line) => line.slice(line.startsWith('data: ') ? 6 : 5));
	return lines.length > 0 ? lines.join('\n') : null;
}

// Text is yielded as it arrives. Tool calls arrive in pieces keyed by index, so they are yielded once the stream ends.
// Usage comes in the last chunk, which has no choices.
export async function* toEvents(payloads: AsyncIterable<string>): AsyncGenerator<LlmEvent> {
	const calls = new Map<number, { id: string; name: string; args: string }>();
	let usage: { inputTokens: number; outputTokens: number } | null = null;
	for await (const payload of payloads) {
		const chunk = JSON.parse(payload);
		if (chunk.error) throw new Error(`LLM stream failed: ${chunk.error.code ?? ''} ${chunk.error.message ?? ''}`.trim());
		const delta = chunk.choices?.[0]?.delta;
		if (typeof delta?.content === 'string' && delta.content) yield { type: 'text', text: delta.content };
		for (const piece of delta?.tool_calls ?? []) {
			const call = calls.get(piece.index) ?? { id: '', name: '', args: '' };
			call.id ||= piece.id ?? '';
			call.name ||= piece.function?.name ?? '';
			call.args += piece.function?.arguments ?? '';
			calls.set(piece.index, call);
		}
		if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens ?? 0, outputTokens: chunk.usage.completion_tokens ?? 0 };
	}
	for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
		yield { type: 'tool_call', toolCallId: call.id, toolName: call.name, input: parseArgs(call.args) };
	}
	if (usage) yield { type: 'usage', ...usage };
}

// '' is a call with no arguments. Arguments that are not JSON go through as the raw string for the agent to reject.
function parseArgs(args: string): unknown {
	if (!args.trim()) return {};
	try {
		return JSON.parse(args);
	} catch {
		return args;
	}
}
