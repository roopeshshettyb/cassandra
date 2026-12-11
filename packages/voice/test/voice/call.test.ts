import { z } from 'zod';
import { createAgent, memoryStorage, tool, type AgentConfig, type LlmEvent, type LlmProvider, type LlmRequest, type RealtimeProvider, type ServerEvents, type SpeechToSpeechOptions, type SttHandlers, type SttProvider, type TtsProvider, type TurnContext, type TurnEndEvent, type UsageEvent } from '../../src';

// Voice calls end to end through agent.connect, with fake providers and jest's fake clock (which also fakes Date.now).
type Ctx = { user: string };
const ctx: Ctx = { user: 'caller-1' };
const text = (t: string): LlmEvent => ({ type: 'text', text: t });
const usage: LlmEvent = { type: 'usage', inputTokens: 100, outputTokens: 10 };
// Base64 of `seconds` of 24 kHz 16-bit silence.
const pcm = (seconds: number) => Buffer.alloc(Math.round(seconds * 48000)).toString('base64');

// Replies in order, one event every 10 ms. An aborted request throws, as fetch does.
function llm(replies: LlmEvent[][]): LlmProvider & { requests: LlmRequest[] } {
	const requests: LlmRequest[] = [];
	return {
		model: 'fake',
		requests,
		async *stream(request) {
			requests.push(request);
			for (const event of request.temperature === 0.7 ? (replies.shift() ?? [text('…')]) : [text('ok')]) {
				await new Promise((resolve) => setTimeout(resolve, 10));
				if (request.signal?.aborted) throw new Error('aborted');
				yield event;
			}
		},
	};
}

// One session per open(); the test drives its handlers. Usage on close, as the real providers report it.
function fakeStt() {
	const sessions: { handlers: SttHandlers; utteranceEndMs?: number; bytes: number; closed: boolean }[] = [];
	const provider: SttProvider = {
		open(handlers, options) {
			const s = { handlers, utteranceEndMs: options?.utteranceEndMs, bytes: 0, closed: false };
			sessions.push(s);
			return {
				write: (audio) => void (s.bytes += audio.length),
				end() {},
				close() {
					s.closed = true;
					handlers.onUsage?.({ provider: 'fake-stt', kind: 'stt', units: s.bytes / 48000, unit: 'second' });
				},
			};
		},
	};
	const last = () => sessions[sessions.length - 1];
	// The caller says words that end the turn at once: the final, then end of speech (OpenAI and Deepgram order).
	const say = (words: string) => {
		last().handlers.onTranscript(words, true);
		last().handlers.onEndOfSpeech();
	};
	return { provider, sessions, last, say };
}

// One 0.1 s chunk per word, one every 5 ms. Honours the signal, and reports usage per utterance, as ttsSession does.
function fakeTts() {
	const spoken: { text: string; language?: string | null; aborted: boolean }[] = [];
	let opened = 0;
	const provider: TtsProvider = {
		open(handlers) {
			opened += 1;
			return {
				async speak(phrase, { onAudio, signal, language }) {
					const record = { text: phrase, language, aborted: false };
					spoken.push(record);
					for (const _word of phrase.split(' ')) {
						await new Promise((resolve) => setTimeout(resolve, 5));
						if (signal?.aborted) {
							record.aborted = true;
							break;
						}
						onAudio(Buffer.alloc(4800));
					}
					handlers?.onUsage?.({ provider: 'fake-tts', kind: 'tts', units: phrase.length, unit: 'character' });
				},
				close() {},
			};
		},
	};
	return { provider, spoken, opened: () => opened };
}

// One session per open(); the test plays the vendor through the options the core gave it.
function fakeRealtime() {
	const sessions: { options: SpeechToSpeechOptions; audio: number; texts: string[]; played: number; updates: unknown[]; closed: boolean }[] = [];
	const provider: RealtimeProvider = {
		open(options) {
			const s = { options, audio: 0, texts: [] as string[], played: 0, updates: [] as unknown[], closed: false };
			sessions.push(s);
			return {
				sendAudio: (audio) => void (s.audio += audio.length),
				sendText: (t) => void s.texts.push(t),
				playbackDone: () => void (s.played += 1),
				update: (change) => void s.updates.push(change),
				close: () => void (s.closed = true),
			};
		},
	};
	return { provider, sessions, vendor: () => sessions[sessions.length - 1].options, last: () => sessions[sessions.length - 1] };
}

