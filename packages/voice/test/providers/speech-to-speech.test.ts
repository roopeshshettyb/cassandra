import { AddressInfo } from 'net';
import WebSocket, { WebSocketServer } from 'ws';
import { deepgramAgent } from '../../src/providers/deepgram';
import { openaiRealtime, openaiStt, realtimeUsage } from '../../src/providers/openai';
import type { SpeechToSpeechOptions, SpeechTurn, SpeechUsage } from '../../src/types/speech';

// A local socket stands in for the vendor: each test scripts what the vendor says and checks what the provider sends back.
let server: WebSocketServer;
let url: string;
let vendor: Promise<WebSocket>;
let requestUrl: Promise<string>;
beforeEach(async () => {
	server = new WebSocketServer({ port: 0 });
	await new Promise((r) => server.once('listening', r));
	url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
	vendor = new Promise((r) => server.once('connection', r));
	requestUrl = new Promise((r) => server.once('connection', (_, req) => r(req.url ?? '')));
});
afterEach(() => new Promise((r) => server.close(r)));

const nextJson = (ws: WebSocket, type: string) =>
	new Promise<any>((resolve) => {
		const on = (data: WebSocket.RawData, binary: boolean) => {
			if (binary) return;
			const msg = JSON.parse(data.toString());
			if (msg.type === type) {
				ws.off('message', on);
				resolve(msg);
			}
		};
		ws.on('message', on);
	});

const allJson = (ws: WebSocket) => {
	const seen: any[] = [];
	ws.on('message', (data, binary) => !binary && seen.push(JSON.parse(data.toString())));
	return seen;
};

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const tool = { name: 'set_chat_language', description: 'Switch language', parameters: { type: 'object' } };

/** The same handlers for either vendor: what the core would pass. */
function recorder(overrides: Partial<SpeechToSpeechOptions> = {}) {
	const log = { ready: 0, audio: [] as Buffer[], audioEnd: 0, user: [] as string[], assistant: [] as string[], interrupts: 0, turns: [] as SpeechTurn[], usage: [] as SpeechUsage[], errors: [] as string[], warnings: [] as string[], closed: 0 };
	const options: SpeechToSpeechOptions = {
		instructions: async () => 'be kind',
		tools: [tool],
		executeTool: async () => ({ ok: true }),
		onReady: () => log.ready++,
		onAudio: (chunk) => log.audio.push(chunk),
		onAudioEnd: () => log.audioEnd++,
		onUserText: (text) => log.user.push(text),
		onAssistantText: (delta) => log.assistant.push(delta),
		onInterrupt: () => log.interrupts++,
		onTurn: (turn) => log.turns.push(turn),
		onUsage: (usage) => log.usage.push(usage),
		onError: (e) => log.errors.push(e.message),
		onWarning: (e) => log.warnings.push(e.message),
		onClose: () => log.closed++,
		...overrides,
	};
	return { log, options };
}

