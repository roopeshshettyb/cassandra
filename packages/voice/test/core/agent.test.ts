import { z } from 'zod';
import { AgentError, createAgent, memoryStorage, tool, type AgentConfig, type ErrorEvent, type LlmEvent, type LlmProvider, type LlmRequest, type ServerEvents, type Storage, type UsageEvent } from '../../src';
import { cleanTitle, detectLanguage } from '../../src/agent/chat';
import { admitCalls } from '../../src/agent/loop';
import { currentNotes } from '../../src/memory';
import { attachSocketIo } from '../../src/socket-io';

type Ctx = { user: string };
const ctx: Ctx = { user: 'guest-1' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const text = (t: string): LlmEvent => ({ type: 'text', text: t });
const call = (toolName: string, input: unknown, toolCallId = `${toolName}-${JSON.stringify(input)}`): LlmEvent => ({ type: 'tool_call', toolCallId, toolName, input });
const usage: LlmEvent = { type: 'usage', inputTokens: 1000, outputTokens: 100 };

// Answers each request with the next scripted response for its purpose; replies use `replies`, everything else `other`.
function scripted(replies: LlmEvent[][], other: (request: LlmRequest) => LlmEvent[] = () => [text('ok')]): LlmProvider & { requests: LlmRequest[] } {
	const requests: LlmRequest[] = [];
	return {
		model: 'fake',
		requests,
		async *stream(request) {
			requests.push(request);
			yield* request.temperature === 0.7 ? (replies.shift() ?? [text('…')]) : other(request);
		},
	};
}

function agentWith(llm: LlmProvider, config: Partial<AgentConfig<Ctx>> = {}) {
	const storage = config.storage ?? memoryStorage<Ctx>();
	const errors: ErrorEvent<Ctx>[] = [];
	const spend: UsageEvent<Ctx>[] = [];
	const agent = createAgent<Ctx>({ llm, prompt: 'You are the front desk.', storage, onError: (e) => void errors.push(e), onUsage: (u) => void spend.push(u), ...config });
	return { agent, storage, errors, spend };
}

describe('invoke', () => {
	test('answers, streams, saves both messages, and the next turn sees history without the current message', async () => {
		const llm = scripted([[text('Hello'), text(' there.'), usage], [text('Two nights, noted.')]]);
		const { agent, storage, spend } = agentWith(llm, { pricing: { fake: { inputPerMillionTokens: 1, outputPerMillionTokens: 10 } } });
		const chunks: string[] = [];
		const first = await agent.invoke({ ctx, message: '  hi  ', onChunk: (c) => void chunks.push(c) });
		expect(first).toEqual({ chatId: expect.any(Number), reply: 'Hello there.', toolCalls: [], languageCode: 'en' });
		expect(chunks).toEqual(['Hello', ' there.']);
		await agent.invoke({ ctx, chatId: first.chatId, message: 'two nights' });

		const second = llm.requests[1].messages;
		expect(second.map((m) => m.role)).toEqual(['system', 'system', 'user']);
		expect(second[1].content).toBe('This is the context of the conversation so far: [Recent messages]\nUser: hi\n\nAssistant: Hello there.');
		expect(second[2].content).toBe('two nights');
		expect(await storage.readMessages(first.chatId, { limit: 10 }, ctx)).toHaveLength(4);
		expect(spend[0]).toMatchObject({ kind: 'llm', purpose: 'reply', model: 'fake', costUsd: 0.002, chatId: first.chatId, messageId: expect.any(Number) });
	});

	test('an array prompt is every system message, and the agent adds nothing to it', async () => {
		const llm = scripted([[text('ok')]]);
		const { agent } = agentWith(llm, { prompt: (_ctx, turn) => ['one', `language ${turn.language}`] });
		await agent.invoke({ ctx, message: 'hi' });
		expect(llm.requests[0].messages).toEqual([
			{ role: 'system', content: 'one' },
			{ role: 'system', content: 'language null' },
			{ role: 'user', content: 'hi' },
		]);
	});

	test('a tool gets parsed args, ctx and the turn, and its result goes back to the model', async () => {
		const seen: unknown[] = [];
		const book = tool({
			name: 'book',
			description: 'Book a room',
			schema: z.object({ nights: z.number().int() }),
			run: (args, c: Ctx, turn) => {
				seen.push({ args, user: c.user, chatId: turn.chatId, message: turn.message });
				return { booked: true };
			},
		});
		const llm = scripted([[call('book', { nights: 2 })], [text('Booked.')]]);
		const { agent } = agentWith(llm, { tools: [book] });
		const result = await agent.invoke({ ctx, message: 'book 2 nights' });
		expect(seen).toEqual([{ args: { nights: 2 }, user: 'guest-1', chatId: result.chatId, message: 'book 2 nights' }]);
		expect(llm.requests[1].messages.at(-1)).toEqual({ role: 'tool', toolCallId: 'book-{"nights":2}', content: '{"booked":true}' });
		expect(result.toolCalls).toEqual([{ toolName: 'book', toolCallId: 'book-{"nights":2}', input: { nights: 2 }, output: { booked: true } }]);
		expect(llm.requests[0].tools?.[0]).toMatchObject({ name: 'book', parameters: { type: 'object', properties: { nights: { type: 'integer' } } } });
	});

	test('bad arguments and a throwing tool become errors the model reads, and onError hears about them', async () => {
		const boom = tool({ name: 'boom', description: 'Fails', schema: z.object({}), run: () => { throw new Error('no rooms'); } });
		const strict = tool({ name: 'strict', description: 'Needs a date', schema: z.object({ date: z.string() }), run: () => 'ok' });
		const llm = scripted([[call('boom', {}), call('strict', { date: 5 })], [text('Sorry.')]]);
		const { agent, errors } = agentWith(llm, { tools: [boom, strict] });
		const { toolCalls } = await agent.invoke({ ctx, message: 'hi' });
		expect(toolCalls.map((c) => c.error)).toEqual(['no rooms', expect.stringContaining('Invalid arguments')]);
		expect(llm.requests[1].messages.slice(-2).map((m) => m.content)).toEqual(['Error: no rooms\n Please fix your mistakes.', expect.stringContaining('Invalid arguments')]);
		expect(errors.map((e) => e.stage)).toEqual(['tool', 'tool']);
	});

	test('reply-then-stop runs the tools of a spoken round and makes no further call', async () => {
		const menu = tool({ name: 'menu', description: 'Menu', schema: z.object({}), run: () => 'pasta' });
		const llm = scripted([[text('Let me check.'), call('menu', {})], [text('never')]]);
		const { agent } = agentWith(llm, { tools: [menu], stopAfterSpokenToolCall: true });
		const result = await agent.invoke({ ctx, message: 'menu?' });
		expect(llm.requests.filter((r) => r.temperature === 0.7)).toHaveLength(1);
		expect(result).toMatchObject({ reply: 'Let me check.', toolCalls: [{ toolName: 'menu', output: 'pasta' }] });
	});

	test('the budget refuses the seventh call and repeats, ends the turn, and the nudge answers a silent turn', async () => {
		const runs: unknown[] = [];
		const look = tool({ name: 'look', description: 'Look', schema: z.object({ n: z.number() }), run: ({ n }) => void runs.push(n) });
		const round = (from: number) => [0, 1, 2].map((i) => call('look', { n: from + i }));
		const llm = scripted([round(1), [...round(4), call('look', { n: 1 })], [text('Here is what I found.')]]);
		const { agent } = agentWith(llm, { tools: [look], maxToolCalls: 6, silenceNudge: 'Reply now.' });
		const result = await agent.invoke({ ctx, message: 'look' });
		expect(runs.sort()).toEqual([1, 2, 3, 4, 5, 6]);
		expect(result.reply).toBe('Here is what I found.');
		expect(llm.requests).toHaveLength(3);
		const nudge = llm.requests.at(-1)!;
		expect(nudge.tools).toBeUndefined();
		expect(nudge.messages[0]).toEqual({ role: 'system', content: 'You are the front desk.' });
		expect(nudge.messages.at(-1)).toEqual({ role: 'system', content: 'Reply now.' });
	});

	test('admitCalls counts refused calls too, as the backend did', () => {
		const calls = [1, 2, 3].map((n) => ({ toolCallId: '', toolName: 't', input: { n } }));
		expect(admitCalls({ maxToolCalls: 2 }, [], calls).map((a) => a.run)).toEqual([true, true, false]);
		expect(admitCalls({ maxToolCalls: 0 }, [], calls).every((a) => a.run)).toBe(true);
	});

	test('maxToolRounds ends the turn quietly with no extra model call, and no nudge unless one is set', async () => {
		const t = tool({ name: 't', description: 'T', schema: z.object({}), run: () => 'x' });
		const llm = scripted([[call('t', {}, 'a')], [call('t', {}, 'b')], [text('never')]]);
		const { agent, errors } = agentWith(llm, { tools: [t], maxToolRounds: 2 });
		const result = await agent.invoke({ ctx, message: 'go' });
		expect(llm.requests).toHaveLength(2);
		expect(result).toMatchObject({ reply: '', toolCalls: [{ toolCallId: 'a' }, { toolCallId: 'b' }] });
		expect(errors).toEqual([]);
	});

	test('afterTurn runs after the reply, its calls are appended, and the next turn on the chat waits for its notes', async () => {
		const storage = memoryStorage<Ctx>();
		const addNote = tool({
			name: 'add_note',
			description: 'Note',
			schema: z.object({ subject: z.string(), content: z.string() }),
			run: async (note, c: Ctx, turn) => {
				await settle();
				await storage.saveNote(turn.chatId, { ...note, sourceMessageId: turn.messageId }, c);
				return { saved: true };
			},
		});
		const afterTurnPrompts: string[] = [];
		const llm = scripted([[text('Noted, Asha.')], [text('Sure.')]], (request) => {
			afterTurnPrompts.push(request.messages.at(-1)!.content);
			return afterTurnPrompts.length === 1 ? [call('add_note', { subject: 'name', content: 'Asha' })] : [];
		});
		let notesSeen: unknown;
		const { agent } = agentWith(llm, {
			storage,
			prompt: (_c, turn) => {
				notesSeen = turn.notes;
				return ['desk'];
			},
			afterTurn: { model: 'scribe', prompt: (_c, turn) => [{ role: 'user', content: `${turn.message} -> ${turn.reply}` }], tools: [addNote] },
		});
		const first = await agent.invoke({ ctx, message: 'I am Asha' });
		const second = agent.invoke({ ctx, chatId: first.chatId, message: 'and two nights' });
		await second;
		expect(notesSeen).toEqual([{ subject: 'name', content: 'Asha', sourceMessageId: expect.any(Number) }]);
		expect(afterTurnPrompts[0]).toBe('I am Asha -> Noted, Asha.');
		const [, assistant] = await storage.readMessages(first.chatId, { limit: 4 }, ctx);
		expect(assistant.toolCalls).toEqual([{ toolName: 'add_note', toolCallId: expect.any(String), input: { subject: 'name', content: 'Asha' }, output: { saved: true } }]);
	});

	test('a chat ctx may not see is refused before anything is written', async () => {
		const { agent, storage } = agentWith(scripted([[text('hi')]]));
		const chatId = await storage.saveChat({ user: 'someone-else' });
		await expect(agent.invoke({ ctx, chatId, message: 'hi' })).rejects.toMatchObject({ code: 'chatNotFound' });
		expect(await storage.readMessages(chatId, { afterId: null }, { user: 'someone-else' })).toEqual([]);
	});

	test('a storage failure is a safe messageFailed for the caller and the cause goes to onError', async () => {
		const storage: Storage<Ctx> = { ...memoryStorage<Ctx>(), saveMessage: () => { throw new Error('db down: password=secret'); } };
		const { agent, errors } = agentWith(scripted([[text('hi')]]), { storage, messages: { messageFailed: 'Try again.' } });
		const failure = agent.invoke({ ctx, message: 'hi' });
		await expect(failure).rejects.toBeInstanceOf(AgentError);
		await expect(failure).rejects.toMatchObject({ code: 'messageFailed', message: 'Try again.' });
		expect(errors).toEqual([expect.objectContaining({ stage: 'storage', error: expect.objectContaining({ message: 'db down: password=secret' }) })]);
	});

	test('hooks that throw or reject never fail a turn', async () => {
		const { agent } = agentWith(scripted([[text('hi'), usage]]), {
			onUsage: () => { throw new Error('cost table gone'); },
			onError: () => Promise.reject(new Error('logger gone')),
		});
		await expect(agent.invoke({ ctx, message: 'hi' })).resolves.toMatchObject({ reply: 'hi' });
	});

	test('limits run in order, and a refused message does not spend the IP allowance', async () => {
		const { agent } = agentWith(scripted([[text('a')], [text('b')]]), { limits: { maxMessagesPerIp: 2, maxMessageLength: 10 } });
		await expect(agent.invoke({ ctx, message: 'hi' })).rejects.toThrow('invoke needs ip');
		await expect(agent.invoke({ ctx, ip: '1.1.1.1', message: '   ' })).rejects.toMatchObject({ code: 'messageRequired' });
		await expect(agent.invoke({ ctx, ip: '1.1.1.1', message: 'far too long a message' })).rejects.toMatchObject({ code: 'maxMessageLength' });
		await agent.invoke({ ctx, ip: '1.1.1.1', message: 'one' });
		await agent.invoke({ ctx, ip: '1.1.1.1', message: 'two' });
		await expect(agent.invoke({ ctx, ip: '1.1.1.1', message: 'three' })).rejects.toMatchObject({ code: 'maxMessagesPerIp' });
		await expect(agent.invoke({ ctx, ip: '2.2.2.2', message: 'other' })).resolves.toBeDefined();
	});

	test('the language follows the reply, is stored for the next turn, and a reply with no letters keeps it', async () => {
		let seen: string | null = 'unset';
		const llm = scripted([[text('नमस्ते, कमरा बुक है।')], [text('+91 98765 43210')], [text('ok')]]);
		const { agent } = agentWith(llm, { prompt: (_c, turn) => { seen = turn.language; return 'desk'; } });
		const first = await agent.invoke({ ctx, message: 'कमरा चाहिए' });
		expect(first.languageCode).toBe('hi');
		expect((await agent.invoke({ ctx, chatId: first.chatId, message: 'number?' })).languageCode).toBe('hi');
		await agent.invoke({ ctx, chatId: first.chatId, message: 'thanks' });
		expect(seen).toBe('hi');
	});

	test('the summary folds older messages once over the trigger, one at a time per chat', async () => {
		const storage = memoryStorage<Ctx>();
		const summaries: string[] = [];
		const llm = scripted(Array.from({ length: 6 }, () => [text('A long answer. '.repeat(20))]), (request) => {
			summaries.push(request.messages[0].content);
			return [text('The guest is Asha.')];
		});
		const { agent } = agentWith(llm, { storage, memory: { historyLimit: 2, summary: { triggerTokens: 50 } } });
		const { chatId } = await agent.invoke({ ctx, message: 'hello' });
		for (const message of ['a', 'b']) await agent.invoke({ ctx, chatId, message });
		await settle();
		expect(summaries.length).toBeGreaterThanOrEqual(1);
		expect(summaries[0]).toContain('New messages to incorporate:\nUser: hello');
		const saved = await storage.readSummary(chatId, ctx);
		expect(saved).toEqual({ summary: 'The guest is Asha.', lastMessageId: expect.any(Number) });
		await agent.invoke({ ctx, chatId, message: 'c' });
		expect(llm.requests.filter((r) => r.temperature === 0.7).at(-1)!.messages[1].content).toMatch(/^This is the context of the conversation so far: \[Conversation summary\]\nThe guest is Asha\./);
	});
});

describe('pure helpers', () => {
	test('notes keep the newest content per subject at its first position', () => {
		const n = (subject: string, content: string) => ({ subject, content, sourceMessageId: null });
		expect(currentNotes([n('name', 'A'), n('dates', '1-2'), n('name', 'Asha'), n('dates', '')])).toEqual([n('name', 'Asha'), n('dates', '')]);
	});
	test('titles keep Indic vowel signs and need three words', () => {
		expect(cleanTitle('होटल बुकिंग जानकारी')).toBe('होटल बुकिंग जानकारी');
		expect(cleanTitle('"room booking, goa!"')).toBe('Room Booking Goa');
		expect(cleanTitle('booking')).toBeNull();
	});
	test('language detection checks Latin last', () => {
		expect(detectLanguage('ಹೌದು, OK', ['en', 'kn'])).toBe('kn');
		expect(detectLanguage('12345', ['en'])).toBeNull();
	});
	test('a bad config fails at startup', () => {
		const llm = scripted([]);
		expect(() => createAgent({ llm, prompt: '' })).toThrow('prompt');
		expect(() => createAgent({ llm, prompt: 'p', languages: ['fr'] })).toThrow("cannot detect language 'fr'");
		const t = tool({ name: 'bad name', description: '', schema: z.object({}), run: () => null });
		expect(() => createAgent({ llm, prompt: 'p', tools: [t] })).toThrow('tool name');
	});
});

describe('connect', () => {
	function session(config: Partial<AgentConfig<Ctx>> = {}, chatId?: number) {
		const { agent, storage } = agentWith(scripted([[text('First.')], [text('Second.')]], () => [text('Room Booking Help')]), config);
		const events: [keyof ServerEvents, unknown][] = [];
		const s = agent.connect({ ctx, chatId, send: (event, data) => void events.push([event, data]) });
		return { s, events, storage };
	}

	test('ready goes first, two quick first messages share one chat, and replies stream in order', async () => {
		const { s, events } = session();
		s.receive('message', { content: 'one' });
		s.receive('message', { content: 'two' });
		await settle();
		expect(events.map(([e]) => e)).toEqual(['ready', 'session', 'stream_chunk', 'stream_end', 'stream_chunk', 'stream_end']);
		expect(events[0][1]).toEqual({ chatId: null, messages: [], languageCode: null });
		expect(events[3][1]).toEqual({ content: 'First.', toolCalls: [], languageCode: 'en' });
	});

	test('without chatHistory a client cannot list or open chats', async () => {
		const { s, events, storage } = session();
		const other = await storage.saveChat(ctx);
		s.receive('get_chat_history', undefined);
		s.receive('open_chat', { chatId: other });
		s.receive('new_chat', undefined);
		await settle();
		expect(events.map(([e]) => e)).toEqual(['ready']);
	});

	test('with chatHistory: opening a foreign chat is refused, and the first reply writes a title', async () => {
		const { s, events, storage } = session({ chatHistory: true });
		const foreign = await storage.saveChat({ user: 'someone-else' });
		s.receive('open_chat', { chatId: foreign });
		s.receive('message', { content: 'I need a room' });
		await settle();
		expect(events).toContainEqual(['error', { message: 'Chat not found.', code: 'chatNotFound' }]);
		const history = events.filter(([e]) => e === 'chat_history').at(-1)![1] as ServerEvents['chat_history'];
		expect(history.chats[0]).toMatchObject({ title: 'Room Booking Help' });
	});

	test('a bad message is refused with its code, and a throwing send never stops the reply being saved', async () => {
		const { agent, storage } = agentWith(scripted([[text('Saved.')]]));
		const s = agent.connect({ ctx, send: (event) => { if (event === 'stream_end') throw new Error('socket gone'); } });
		s.receive('message', { content: 42 });
		s.receive('message', { content: 'hello' });
		await settle();
		const [chat] = await storage.readChats(ctx, 1);
		expect((await storage.readMessages(chat.id, { limit: 5 }, ctx)).map((m) => m.content)).toEqual(['hello', 'Saved.']);
	});
});

describe('attachSocketIo', () => {
	function fakeIo() {
		let onConnection!: (socket: any) => void;
		const io = { of: () => ({ on: (_: string, listener: any) => (onConnection = listener) }) };
		const connectSocket = (auth: Record<string, unknown>) => {
			const emitted: [string, unknown][] = [];
			let onAny!: (event: string, data: unknown) => void;
			const socket = {
				handshake: { auth, headers: {}, query: {}, address: '9.9.9.9' },
				emit: (event: string, data: unknown) => emitted.push([event, data]),
				onAny: (listener: any) => (onAny = listener),
				on: () => {},
				disconnect: jest.fn(),
			};
			onConnection(socket);
			return { emitted, send: (event: string, data: unknown) => onAny(event, data), socket };
		};
		return { io, connectSocket };
	}

	test('auth null refuses; messages sent during auth are not lost', async () => {
		const { io, connectSocket } = fakeIo();
		const { agent } = agentWith(scripted([[text('Welcome.')]]), { auth: async ({ auth }) => (auth.token === 'ok' ? ctx : null) });
		attachSocketIo(io, agent, { namespace: '/chat' });

		const refused = connectSocket({});
		await settle();
		expect(refused.emitted).toEqual([['error', { code: 'unauthorized', message: 'Not authorized.' }]]);
		expect(refused.socket.disconnect).toHaveBeenCalledWith(true);

		const ok = connectSocket({ token: 'ok' });
		ok.send('message', { content: 'hi' });
		await settle();
		expect(ok.emitted.map(([e]) => e)).toEqual(['ready', 'session', 'stream_chunk', 'stream_end']);
	});
});
