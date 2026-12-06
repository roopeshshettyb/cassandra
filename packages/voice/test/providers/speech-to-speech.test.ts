import { AddressInfo } from 'net';
import WebSocket, { WebSocketServer } from 'ws';
import { deepgramAgent } from '../../src/providers/deepgram';
import { openaiRealtime, openaiStt } from '../../src/providers/openai';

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

const tool = { name: 'set_chat_language', description: 'Switch language', parameters: { type: 'object' } };

test('openaiRealtime runs a tool round, sums its usage and marks the tool round so no text end is sent', async () => {
	const events: any[] = [];
	const ran: unknown[] = [];
	const session = openaiRealtime({ apiKey: 'k', url, model: 'm', transcribeModel: 't' }).open({
		instructions: async () => 'be kind',
		tools: [tool],
		executeTool: async (name, args) => (ran.push([name, args]), { ok: true }),
		onEvent: (e) => events.push(e),
	});
	const ws = await vendor;
	const update = await nextJson(ws, 'session.update');
	expect(update.session).toMatchObject({ instructions: 'be kind', tools: [{ type: 'function', name: 'set_chat_language' }] });

	// Audio sent before the session is configured waits for session.updated.
	session.send({ type: 'input_audio_buffer.append', audio: 'AA==' });
	const appended = nextJson(ws, 'input_audio_buffer.append');
	ws.send(JSON.stringify({ type: 'session.updated' }));
	await appended;

	const answered = nextJson(ws, 'response.create');
	ws.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'i1' }));
	await answered;

	const output = nextJson(ws, 'conversation.item.create');
	ws.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'set_chat_language', call_id: 'c1', arguments: '{"languageCode":"hi"}' }));
	expect((await output).item).toEqual({ type: 'function_call_output', call_id: 'c1', output: '{"ok":true}' });

	ws.send(JSON.stringify({ type: 'response.done', response: { usage: { input_tokens: 10, output_tokens: 2 } } }));
	ws.send(JSON.stringify({ type: 'response.output_audio_transcript.done', transcript: 'Done.' }));
	ws.send(JSON.stringify({ type: 'response.done', response: { usage: { input_tokens: 5, output_tokens: 3 } } }));
	await new Promise((r) => setTimeout(r, 50));

	const dones = events.filter((e) => e.type === 'response.done');
	expect(dones.map((e) => e._skipVoiceTextEnd)).toEqual([true, undefined]);
	expect(ran).toEqual([['set_chat_language', { languageCode: 'hi' }]]);
	const turn = session.consumeTurn();
	expect(turn).toMatchObject({ assistantText: 'Done.', toolCalls: [{ toolName: 'set_chat_language', toolCallId: 'c1' }], usage: { input_tokens: 15, output_tokens: 5 } });
	expect(session.consumeTurn().toolCalls).toEqual([]);
	session.close();
});

test('deepgramAgent holds audio until settings apply and answers function calls', async () => {
	const audio: Buffer[] = [];
	const session = deepgramAgent({ apiKey: 'k', url, listenModel: 'l', thinkProvider: 'open_ai', thinkModel: 'm', speakModel: 's' }).open({
		instructions: async () => 'be kind',
		tools: [tool],
		executeTool: async () => {
			throw new Error('no such booking');
		},
		onEvent: (e) => e.type === 'audio_chunk' && audio.push(e.audio),
	});
	const ws = await vendor;
	const received: Buffer[] = [];
	ws.on('message', (data, binary) => binary && received.push(data as Buffer));
	const settings = await nextJson(ws, 'Settings');
	expect(settings.agent.think).toMatchObject({ prompt: 'be kind', functions: [tool] });

	session.sendAudio(Buffer.from([1, 2]));
	await new Promise((r) => setTimeout(r, 50));
	expect(received).toEqual([]);
	ws.send(JSON.stringify({ type: 'SettingsApplied' }));
	await new Promise((r) => setTimeout(r, 50));
	expect(received).toEqual([Buffer.from([1, 2])]);

	const response = nextJson(ws, 'FunctionCallResponse');
	ws.send(JSON.stringify({ type: 'FunctionCallRequest', functions: [{ id: 'f1', name: 'set_chat_language', arguments: '{}' }] }));
	expect(await response).toEqual({ type: 'FunctionCallResponse', id: 'f1', name: 'set_chat_language', content: '{"error":"no such booking"}' });

	ws.send(Buffer.from([9, 9]), { binary: true });
	ws.send(JSON.stringify({ type: 'ConversationText', role: 'user', content: 'Hello' }));
	await new Promise((r) => setTimeout(r, 50));
	expect(audio).toEqual([Buffer.from([9, 9])]);
	expect(session.consumeTurn()).toMatchObject({ userTranscript: 'Hello', toolCalls: [{ toolCallId: 'f1', error: 'no such booking' }] });
	session.close();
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
		},
		{ language: 'hi', utteranceEndMs: 1200 },
	);
	const ws = await vendor;
	expect(await requestUrl).toBe('/?intent=transcription');
	const update = await nextJson(ws, 'session.update');
	expect(update.session).toEqual({
		type: 'transcription',
		audio: {
			input: {
				format: { type: 'audio/pcm', rate: 24000 },
				transcription: { model: 'gpt-4o-mini-transcribe', language: 'hi' },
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
	await new Promise((r) => setTimeout(r, 50));
	expect(heard).toEqual([['book a', false], ['Book a room.', true]]);
	expect(events).toEqual(['start', 'end', 'error: bad audio']);
	session.close();
});