test('openaiRealtime gives the shared events, answers two tool calls with one response.create, and prices usage', async () => {
	const ran: unknown[] = [];
	const { log, options } = recorder({ executeTool: async (name, args) => (ran.push([name, args]), name === 'none' ? undefined : { ok: true }) });
	const session = openaiRealtime({ apiKey: 'k', url, model: 'm', transcribeModel: 't', prices: { textInput: 4, textOutput: 24, audioInput: 32, audioOutput: 64, cachedInput: 0.4 } }).open(options);
	const ws = await vendor;
	const update = await nextJson(ws, 'session.update');
	expect(update.session).toMatchObject({ instructions: 'be kind', tools: [{ type: 'function', name: 'set_chat_language' }] });
	const seen = allJson(ws);

	// Audio sent before the session is configured waits for session.updated.
	session.sendAudio(Buffer.from([1, 2]));
	const appended = nextJson(ws, 'input_audio_buffer.append');
	ws.send(JSON.stringify({ type: 'session.updated' }));
	expect((await appended).audio).toBe(Buffer.from([1, 2]).toString('base64'));
	expect(log.ready).toBe(1);

	ws.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'i1' }));
	ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Hindi please' }));
	ws.send(JSON.stringify({ type: 'response.created' }));
	ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'set_chat_language', call_id: 'c1', arguments: '{"languageCode":"hi"}' }));
	ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'none', call_id: 'c2', arguments: '{}' }));
	ws.send(JSON.stringify({ type: 'response.done', response: { usage: { input_tokens: 10, output_tokens: 2, input_token_details: { text_tokens: 10 }, output_token_details: { text_tokens: 2 } } } }));
	await tick();
	const outputs = seen.filter((e) => e.type === 'conversation.item.create').map((e) => e.item);
	expect(outputs).toEqual([
		{ type: 'function_call_output', call_id: 'c1', output: '{"ok":true}' },
		// A tool that returns nothing still answers the model.
		{ type: 'function_call_output', call_id: 'c2', output: '{}' },
	]);
	expect(seen.filter((e) => e.type === 'response.create')).toHaveLength(2); // one for the committed turn, one after both tools
	expect(log.turns).toEqual([]);

	ws.send(JSON.stringify({ type: 'response.output_audio.delta', delta: Buffer.from([5, 6]).toString('base64') }));
	ws.send(JSON.stringify({ type: 'response.output_audio_transcript.delta', delta: 'Done.' }));
	ws.send(JSON.stringify({ type: 'response.output_audio.done' }));
	ws.send(JSON.stringify({ type: 'response.done', response: { usage: { input_tokens: 1000, output_tokens: 500, input_token_details: { text_tokens: 200, audio_tokens: 800, cached_tokens_details: { audio_tokens: 100 } }, output_token_details: { audio_tokens: 500 } } } }));
	await tick();

	expect(ran).toEqual([['set_chat_language', { languageCode: 'hi' }], ['none', {}]]);
	expect(log.audio).toEqual([Buffer.from([5, 6])]);
	expect(log.audioEnd).toBe(1);
	expect(log.user).toEqual(['Hindi please']);
	expect(log.assistant).toEqual(['Done.']);
	expect(log.turns).toEqual([{ userTranscript: 'Hindi please', assistantText: 'Done.', toolCalls: [expect.objectContaining({ toolName: 'set_chat_language', toolCallId: 'c1' }), expect.objectContaining({ toolName: 'none', output: undefined })] }]);
	expect(log.usage.map((u) => u.units)).toEqual([12, 1500]);
	expect(log.usage[1]).toMatchObject({ kind: 'speech-to-speech', unit: 'token', tokens: { textIn: 200, audioIn: 800, cachedAudioIn: 100, audioOut: 500 } });
	// 200 text in at $4, 700 audio in at $32, 100 cached at $0.40, 500 audio out at $64, per million.
	expect(log.usage[1].costUsd).toBeCloseTo((200 * 4 + 700 * 32 + 100 * 0.4 + 500 * 64) / 1e6, 10);
	session.close();
});

test('realtimeUsage reports tokens without a cost when no prices are given', () => {
	expect(realtimeUsage({ input_tokens: 3, output_tokens: 4 })).toMatchObject({ units: 7, costUsd: undefined });
});

test('openaiRealtime ends the call with onError when OpenAI refuses the settings, and stops holding audio', async () => {
	const { log, options } = recorder();
	const session = openaiRealtime({ apiKey: 'k', url }).open(options);
	const ws = await vendor;
	await nextJson(ws, 'session.update');
	session.sendAudio(Buffer.from([1, 2]));
	ws.send(JSON.stringify({ type: 'error', error: { message: 'Invalid value: voice' } }));
	await tick();
	expect(log.errors).toEqual(['Invalid value: voice']);
	expect(log.closed).toBe(1);
	expect(log.ready).toBe(0);
});

test('openaiRealtime gives up with onError when the session is never configured', async () => {
	const { log, options } = recorder();
	openaiRealtime({ apiKey: 'k', url, setupTimeoutMs: 100 }).open(options);
	await vendor;
	await tick(200);
	expect(log.errors).toEqual(['OpenAI Realtime did not accept the session within 100ms']);
});

