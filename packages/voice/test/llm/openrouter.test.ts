import { openRouter, readSse, toBody, toEvents } from '../../src/llm/openrouter';
import type { LlmEvent } from '../../src/types/llm';

const collect = async <T>(items: AsyncIterable<T>) => {
	const out: T[] = [];
	for await (const item of items) out.push(item);
	return out;
};
async function* bytes(...parts: (string | Uint8Array)[]) {
	for (const part of parts) yield typeof part === 'string' ? new TextEncoder().encode(part) : part;
}

test('readSse joins events split across reads, even mid-character, and stops at [DONE]', async () => {
	const hindi = new TextEncoder().encode('data: {"t":"नमस्ते"}\n\n');
	const payloads = await collect(
		readSse(bytes(': OPENROUTER PROCESSING\n\n', hindi.slice(0, 15), hindi.slice(15), 'data: {"t":2}\r\n\r\ndata: [DONE]\n\n', 'data: {"t":3}\n\n')),
	);
	expect(payloads).toEqual(['{"t":"नमस्ते"}', '{"t":2}']);
});

test('toEvents streams text, assembles tool calls from pieces, and reports usage last', async () => {
	const chunks = [
		{ choices: [{ delta: { content: 'Let me check.' } }] },
		{ choices: [{ delta: { tool_calls: [{ index: 1, id: 'b', function: { name: 'menu', arguments: '' } }] } }] },
		{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'book', arguments: '{"nig' } }] } }] },
		{ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'hts":2}' } }] } }] },
		{ choices: [{ delta: { tool_calls: [{ index: 2, id: 'c', function: { name: 'bad', arguments: '{oops' } }] } }] },
		{ choices: [], usage: { prompt_tokens: 120, completion_tokens: 9 } },
	];
	const events = await collect(toEvents(collectStrings(chunks.map((chunk) => JSON.stringify(chunk)))));
	expect(events).toEqual<LlmEvent[]>([
		{ type: 'text', text: 'Let me check.' },
		{ type: 'tool_call', toolCallId: 'a', toolName: 'book', input: { nights: 2 } },
		{ type: 'tool_call', toolCallId: 'b', toolName: 'menu', input: {} },
		{ type: 'tool_call', toolCallId: 'c', toolName: 'bad', input: '{oops' },
		{ type: 'usage', inputTokens: 120, outputTokens: 9 },
	]);
});

test('toEvents throws on an error chunk mid-stream', async () => {
	await expect(collect(toEvents(collectStrings([JSON.stringify({ error: { code: 402, message: 'Insufficient credits' } })])))).rejects.toThrow(
		'LLM stream failed: 402 Insufficient credits',
	);
});

test('toBody keeps system messages separate, caps output, routes by latency, and maps tool turns', () => {
	const body = toBody(
		{
			messages: [
				{ role: 'system', content: 'one' },
				{ role: 'system', content: 'two' },
				{ role: 'user', content: 'hi' },
				{ role: 'assistant', content: '', toolCalls: [{ toolCallId: 'a', toolName: 'menu', input: { q: 'x' } }] },
				{ role: 'tool', toolCallId: 'a', content: '{"ok":true}' },
			],
			tools: [{ name: 'menu', description: 'Search the menu', parameters: { type: 'object' } }],
			temperature: 0.7,
		},
		{ model: 'm', routing: { sort: 'latency' }, maxOutputTokens: 1000 },
	);
	expect(body).toEqual({
		model: 'm',
		messages: [
			{ role: 'system', content: 'one' },
			{ role: 'system', content: 'two' },
			{ role: 'user', content: 'hi' },
			{ role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'menu', arguments: '{"q":"x"}' } }] },
			{ role: 'tool', tool_call_id: 'a', content: '{"ok":true}' },
		],
		tools: [{ type: 'function', function: { name: 'menu', description: 'Search the menu', parameters: { type: 'object' } } }],
		temperature: 0.7,
		max_tokens: 1000,
		stream: true,
		stream_options: { include_usage: true },
		provider: { sort: 'latency' },
	});
	expect(toBody({ messages: [] }, { model: 'm', routing: null, maxOutputTokens: 5 })).not.toHaveProperty('provider');
});

// Calls the real OpenRouter, so it runs only with a key:
//   node --env-file=../../backend/dev.env node_modules/jest/bin/jest.js test/llm
const key = process.env.OPENROUTER_API_KEY;
(key ? test : test.skip)(
	'openRouter streams a reply and a tool call from the real API',
	async () => {
		const llm = openRouter({ apiKey: key! });
		const text = await collect(llm.stream({ messages: [{ role: 'user', content: 'Say only the word: hello' }], temperature: 0 }, undefined));
		expect(text.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('').toLowerCase()).toContain('hello');
		expect(text.at(-1)).toEqual({ type: 'usage', inputTokens: expect.any(Number), outputTokens: expect.any(Number) });

		const tools = [{ name: 'get_time', description: 'The current time at the hotel', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }];
		const called = await collect(llm.stream({ messages: [{ role: 'user', content: 'What time is it in Goa? Use the tool.' }], tools, temperature: 0 }, undefined));
		expect(called).toContainEqual({ type: 'tool_call', toolCallId: expect.any(String), toolName: 'get_time', input: { city: expect.stringMatching(/goa/i) } });
	},
	60000,
);

async function* collectStrings(items: string[]) {
	yield* items;
}