// A tool that records the TurnContext it ran with.
function bookTool() {
	const seen: TurnContext[] = [];
	const book = tool<z.ZodObject<{ room: z.ZodString }>, Ctx>({
		name: 'book',
		description: 'Books a room.',
		schema: z.object({ room: z.string() }),
		run: ({ room }, _ctx, turn) => {
			seen.push(turn);
			return { booked: room };
		},
	});
	return { book, seen };
}

function voiceAgent(config: Partial<AgentConfig<Ctx>>, model = llm([])) {
	const storage = config.storage ?? memoryStorage<Ctx>();
	const spend: UsageEvent<Ctx>[] = [];
	const turnEnds: TurnEndEvent<Ctx>[] = [];
	const agent = createAgent<Ctx>({
		llm: model,
		prompt: 'You are the front desk.',
		storage,
		onUsage: (u) => void spend.push(u),
		onTurnEnd: (t) => void turnEnds.push(t),
		...config,
	});
	const connect = (chatId?: number) => {
		const events: [keyof ServerEvents, unknown][] = [];
		const session = agent.connect({ ctx, ip: '1.1.1.1', chatId, send: (event, data) => void events.push([event, data]) });
		const names = () => events.map(([e]) => e);
		return { session, events, names, after: (i: number) => names().slice(i) };
	};
	const saved = async () => {
		const [chat] = await storage.readChats(ctx, 1);
		return chat ? (await storage.readMessages(chat.id, { limit: 20 }, ctx)).map((m) => m.content) : [];
	};
	return { agent, storage, spend, turnEnds, connect, saved, model };
}