test('a throwing app callback goes to onWarning instead of crashing the process', async () => {
	const { log, options } = recorder({
		onReady: () => {
			throw new Error('app bug');
		},
		onEvent: async () => {
			throw new Error('async app bug');
		},
	});
	const session = openaiRealtime({ apiKey: 'k', url }).open(options);
	const ws = await vendor;
	await nextJson(ws, 'session.update');
	ws.send(JSON.stringify({ type: 'session.updated' }));
	await tick();
	expect(log.warnings).toEqual(expect.arrayContaining(['app bug', 'async app bug']));
	session.close();
});

test('openaiRealtime keeps an update made before the socket opens, and answers typed text', async () => {
	const { options } = recorder();
	const session = openaiRealtime({ apiKey: 'k', url }).open(options);
	session.update({ instructions: 'speak Hindi', language: 'hi-IN' });
	const ws = await vendor;
	const update = await nextJson(ws, 'session.update');
	expect(update.session.instructions).toBe('speak Hindi');
	expect(update.session.audio.input.transcription).toEqual({ model: 'gpt-4o-mini-transcribe', language: 'hi' });
	const seen = allJson(ws);
	session.sendText('a room for two');
	ws.send(JSON.stringify({ type: 'session.updated' }));
	await tick();
	expect(seen.map((e) => e.type)).toEqual(['session.update', 'conversation.item.create', 'response.create']);
	session.close();
});

test('deepgramAgent gives the shared events, holds audio until settings apply, and reports connection time', async () => {
	const { log, options } = recorder({
		executeTool: async () => {
			throw new Error('no such booking');
		},
	});
	const session = deepgramAgent({ apiKey: 'k', url, pricePerMinute: 0.059 }).open(options);
	const ws = await vendor;
	const received: Buffer[] = [];
	ws.on('message', (data, binary) => binary && received.push(data as Buffer));
	const settings = await nextJson(ws, 'Settings');
	expect(settings.agent.think).toMatchObject({ prompt: 'be kind', functions: [tool], provider: { type: 'open_ai', model: 'gpt-4o-mini' } });
	expect(settings.agent.speak.provider.model).toBe('aura-2-thalia-en');

	session.sendAudio(Buffer.from([1, 2]));
	await tick();
	expect(received).toEqual([]);
	ws.send(JSON.stringify({ type: 'SettingsApplied' }));
	await tick();
	expect(received).toEqual([Buffer.from([1, 2])]);
	expect(log.ready).toBe(1);

	const response = nextJson(ws, 'FunctionCallResponse');
	ws.send(JSON.stringify({ type: 'FunctionCallRequest', functions: [{ id: 'f1', name: 'set_chat_language', arguments: '{}' }] }));
	expect(await response).toEqual({ type: 'FunctionCallResponse', id: 'f1', name: 'set_chat_language', content: '{"error":"no such booking"}' });

	ws.send(JSON.stringify({ type: 'UserStartedSpeaking' }));
	ws.send(JSON.stringify({ type: 'ConversationText', role: 'user', content: 'Hello' }));
	ws.send(JSON.stringify({ type: 'ConversationText', role: 'assistant', content: 'Hi there.' }));
	ws.send(Buffer.from([9, 9]), { binary: true });
	ws.send(JSON.stringify({ type: 'AgentAudioDone' }));
	await tick();
	expect(log.audio).toEqual([Buffer.from([9, 9])]);
	expect(log.interrupts).toBe(1);
	expect(log.user).toEqual(['Hello']);
	expect(log.assistant).toEqual(['Hi there.']);
	expect(log.audioEnd).toBe(1);
	expect(log.turns).toEqual([{ userTranscript: 'Hello', assistantText: 'Hi there.', toolCalls: [expect.objectContaining({ toolCallId: 'f1', error: 'no such booking' })] }]);

	session.close();
	await tick();
	expect(log.usage).toHaveLength(1);
	expect(log.usage[0]).toMatchObject({ provider: 'deepgram', kind: 'speech-to-speech', unit: 'second' });
	expect(log.usage[0].costUsd).toBeCloseTo((log.usage[0].units / 60) * 0.059, 10);
	expect(log.closed).toBe(1);
});

