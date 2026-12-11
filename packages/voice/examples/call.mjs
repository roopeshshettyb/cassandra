// One spoken turn against examples/socket-io-server.mjs: says the recorded "book a room" line and prints the answer.
//   node examples/call.mjs gpt | deepgram | cascade
import { readFileSync } from 'node:fs';
import { io } from 'socket.io-client';

const pipeline = process.argv[2] ?? 'gpt';
const audio = readFileSync(new URL('../test/providers/fixtures/audio/book-a-room.pcm', import.meta.url)); // 24kHz mono PCM
const socket = io(`http://localhost:${process.env.VOICE_EXAMPLE_PORT ?? 3005}`, { query: { pipeline } });
let audioBytes = 0;

const finish = (code, message) => {
	console.log(message);
	socket.emit('voice_stop');
	socket.close();
	process.exit(code);
};
setTimeout(() => finish(1, `[${pipeline}] no answer within 30s`), 30000);

socket.on('connect', () => socket.emit('voice_start'));
socket.on('error', ({ message }) => finish(1, `[${pipeline}] error: ${message}`));
socket.on('voice_closed', () => finish(1, `[${pipeline}] the vendor closed the call (see the server log)`));
socket.on('voice_ready', async () => {
	console.log(`[${pipeline}] ready, speaking…`);
	// 100ms chunks at real-time pace, as a microphone would send them.
	for (let i = 0; i < audio.length; i += 4800) {
		socket.emit('voice_client_chunk', { audio: audio.subarray(i, i + 4800).toString('base64') });
		await new Promise((r) => setTimeout(r, 100));
	}
});
socket.on('voice_audio_chunk', ({ delta }) => (audioBytes += Buffer.from(delta, 'base64').length));
socket.on('voice_text_end', ({ text, userTranscript, toolCalls }) => {
	socket.emit('voice_playback_done');
	finish(0, `[${pipeline}] caller: ${userTranscript ?? '?'}\n[${pipeline}] agent:  ${text}\n[${pipeline}] ${(audioBytes / 48000).toFixed(1)}s of audio back, ${toolCalls?.length ?? 0} tool calls`);
});