const tick = (ms = 0) => jest.advanceTimersByTimeAsync(ms);

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('cascade', () => {
	test('a spoken turn: events in order, both messages saved, usage of every stage, and its latency', async () => {
		const stt = fakeStt();
		const tts = fakeTts();
		const { connect, saved, spend, turnEnds } = voiceAgent({ stt: stt.provider, tts: tts.provider, fillers: {} }, llm([[text('Sure. '), text('Your room is booked.'), usage]]));
		const { session, events, names } = connect();
		await tick();
		session.receive('voice_start', undefined);
		expect(stt.last().utteranceEndMs).toBe(500);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		stt.say('book a room');
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		await tick(200);

		expect(stt.last().bytes).toBe(4800);
		expect(names()).toEqual([
			'ready', 'voice_ready', 'voice_user_chunk', 'voice_turn_end', 'voice_user_message', 'session',
			'voice_text_chunk', ...Array(5).fill('voice_audio_chunk'), 'voice_audio_end', 'voice_text_end',
		]);
		expect(events[1][1]).toEqual({ bargeIn: { rms: 0.03, frames: 3, prerollFrames: 6 } });
		expect(events.find(([e]) => e === 'voice_text_chunk')![1]).toEqual({ delta: 'Sure.' });
		expect(events.at(-1)![1]).toEqual({ text: 'Sure. Your room is booked.', toolCalls: [] });
		expect(tts.spoken.map((s) => [s.text, s.language])).toEqual([['Sure.', 'en'], ['Your room is booked.', 'en']]);
		expect(await saved()).toEqual(['book a room', 'Sure. Your room is booked.']);
		expect(turnEnds).toEqual([{ chatId: expect.any(Number), ctx, finalTranscriptMs: 0, firstTokenMs: 10, firstAudioMs: 15 }]);

		session.close();
		expect(spend.map((u) => u.kind).sort()).toEqual(['llm', 'stt', 'tts', 'tts']);
		expect(spend.find((u) => u.kind === 'stt')).toMatchObject({ model: 'fake-stt', audioSeconds: 0.1, chatId: expect.any(Number), messageId: null });
		expect(spend.find((u) => u.kind === 'tts')).toMatchObject({ model: 'fake-tts', characters: 5 });
	});

	test('the concierge flow: no barge-in, the mic reopens on voice_playback_done, or when the playback wait runs out', async () => {
		const stt = fakeStt();
		const tts = fakeTts();
		const { connect, saved } = voiceAgent({ stt: stt.provider, tts: tts.provider, fillers: {} }, llm([[text('Two nights?')], [text('Booked.')]]));
		const { session, names, after } = connect();
		await tick();
		session.receive('voice_start', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		stt.say('a room please');
		await tick(5);
		session.receive('voice_playback_done', undefined);
		await tick(100);
		expect(names().filter((e) => e === 'voice_ready')).toHaveLength(1);
		const played = names().length;
		session.receive('voice_playback_done', undefined);
		session.receive('voice_playback_done', undefined);
		expect(after(played)).toEqual(['voice_ready']);

		session.receive('voice_start', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		expect(stt.sessions).toHaveLength(1);
		expect(stt.last().bytes).toBe(9600);
		stt.say('yes');
		await tick(100);
		const second = names().length;
		await tick(19_000);
		expect(after(second)).toEqual([]);
		await tick(1_000);
		expect(after(second)).toEqual(['voice_ready']);
		session.receive('voice_playback_done', undefined);
		expect(after(second)).toEqual(['voice_ready']);
		expect(await saved()).toEqual(['a room please', 'Two nights?', 'yes', 'Booked.']);
	});

	test('noise is not a turn: voice_turn_end, then voice_ready, with no model call and nothing saved', async () => {
		const stt = fakeStt();
		const { connect, saved, model } = voiceAgent({ stt: stt.provider, tts: fakeTts().provider });
		const { session, after, names } = connect();
		await tick();
		session.receive('voice_start', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		const at = names().length;
		stt.say('um');
		await tick(1000);
		expect(after(at)).toEqual(['voice_user_chunk', 'voice_turn_end', 'voice_ready']);
		expect(model.requests).toEqual([]);
		expect(await saved()).toEqual([]);
	});

	test('the greeting: spoken on the first voice_start of an empty chat, synthesized once, never saved, not on a resumed chat', async () => {
		const stt = fakeStt();
		const tts = fakeTts();
		const greeting = 'Hello, thanks for calling.';
		const { connect, storage, saved } = voiceAgent({ stt: stt.provider, tts: tts.provider, fillers: {}, greeting: () => greeting });
		const first = connect();
		await tick();
		first.session.receive('voice_start', undefined);
		await tick(100);
		expect(first.after(2)).toEqual(['voice_audio_chunk', 'voice_audio_end', 'voice_text_end']);
		expect(first.events.at(-1)![1]).toEqual({ text: greeting, toolCalls: [] });
		first.session.receive('voice_client_chunk', { audio: pcm(0.1) });
		expect(stt.last().bytes).toBe(0);
		first.session.receive('voice_playback_done', undefined);
		first.session.receive('voice_start', undefined);
		await tick(100);
		expect(first.names().filter((e) => e === 'voice_text_end')).toHaveLength(1);
		expect(await saved()).toEqual([]);

		const again = connect();
		await tick();
		again.session.receive('voice_start', undefined);
		await tick(100);
		expect(again.after(2)).toEqual(['voice_audio_chunk', 'voice_audio_end', 'voice_text_end']);
		expect(tts.spoken.map((s) => s.text)).toEqual([greeting]);

		const chatId = Number(await storage.saveChat(ctx));
		await storage.saveMessage(chatId, { role: 'user', content: 'hi', toolCalls: null }, ctx);
		const resumed = connect(chatId);
		await tick();
		resumed.session.receive('voice_start', undefined);
		await tick(100);
		expect(resumed.names()).toEqual(['ready', 'voice_ready']);
	});

	test('fillers: a miss is warmed on its own TTS session and skipped; the next turn plays one ahead of the reply', async () => {
		const stt = fakeStt();
		const tts = fakeTts();
		const { connect } = voiceAgent({ stt: stt.provider, tts: tts.provider, fillers: { en: ['Okay…', 'Sure…'] } }, llm([[text('One.')], [text('Two.')]]));
		const { session, names, after } = connect();
		await tick();
		session.receive('voice_start', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		stt.say('book a room');
		await tick(100);
		expect(after(2)).toEqual(['voice_user_chunk', 'voice_turn_end', 'voice_user_message', 'session', 'voice_audio_chunk', 'voice_audio_end', 'voice_text_end']);
		expect(tts.opened()).toBe(2);
		expect(tts.spoken.filter((s) => s.text.endsWith('…')).map((s) => [s.text, s.language])).toEqual([['Okay…', 'en'], ['Sure…', 'en']]);

		session.receive('voice_playback_done', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		const at = names().length;
		stt.say('for two nights');
		await tick(100);
		expect(after(at)).toEqual(['voice_user_chunk', 'voice_turn_end', 'voice_user_message', 'voice_audio_chunk', 'voice_audio_chunk', 'voice_audio_end', 'voice_text_end']);
		expect(tts.spoken.at(-1)!.text).toBe('Two.');
	});

	test('barge-in while thinking: voice_interrupted and then nothing for that turn, the model stops, the caller is heard again', async () => {
		const stt = fakeStt();
		const model = llm([[text('Sure. '), text('Booked.')]]);
		const { connect, saved, spend } = voiceAgent({ stt: stt.provider, tts: fakeTts().provider, fillers: {} }, model);
		const { session, names, after } = connect();
		await tick();
		session.receive('voice_start', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		stt.say('a room for');
		await tick(705);
		expect(model.requests).toHaveLength(1);
		session.receive('voice_interrupt', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		const at = names().length;
		await tick(1000);

		expect(names()[at - 1]).toBe('voice_interrupted');
		expect(after(at)).toEqual([]);
		expect(model.requests[0].signal?.aborted).toBe(true);
		expect(model.requests).toHaveLength(1);
		expect(stt.last().bytes).toBe(9600);
		expect(await saved()).toEqual(['a room for', '']);
		const [estimate] = spend;
		expect(spend).toHaveLength(1);
		expect(estimate).toMatchObject({ kind: 'llm', purpose: 'reply', outputTokens: 0, messageId: expect.any(Number) });
		expect(estimate.kind === 'llm' && estimate.inputTokens).toBeGreaterThan(0);
	});

	test('barge-in while speaking: the speech stops, nothing more is sent for that turn, and the reply is saved as it streamed', async () => {
		const stt = fakeStt();
		const tts = fakeTts();
		const model = llm([[text('Sure. '), text('Your room is booked. '), text('Anything else?')]]);
		const { connect, saved, turnEnds } = voiceAgent({ stt: stt.provider, tts: tts.provider, fillers: {} }, model);
		const { session, names, after } = connect();
		await tick();
		session.receive('voice_start', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		stt.say('book a room');
		await tick(25);
		expect(names()).toContain('voice_audio_chunk');
		session.receive('voice_interrupt', undefined);
		const at = names().length;
		await tick(1000);

		expect(names()[at - 1]).toBe('voice_interrupted');
		expect(after(at)).toEqual([]);
		expect(tts.spoken.some((s) => s.aborted)).toBe(true);
		expect(await saved()).toEqual(['book a room', 'Sure. Your room is booked. ']);
		expect(turnEnds).toEqual([]);
	});

	test('voice_send_text: answered aloud without a mic, refused while the agent speaks, and checked like a message', async () => {
		const tts = fakeTts();
		const { connect, saved } = voiceAgent({ stt: fakeStt().provider, tts: tts.provider, fillers: {}, limits: { maxMessageLength: 20 } }, llm([[text('Two nights, noted.')]]));
		const { session, events, after } = connect();
		await tick();
		session.receive('voice_send_text', { text: '  two nights  ' });
		session.receive('voice_send_text', { text: 'and breakfast' });
		await tick(100);
		expect(after(2)).toEqual(['voice_turn_end', 'voice_user_message', 'session', ...Array(3).fill('voice_audio_chunk'), 'voice_audio_end', 'voice_text_end']);
		expect(await saved()).toEqual(['two nights', 'Two nights, noted.']);
		session.receive('voice_send_text', { text: 'a message far too long to accept' });
		expect(events.at(-1)).toEqual(['error', { code: 'maxMessageLength', message: expect.any(String) }]);
	});

	test('a voice limit ends the call with its code and voice_call_ended; voice stays off, text still works', async () => {
		const stt = fakeStt();
		const { connect } = voiceAgent({ stt: stt.provider, tts: fakeTts().provider, fillers: {}, limits: { maxTurnsPerSession: 1 } }, llm([[text('One.')], [text('Typed.')]]));
		const { session, events, after, names } = connect();
		await tick();
		session.receive('voice_start', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		stt.say('one');
		await tick(100);
		session.receive('voice_playback_done', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		const at = names().length;
		stt.say('two');
		await tick(100);
		expect(after(at)).toEqual(['voice_user_chunk', 'voice_turn_end', 'error', 'voice_call_ended']);
		expect(events.find(([e]) => e === 'error')![1]).toEqual({ code: 'maxTurnsPerSession', message: 'This voice call has reached its limit.' });
		expect(stt.last().closed).toBe(true);

		session.receive('voice_start', undefined);
		session.receive('message', { content: 'still there?' });
		await tick(100);
		expect(stt.sessions).toHaveLength(1);
		expect(after(at + 4)).toEqual(['stream_chunk', 'stream_end']);
		expect(jest.getTimerCount()).toBe(0);
	});

	test('maxAudioSeconds counts accepted audio only, and maxConcurrentSessionsPerIp gives the place back on close', async () => {
		const stt = fakeStt();
		const { connect } = voiceAgent({ stt: stt.provider, tts: fakeTts().provider, limits: { maxAudioSeconds: 1, maxConcurrentSessionsPerIp: 1 } });
		const first = connect();
		const second = connect();
		await tick();
		first.session.receive('voice_start', undefined);
		await tick();
		second.session.receive('voice_start', undefined);
		await tick();
		expect(second.after(2)).toEqual(['error', 'voice_call_ended']);
		expect(second.events[2][1]).toMatchObject({ code: 'maxConcurrentSessionsPerIp' });

		first.session.receive('voice_client_chunk', { audio: pcm(0.6) });
		first.session.receive('voice_client_chunk', { audio: pcm(0.6) });
		expect(first.after(2)).toEqual(['error', 'voice_call_ended']);
		expect(first.events[2][1]).toMatchObject({ code: 'maxAudioSeconds' });
		first.session.close();
		await tick();
		const third = connect();
		await tick();
		third.session.receive('voice_start', undefined);
		await tick();
		expect(third.names()).toEqual(['ready', 'voice_ready']);
	});

	test('close mid-reply: nothing more is sent, the model stops, the turn saves what streamed, STT usage is reported, no timer is left', async () => {
		const stt = fakeStt();
		const model = llm([[text('Sure. '), text('Your room '), text('is booked.')]]);
		const { connect, saved, spend } = voiceAgent({ stt: stt.provider, tts: fakeTts().provider, fillers: {}, limits: { maxSessionSeconds: 600 } }, model);
		const { session, names } = connect();
		await tick();
		session.receive('voice_start', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		stt.say('book a room');
		await tick(25);
		const at = names().length;
		session.close();
		stt.last().handlers.onTranscript('late', true);
		await tick(1000);
		expect(names().length).toBe(at);
		expect(model.requests[0].signal?.aborted).toBe(true);
		expect(await saved()).toEqual(['book a room', 'Sure. Your room ']);
		expect(spend.filter((u) => u.kind === 'stt')).toHaveLength(1);
		expect(jest.getTimerCount()).toBe(0);
	});

	test('a late STT callback from a stopped session is ignored, and its usage still counts', async () => {
		const stt = fakeStt();
		const { connect, spend } = voiceAgent({ stt: stt.provider, tts: fakeTts().provider });
		const { session, names, after } = connect();
		await tick();
		session.receive('voice_start', undefined);
		const old = stt.last();
		session.receive('voice_stop', undefined);
		session.receive('voice_start', undefined);
		const at = names().length;
		old.handlers.onTranscript('ghost', true);
		old.handlers.onEndOfSpeech();
		await tick(100);
		expect(after(at)).toEqual([]);
		expect(stt.sessions).toHaveLength(2);
		expect(spend.filter((u) => u.kind === 'stt')).toHaveLength(1);
	});
});

describe('speech to speech', () => {
	test('a reply: the prompt as instructions, its tool run with the saved turn, both messages saved with the core\'s records, usage, the tail', async () => {
		const rt = fakeRealtime();
		const { book, seen } = bookTool();
		const tails: string[] = [];
		const { connect, storage, spend } = voiceAgent({
			realtime: rt.provider,
			tools: [book],
			afterTurn: { prompt: (_c, t) => (tails.push(t.reply), [{ role: 'user', content: 'note it' }]), tools: [] },
		});
		const { session, events, names } = connect();
		await tick();
		session.receive('voice_start', undefined);
		await tick();
		const vendor = rt.vendor();
		expect(await vendor.instructions()).toContain('You are the front desk.');
		expect(vendor.tools.map((t) => t.name)).toEqual(['book']);
		vendor.onReady?.();
		// The concierge sends voice_start for every recording and waits for voice_ready each time.
		session.receive('voice_start', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.5) });
		expect(rt.last().audio).toBe(24000);
		expect(rt.sessions).toHaveLength(1);

		vendor.onUserText?.('book room 101');
		const result = vendor.executeTool('book', { room: '101' });
		await tick();
		expect(await result).toBe('{"booked":"101"}');
		vendor.onAssistantText?.('Booked ');
		vendor.onAssistantText?.('room 101.');
		vendor.onAudio(Buffer.alloc(4800));
		vendor.onAudioEnd?.();
		vendor.onUsage?.({ provider: 'fake-realtime', kind: 'speech-to-speech', units: 300, unit: 'token', tokens: { textIn: 100, audioIn: 150, cachedTextIn: 0, cachedAudioIn: 0, textOut: 20, audioOut: 30 }, costUsd: 0.01 });
		vendor.onTurn?.({ toolCalls: [] });
		await tick(100);

		const record = { toolName: 'book', toolCallId: 'call_0', input: { room: '101' }, output: { booked: '101' } };
		expect(names()).toEqual([
			'ready', 'voice_ready', 'voice_ready', 'voice_ready', 'voice_user_message', 'session',
			'voice_text_chunk', 'voice_text_chunk', 'voice_audio_chunk', 'voice_audio_end', 'voice_text_end',
		]);
		expect(events.find(([e]) => e === 'voice_text_end')![1]).toEqual({ text: 'Booked room 101.', toolCalls: [record] });
		const [chat] = await storage.readChats(ctx, 1);
		const [user, assistant] = await storage.readMessages(chat.id, { limit: 20 }, ctx);
		expect(seen).toEqual([expect.objectContaining({ chatId: chat.id, message: 'book room 101', messageId: user.id })]);
		expect([user.content, assistant.content, assistant.toolCalls]).toEqual(['book room 101', 'Booked room 101.', [record]]);
		expect(tails).toEqual(['Booked room 101.']);
		expect(spend).toContainEqual(expect.objectContaining({ kind: 'realtime', model: 'fake-realtime', costUsd: 0.01, inputTokens: 100, audioInputTokens: 150, outputTokens: 20, audioOutputTokens: 30, chatId: chat.id }));
	});

	test("the caller's words can trail the reply: a turn waits for them up to transcriptGraceMs, and replies keep their order", async () => {
		const rt = fakeRealtime();
		const { book, seen } = bookTool();
		const { connect, saved } = voiceAgent({ realtime: rt.provider, tools: [book] });
		const { session } = connect();
		await tick();
		session.receive('voice_start', undefined);
		await tick();
		const vendor = rt.vendor();

		const first = vendor.executeTool('book', { room: '7' });
		await tick(1000);
		expect(seen).toEqual([]);
		vendor.onUserText?.('room seven');
		await first;
		vendor.onTurn?.({ assistantText: 'Done.', toolCalls: [] });

		// Words that never come: the turn goes without them. Words that come late are not the next reply's.
		const second = vendor.executeTool('book', { room: '8' });
		await tick(1499);
		expect(seen).toHaveLength(1);
		await tick(1);
		await second;
		vendor.onUserText?.('room eight, late');
		vendor.onTurn?.({ assistantText: 'Also done.', toolCalls: [] });

		// A reply still waiting for words when the next one needs its turn goes first, without them.
		vendor.onTurn?.({ assistantText: 'Anything else?', toolCalls: [] });
		const third = vendor.executeTool('book', { room: '9' });
		vendor.onUserText?.('room nine');
		await third;
		vendor.onTurn?.({ assistantText: 'Booked nine.', toolCalls: [] });
		await tick();
		expect(seen.map((t) => t.message)).toEqual(['room seven', '', 'room nine']);
		expect(await saved()).toEqual(['room seven', 'Done.', '', 'Also done.', '', 'Anything else?', 'room nine', 'Booked nine.']);
		session.close();
		expect(jest.getTimerCount()).toBe(0);
	});

	test('a failed opening is tried again; a session stopped while opening, or while a tool waits for words, runs nothing', async () => {
		const rt = fakeRealtime();
		const { book, seen } = bookTool();
		let failures = 1;
		const { connect } = voiceAgent({
			realtime: rt.provider,
			tools: () => {
				if (failures-- > 0) throw new Error('tools down');
				return [book];
			},
		});
		const { session, events } = connect();
		await tick();
		session.receive('voice_start', undefined);
		await tick();
		expect(rt.sessions).toHaveLength(0);
		expect(events.at(-1)).toEqual(['error', expect.objectContaining({ code: 'voiceFailed' })]);

		session.receive('voice_start', undefined);
		await tick();
		expect(rt.sessions).toHaveLength(1);

		session.receive('voice_stop', undefined);
		session.receive('voice_start', undefined);
		session.receive('voice_stop', undefined);
		await tick(10);
		expect(rt.sessions).toHaveLength(1);

		session.receive('voice_start', undefined);
		await tick();
		const waiting = rt.vendor().executeTool('book', { room: '1' });
		session.receive('voice_stop', undefined);
		await expect(waiting).rejects.toThrow();
		expect(seen).toEqual([]);
		expect(rt.sessions).toHaveLength(2);
	});

	test('voice_stop mid-reply saves what was said and the tool that ran; a stale session is ignored; a vendor drop closes too', async () => {
		const rt = fakeRealtime();
		const { book } = bookTool();
		const { connect, storage } = voiceAgent({ realtime: rt.provider, tools: [book] });
		const { session, after, names } = connect();
		await tick();
		session.receive('voice_start', undefined);
		await tick();
		const stale = rt.vendor();
		stale.onUserText?.('book nine');
		await stale.executeTool('book', { room: '9' });
		stale.onAssistantText?.('Booking it');
		const at = names().length;
		session.receive('voice_stop', undefined);
		await tick();
		expect(rt.sessions[0].closed).toBe(true);
		stale.onAssistantText?.('late');
		stale.onTurn?.({ assistantText: 'late', toolCalls: [] });
		stale.onClose?.();
		await expect(stale.executeTool('book', { room: '10' })).rejects.toThrow();
		await tick();
		expect(after(at)).toEqual(['voice_closed']);
		const [chat] = await storage.readChats(ctx, 1);
		const messages = await storage.readMessages(chat.id, { limit: 20 }, ctx);
		expect(messages.map((m) => [m.content, m.toolCalls?.length ?? 0])).toEqual([['book nine', 0], ['Booking it', 1]]);

		session.receive('voice_start', undefined);
		await tick();
		expect(rt.sessions).toHaveLength(2);
		const vendor = rt.vendor();
		vendor.onError?.(new Error('dropped'));
		vendor.onClose?.();
		expect(after(at + 1)).toEqual(['error', 'voice_closed']);
		session.receive('voice_start', undefined);
		await tick();
		expect(rt.sessions).toHaveLength(3);
	});

	test('voice_send_text, voice_playback_done and voice_interrupt; a change of language reaches the vendor', async () => {
		const rt = fakeRealtime();
		const { connect, saved } = voiceAgent({ realtime: rt.provider });
		const { session, after, names } = connect();
		await tick();
		const at = names().length;
		session.receive('voice_send_text', { text: 'kamra book karo' });
		await tick();
		expect(rt.last().texts).toEqual(['kamra book karo']);
		const vendor = rt.vendor();
		vendor.onReady?.();
		vendor.onTurn?.({ assistantText: 'आपका कमरा बुक हो गया है।', toolCalls: [] });
		await tick();
		expect(rt.last().updates).toEqual([{ instructions: expect.stringContaining('You are the front desk.'), language: 'hi' }]);
		session.receive('voice_playback_done', undefined);
		session.receive('voice_interrupt', undefined);
		expect(rt.last().played).toBe(1);
		expect(after(at)).toEqual(['voice_turn_end', 'voice_user_message', 'voice_ready', 'session', 'voice_text_end', 'voice_ready', 'voice_interrupted']);
		expect(await saved()).toEqual(['kamra book karo', 'आपका कमरा बुक हो गया है।']);
	});

	test('a turn limit ends the call after the reply that passes it, as the vendor answers first; close leaves nothing running', async () => {
		const rt = fakeRealtime();
		const { connect, saved } = voiceAgent({ realtime: rt.provider, limits: { maxTurnsPerSession: 1 } });
		const { session, names, after } = connect();
		await tick();
		session.receive('voice_start', undefined);
		await tick();
		const vendor = rt.vendor();
		vendor.onTurn?.({ userTranscript: 'one', assistantText: 'First.', toolCalls: [] });
		await tick();
		const at = names().length;
		vendor.onTurn?.({ userTranscript: 'two', assistantText: 'Second.', toolCalls: [] });
		await tick();
		expect(after(at)).toEqual(['error', 'voice_call_ended', 'voice_text_end']);
		expect(rt.last().closed).toBe(true);
		expect(await saved()).toEqual(['one', 'First.', 'two', 'Second.']);
		session.receive('voice_start', undefined);
		await tick();
		expect(rt.sessions).toHaveLength(1);
		session.close();
		expect(jest.getTimerCount()).toBe(0);
	});
});

describe('wiring', () => {
	test('a text-only agent ignores voice events and sends no voice_ready', async () => {
		const { connect } = voiceAgent({});
		const { session, names } = connect();
		session.receive('voice_start', undefined);
		session.receive('voice_client_chunk', { audio: pcm(0.1) });
		session.receive('__proto__', undefined);
		await tick(100);
		expect(names()).toEqual(['ready']);
	});

	test('a bad voice config fails at startup', () => {
		const model = llm([]);
		const stt = fakeStt().provider;
		const tts = fakeTts().provider;
		expect(() => createAgent({ llm: model, prompt: 'p', stt })).toThrow('stt and tts go together');
		expect(() => createAgent({ llm: model, prompt: 'p', stt, tts, realtime: fakeRealtime().provider })).toThrow('not both');
		expect(() => createAgent({ llm: model, prompt: 'p', stt, tts, turn: { unfinishedHoldMs: -1 } })).toThrow('unfinishedHoldMs');
		expect(() => createAgent({ llm: model, prompt: 'p', stt, tts, sentenceTerminators: [] })).toThrow('sentenceTerminators');
		expect(() => createAgent({ llm: model, prompt: 'p', stt, tts, limits: { maxTurnsPerIp: 5 } }).connect({ ctx: undefined, send: () => {} })).toThrow('needs ip');
	});
});