test('deepgramAgent ends the call with onError when Deepgram refuses the settings', async () => {
	const { log, options } = recorder();
	deepgramAgent({ apiKey: 'k', url }).open(options);
	const ws = await vendor;
	await nextJson(ws, 'Settings');
	ws.send(JSON.stringify({ type: 'Error', description: 'bad think provider' }));
	await tick();
	expect(log.errors).toEqual(['bad think provider']);
	expect(log.closed).toBe(1);
});

test.each([
	['openaiRealtime', () => openaiRealtime({ apiKey: 'k', url }), 'session.update', { type: 'session.updated' }, 'OpenAI Realtime connection dropped'],
	['deepgramAgent', () => deepgramAgent({ apiKey: 'k', url }), 'Settings', { type: 'SettingsApplied' }, 'Deepgram Voice Agent connection dropped'],
] as const)('%s reports onError when the vendor drops a ready session, and nothing when close() ends it', async (_, make, setup, accepted, message) => {
	const dropped = recorder();
	make().open(dropped.options);
	let ws = await vendor;
	await nextJson(ws, setup);
	ws.send(JSON.stringify(accepted));
	await tick();
	ws.close();
	await tick();
	expect([dropped.log.ready, dropped.log.errors, dropped.log.closed]).toEqual([1, [message], 1]);

	vendor = new Promise((r) => server.once('connection', r));
	const ended = recorder();
	const session = make().open(ended.options);
	ws = await vendor;
	await nextJson(ws, setup);
	ws.send(JSON.stringify(accepted));
	await tick();
	session.close();
	await tick();
	expect([ended.log.errors, ended.log.closed]).toEqual([[], 1]);
});

test('openaiStt opens a GA transcription session, holds audio until it is ready and reports transcripts', async () => {
	const heard: [string, boolean][] = [];
	const events: string[] = [];
	const session = openaiStt({ apiKey: 'k', url, transcribeModel: 'gpt-4o-mini-transcribe', vadSilenceMs: 800, sampleRate: 24000 }).open(
		{
			onTranscript: (text, isFinal) => heard.push([text, isFinal]),
			onEndOfSpeech: () => events.push('end'),
			onSpeechStart: () => events.push('start'),
			onError: (e) => events.push(`error: ${e.message}`),
			onWarning: (e) => events.push(`warning: ${e.message}`),
		},
		{ language: 'hi', utteranceEndMs: 1200, keyterms: ['Taj'] },
	);
	const ws = await vendor;
	expect(await requestUrl).toBe('/?intent=transcription');
	const update = await nextJson(ws, 'session.update');
	expect(update.session).toEqual({
		type: 'transcription',
		audio: {
			input: {
				format: { type: 'audio/pcm', rate: 24000 },
				transcription: { model: 'gpt-4o-mini-transcribe', language: 'hi', prompt: 'Names that may come up: Taj.' },
				turn_detection: { type: 'server_vad', silence_duration_ms: 1200 },
			},
		},
	});

	session.write(Buffer.from([1, 2]));
	const appended = nextJson(ws, 'input_audio_buffer.append');
	ws.send(JSON.stringify({ type: 'session.updated' }));
	expect((await appended).audio).toBe(Buffer.from([1, 2]).toString('base64'));

	ws.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
	ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', delta: 'book a' }));
	ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Book a room.' }));
	ws.send(JSON.stringify({ type: 'error', error: { message: 'bad audio' } }));
	await tick();
	expect(heard).toEqual([['book a', false], ['Book a room.', true]]);
	// A vendor error the session survives is a warning: onError would end the call.
	expect(events).toEqual(['start', 'end', 'warning: bad audio']);
	session.close();
});

test('openaiStt leaves a language it cannot pass to detection, and fails when never configured', async () => {
	const errors: string[] = [];
	openaiStt({ apiKey: 'k', url, setupTimeoutMs: 100 }).open({ onTranscript() {}, onEndOfSpeech() {}, onError: (e) => errors.push(e.message) }, { language: 'multi' });
	const ws = await vendor;
	const update = await nextJson(ws, 'session.update');
	expect(update.session.audio.input.transcription).toEqual({ model: 'gpt-4o-mini-transcribe' });
	await tick(200);
	expect(errors).toEqual(['OpenAI STT did not accept the session within 100ms']);
});
