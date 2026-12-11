import { EventEmitter } from 'events';

// A stand-in for the SDK's live socket: connected only once the test says so.
const live = Object.assign(new EventEmitter(), {
	connected: false,
	sent: [] as ArrayBuffer[],
	setupConnection() {},
	isConnected() {
		return this.connected;
	},
	send(data: ArrayBuffer) {
		this.sent.push(data);
	},
	requestClose() {},
	disconnect() {},
});
jest.mock('@deepgram/sdk', () => ({
	...jest.requireActual('@deepgram/sdk'),
	createClient: () => ({ listen: { live: () => live } }),
}));

import { LiveTranscriptionEvents } from '@deepgram/sdk';
import { deepgramStt } from '../../src/providers/deepgram';

test('deepgramStt holds audio written before the socket opens and sends it on open', () => {
	const session = deepgramStt({ apiKey: 'test', model: 'nova-3', encoding: 'linear16', sampleRate: 24000, utteranceEndMs: 1000 }).open({ onTranscript() {}, onEndOfSpeech() {} });
	session.write(Buffer.from([1, 2]));
	expect(live.sent).toEqual([]);

	live.connected = true;
	live.emit(LiveTranscriptionEvents.Open);
	session.write(Buffer.from([3, 4]));
	expect(live.sent.map((b) => [...new Uint8Array(b)])).toEqual([[1, 2], [3, 4]]);
	session.close();
});
