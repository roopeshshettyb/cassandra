// A whole voice call over Socket.IO on any of the three pipelines, with the events our backend's voice gateway uses.
//   npm run build && node --env-file=../../backend/dev.env examples/socket-io-server.mjs
// Connect with ?pipeline=gpt | deepgram | cascade (default gpt); CASCADE_STT=openai | deepgram | sarvam picks the cascade's speech to text.
// Every provider runs on the package's defaults (the backend's tuned values): only keys are passed.
import { createServer } from 'node:http';
import OpenAI from 'openai';
import { Server } from 'socket.io';
import { deepgramAgent, deepgramStt } from 'numa-ai/deepgram';
import { openaiRealtime, openaiStt, openaiTts } from 'numa-ai/openai';
import { sarvamStt } from 'numa-ai/sarvam';

const env = process.env;
const PORT = Number(env.VOICE_EXAMPLE_PORT ?? 3005);
const INSTRUCTIONS = 'You are a hotel concierge on a phone call. Answer in one or two short sentences.';
const tools = [{ name: 'get_local_time', description: 'The current time at the hotel', parameters: { type: 'object', properties: {} } }];
const executeTool = async () => ({ time: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' }) });
/** The final transcript can arrive after end of speech (Sarvam: ~120ms later). The backend waits up to this long for it. */
const FINAL_TRANSCRIPT_GRACE_MS = 1500;

/** The cascade's speech to text, picked with CASCADE_STT: every provider takes 24kHz PCM and gives the same callbacks. */
const sttProviders = {
	openai: () => openaiStt({ apiKey: env.OPENAI_API_KEY }),
	deepgram: () => deepgramStt({ apiKey: env.DEEPGRAM_API_KEY }),
	sarvam: () => sarvamStt({ apiKey: env.SARVAM_API_KEY }),
};
const cascadeStt = env.CASCADE_STT ?? 'openai';
if (!sttProviders[cascadeStt]) throw new Error(`CASCADE_STT must be one of ${Object.keys(sttProviders).join(', ')}`);

const realtimeProviders = {
	gpt: () => openaiRealtime({ apiKey: env.OPENAI_API_KEY, model: env.OPENAI_REALTIME_MODEL }),
	deepgram: () => deepgramAgent({ apiKey: env.DEEPGRAM_API_KEY, thinkOpenaiApiKey: env.OPENAI_API_KEY }),
};

const log = (name) => (usage) => console.log(`[${name}] usage: ${usage.units.toFixed(1)} ${usage.unit}s${usage.costUsd === undefined ? '' : `, $${usage.costUsd.toFixed(5)}`}`);

/**
 * Speech to speech: one function drives either vendor, because both take the same handlers.
 * `onEnd` tells the connection the vendor has gone, so voice_start can open a new call.
 */
function speechToSpeech(name, socket, onEnd) {
	const session = realtimeProviders[name]().open({
		instructions: async () => INSTRUCTIONS,
		tools,
		executeTool,
		onReady: () => socket.emit('voice_ready'),
		onAudio: (chunk) => socket.emit('voice_audio_chunk', { delta: chunk.toString('base64') }),
		onAudioEnd: () => socket.emit('voice_audio_end'),
		onUserText: (text) => socket.emit('voice_user_message', { text }),
		onAssistantText: (delta) => socket.emit('voice_text_chunk', { delta }),
		onInterrupt: () => socket.emit('voice_interrupted'),
		onTurn: ({ userTranscript, assistantText, toolCalls }) => {
			socket.emit('voice_text_end', { text: assistantText ?? '', userTranscript, toolCalls });
			socket.emit('voice_turn_end');
		},
		onUsage: log(name),
		onError: (error) => socket.emit('error', { message: error.message }),
		// The vendor's own error events: the call goes on, but the client hears about them.
		onWarning: (error) => {
			console.warn(`[${name}] ${error.message}`);
			socket.emit('voice_warning', { message: error.message });
		},
		onClose: () => {
			socket.emit('voice_closed');
			onEnd();
		},
	});
	return {
		audio: (base64) => session.sendAudio(Buffer.from(base64, 'base64')),
		playbackDone: () => {
			session.playbackDone();
			socket.emit('voice_ready');
		},
		close: () => session.close(),
	};
}

/** Cascade: speech to text, a chat model, text to speech. Any STT or TTS provider from the package fits here. */
function cascade(socket) {
	const llm = new OpenAI({ apiKey: env.OPENAI_API_KEY, baseURL: 'https://api.openai.com/v1' });
	const history = [{ role: 'system', content: INSTRUCTIONS }];
	const tts = openaiTts({ apiKey: env.OPENAI_API_KEY }).open({ onUsage: log('tts') });
	let heard = '';
	let waiting = null;
	let speaking = null;

	const answer = async (userTranscript) => {
		socket.emit('voice_user_message', { text: userTranscript });
		history.push({ role: 'user', content: userTranscript });
		speaking = new AbortController();
		const { signal } = speaking;
		const onAudio = (chunk) => socket.emit('voice_audio_chunk', { delta: chunk.toString('base64') });
		// Spoken a sentence at a time as the reply streams, so the caller hears the first one early.
		let reply = '';
		let sentence = '';
		let spoken = Promise.resolve();
		const say = (text) => (spoken = spoken.then(() => !signal.aborted && tts.speak(text, { onAudio, signal })));
		const stream = await llm.chat.completions.create({ model: 'gpt-4o-mini', messages: history, stream: true }, { signal });
		for await (const part of stream) {
			const delta = part.choices[0]?.delta?.content ?? '';
			if (!delta) continue;
			reply += delta;
			sentence += delta;
			socket.emit('voice_text_chunk', { delta });
			const end = sentence.search(/[.!?](\s|$)/);
			if (end >= 0) {
				say(sentence.slice(0, end + 1).trim());
				sentence = sentence.slice(end + 1);
			}
		}
		if (sentence.trim()) say(sentence.trim());
		await spoken;
		history.push({ role: 'assistant', content: reply });
		socket.emit('voice_audio_end');
		socket.emit('voice_text_end', { text: reply, userTranscript, toolCalls: [] });
		socket.emit('voice_turn_end');
	};

	const endTurn = () => {
		waiting = null;
		const userTranscript = heard.trim();
		heard = '';
		if (!userTranscript) return;
		answer(userTranscript).catch((error) => !speaking?.signal.aborted && socket.emit('error', { message: error.message }));
	};

	const stt = sttProviders[cascadeStt]().open({
		onTranscript: (text, isFinal) => {
			if (!isFinal) return;
			heard += `${text} `;
			// The final that was being waited for has come: answer now.
			if (waiting) {
				clearTimeout(waiting);
				endTurn();
			}
		},
		onEndOfSpeech: () => {
			if (heard.trim()) return endTurn();
			// Nothing final yet: give the late final transcript time to arrive before dropping the turn.
			waiting = setTimeout(endTurn, FINAL_TRANSCRIPT_GRACE_MS);
		},
		// The caller talked over the reply: stop it, as the gateway's barge-in does.
		onSpeechStart: () => {
			if (!speaking || speaking.signal.aborted) return;
			speaking.abort();
			socket.emit('voice_interrupted');
		},
		onUsage: log(`stt:${cascadeStt}`),
		onError: (error) => socket.emit('error', { message: error.message }),
	});
	socket.emit('voice_ready');
	return {
		audio: (base64) => stt.write(Buffer.from(base64, 'base64')),
		playbackDone: () => socket.emit('voice_ready'),
		close: () => {
			clearTimeout(waiting);
			speaking?.abort();
			stt.close();
			tts.close();
		},
	};
}

const io = new Server(createServer().listen(PORT), { cors: { origin: '*' } });
io.on('connection', (socket) => {
	const name = String(socket.handshake.query.pipeline ?? 'gpt');
	if (name !== 'cascade' && !realtimeProviders[name]) {
		socket.emit('error', { message: `Unknown pipeline "${name}": use gpt, deepgram, cascade` });
		return socket.disconnect();
	}
	let call = null;
	socket.on('voice_start', () => {
		try {
			call ??= name === 'cascade' ? cascade(socket) : speechToSpeech(name, socket, () => (call = null));
		} catch (error) {
			socket.emit('error', { message: error.message });
		}
	});
	socket.on('voice_client_chunk', ({ audio } = {}) => (audio ? call?.audio(audio) : socket.emit('error', { message: 'audio is required' })));
	socket.on('voice_playback_done', () => call?.playbackDone());
	const stop = () => {
		call?.close();
		call = null;
	};
	socket.on('voice_stop', stop);
	socket.on('disconnect', stop);
});
console.log(`Voice example on :${PORT} — pipelines: gpt, deepgram, cascade (CASCADE_STT=${cascadeStt})`);
