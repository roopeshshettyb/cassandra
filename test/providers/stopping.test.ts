import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { WebSocketServer } from 'ws';
import { openaiTts } from '../../src/providers/openai';
import { sarvamStt, sarvamTts } from '../../src/providers/sarvam';
import type { SpeechUsage } from '../../src/types/speech';

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
/** Waits until the check passes: fixed sleeps flake when the whole suite runs at once. */
const until = async (check: () => boolean) => {
	for (let i = 0; i < 100 && !check(); i++) await tick(20);
};

describe('openaiTts', () => {
	let http: Server;
	let baseUrl: string;
	let release: () => void;
	beforeEach(async () => {
		const held = new Promise<void>((r) => (release = r));
		// Sends three odd-sized chunks, the last only once the test releases it, as a slow vendor would.
		http = createServer(async (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/pcm' });
			res.write(Buffer.from([1, 2, 3]));
			await tick(30);
			res.write(Buffer.from([4, 5, 6]));
			await held;
			res.end(Buffer.from([7, 8]));
		});
		await new Promise<void>((r) => http.listen(0, r));
		baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
	});
	afterEach(() => {
		release();
		http.closeAllConnections();
		return new Promise((r) => http.close(r));
	});

	test('streams audio as it arrives, cut at whole samples', async () => {
		const chunks: Buffer[] = [];
		const speaking = openaiTts({ apiKey: 'k', baseUrl }).open().speak('Hi.', { onAudio: (c) => chunks.push(c) });
		await until(() => Buffer.concat(chunks).length >= 6);
		// Audio is out before the reply has finished.
		expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
		release();
		await speaking;
		expect(chunks.every((c) => c.length % 2 === 0)).toBe(true);
		expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
	});

	test('an abort stops the audio, resolves speak and still reports usage', async () => {
		const chunks: Buffer[] = [];
		const usage: SpeechUsage[] = [];
		const controller = new AbortController();
		const speaking = openaiTts({ apiKey: 'k', baseUrl }).open({ onUsage: (u) => usage.push(u) }).speak('Hello there.', { onAudio: (c) => chunks.push(c), signal: controller.signal });
		await until(() => Buffer.concat(chunks).length >= 6);
		controller.abort();
		await speaking;
		release();
		await tick();
		expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
		expect(usage).toEqual([expect.objectContaining({ provider: 'openai', units: 12 })]);
	});

	test('close stops what is speaking and refuses more', async () => {
		const session = openaiTts({ apiKey: 'k', baseUrl }).open();
		const speaking = session.speak('Hi.', { onAudio() {} });
		await tick(100);
		session.close();
		await speaking;
		await expect(session.speak('again', { onAudio() {} })).rejects.toThrow('closed');
	});
});

describe('sarvam', () => {
	let server: WebSocketServer;
	let url: string;
	let connections: number;
	beforeEach(async () => {
		connections = 0;
		server = new WebSocketServer({ port: 0 });
		server.on('connection', () => connections++);
		await new Promise((r) => server.once('listening', r));
		url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	afterEach(() => {
		server.clients.forEach((c) => c.terminate());
		return new Promise((r) => server.close(r));
	});

	test('sarvamTts close() during the retry opens no new connection', async () => {
		// The vendor never answers, so the first attempt times out and the retry waits retryDelayMs.
		const session = sarvamTts({ apiKey: 'k', url, responseTimeoutMs: 100, retryDelayMs: 200 }).open();
		const speaking = session.speak('Hello', { onAudio() {} }).catch(() => undefined);
		await tick(150);
		session.close();
		await speaking;
		await tick(400);
		expect(connections).toBe(1);
	});

	test('sarvamStt gives up with onError once reconnects run out', async () => {
		server.on('connection', (ws) => ws.close());
		const errors: string[] = [];
		const session = sarvamStt({ apiKey: 'k', url, reconnectMs: 10, reconnectMaxMs: 20, maxReconnects: 2 }).open({ onTranscript() {}, onEndOfSpeech() {}, onError: (e) => errors.push(e.message) });
		session.write(Buffer.alloc(4800));
		await tick(500);
		expect(errors).toEqual(['Sarvam STT could not reconnect after 2 attempts']);
		expect(connections).toBe(3);
		session.close();
	});

	test('sarvamStt keeps the call through a refused connection: the vendor error is a warning, not onError', async () => {
		// The first connection is refused the way Sarvam refuses one opened too soon; the next one hears the caller.
		server.on('connection', (ws) => {
			if (connections === 1) {
				ws.send(JSON.stringify({ event: 'error', message: 'Rate limit exceeded', code: 'rate_limit' }));
				ws.close();
			} else ws.send(JSON.stringify({ event: 'transcript.final', text: 'book a room' }));
		});
		const errors: string[] = [];
		const warnings: string[] = [];
		const heard: string[] = [];
		const session = sarvamStt({ apiKey: 'k', url, reconnectMs: 10 }).open({
			onTranscript: (text) => heard.push(text),
			onEndOfSpeech() {},
			onError: (e) => errors.push(e.message),
			onWarning: (e) => warnings.push(e.message),
		});
		await until(() => heard.length > 0);
		expect({ errors, warnings, heard, connections }).toEqual({ errors: [], warnings: ['Rate limit exceeded (rate_limit)'], heard: ['book a room'], connections: 2 });
		session.close();
	});

	test('sarvamStt ends the session once on a refused key, without reconnecting', async () => {
		server.on('connection', (ws) => ws.send(JSON.stringify({ event: 'error', message: 'Invalid subscription key.', code: 'invalid_subscription_key' })));
		const errors: string[] = [];
		const session = sarvamStt({ apiKey: 'k', url, reconnectMs: 10 }).open({ onTranscript() {}, onEndOfSpeech() {}, onError: (e) => errors.push(e.message) });
		await tick(300);
		expect(errors).toEqual(['Invalid subscription key. (invalid_subscription_key)']);
		expect(connections).toBe(1);
		session.close();
	});

	test('sarvamStt works from the apiKey alone', () => {
		expect(() => sarvamStt({ apiKey: 'k', url }).open({ onTranscript() {}, onEndOfSpeech() {} }).close()).not.toThrow();
	});
});
