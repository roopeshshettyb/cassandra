// A whole voice call over Socket.IO on any of the three pipelines, with the events our backend's voice gateway uses.
//   npm run build && node --env-file=../../backend/.env examples/socket-io-server.mjs
// Connect with ?pipeline=gpt | deepgram | cascade (default gpt); CASCADE_STT=openai | deepgram | sarvam picks the cascade's speech to text.
// Every model and voice below is a default: change it freely.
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

/** The cascade's speech to text, picked with CASCADE_STT: every provider takes 24kHz PCM and gives the same callbacks. */
const sttProviders = {
	openai: () => openaiStt({ apiKey: env.OPENAI_API_KEY, url: 'wss://api.openai.com/v1/realtime', transcribeModel: 'gpt-4o-mini-transcribe', vadSilenceMs: 800, sampleRate: 24000 }),
	deepgram: () => deepgramStt({ apiKey: env.DEEPGRAM_API_KEY, model: 'nova-3', encoding: 'linear16', sampleRate: 24000, utteranceEndMs: 1000 }),
	sarvam: () =>
		sarvamStt({
			apiKey: env.SARVAM_API_KEY,
			url: 'wss://api.sarvam.ai/speech-to-text-realtime/ws',
			model: 'saaras:v4',
			language: 'auto',
			mode: 'codemix',
			encoding: 'linear16',
			sampleRate: 24000,
			sarvamSampleRate: 16000,
			resampleCutoffHz: 7000,
			silenceDurationMs: 2000,
			reconnectMs: 1000,
			reconnectMaxMs: 8000,
		}),
};
const cascadeStt = env.CASCADE_STT ?? 'openai';
if (!sttProviders[cascadeStt]) throw new Error(`CASCADE_STT must be one of ${Object.keys(sttProviders).join(', ')}`);

/** Each pipeline takes the socket and returns what to do with the caller's audio. */
const pipelines = {
	// OpenAI Realtime: speech in, speech out, one socket.
	gpt(socket) {
		const session = openaiRealtime({
			apiKey: env.OPENAI_API_KEY,
			url: 'wss://api.openai.com/v1/realtime',
			model: env.OPENAI_REALTIME_MODEL ?? 'gpt-4o-realtime-preview-2024-12-17',
			transcribeModel: 'gpt-4o-mini-transcribe',
		}).open({
			instructions: async () => INSTRUCTIONS,
			tools,
			executeTool,
			onEvent: (event) => {
				if (event.type === 'session.updated') socket.emit('voice_ready');
				else if (event.type === 'response.output_audio_transcript.delta') socket.emit('voice_text_chunk', { delta: event.delta ?? '' });
				else if (event.type === 'response.output_audio.delta') socket.emit('voice_audio_chunk', { delta: event.delta });
				else if (event.type === 'response.output_audio.done') socket.emit('voice_audio_end');
				// A tool round ends in response.done too; only the answer after it closes the turn.
				else if (event.type === 'response.done' && !event._skipVoiceTextEnd) socket.emit('voice_text_end', textEnd(session.consumeTurn()));
			},
			onError: (error) => socket.emit('error', { message: error.message }),
			onWarning: (error) => console.warn(`[gpt] ${error.message}`),
			onClose: () => socket.emit('voice_closed'),
		});
		return {
			audio: (base64) => session.send({ type: 'input_audio_buffer.append', audio: base64 }),
			playbackDone: () => session.playbackDone(),
			close: () => session.close(),
		};
	},

	// Deepgram Voice Agent: Deepgram listens and speaks, OpenAI thinks.
	deepgram(socket) {
		const session = deepgramAgent({
			apiKey: env.DEEPGRAM_API_KEY,
			url: 'wss://agent.deepgram.com/v1/agent/converse',
			listenModel: 'nova-3',
			thinkProvider: 'open_ai',
			thinkModel: 'gpt-4o-mini',
			thinkOpenaiApiKey: env.OPENAI_API_KEY,
			speakModel: 'aura-2-thalia-en',
		}).open({
			instructions: async () => INSTRUCTIONS,
			tools,
			executeTool,
			onEvent: (event) => {
				if (event.type === 'SettingsApplied') socket.emit('voice_ready');
				else if (event.type === 'audio_chunk') socket.emit('voice_audio_chunk', { delta: event.audio.toString('base64') });
				else if (event.type === 'ConversationText' && event.role === 'assistant') socket.emit('voice_text_chunk', { delta: event.content });
				else if (event.type === 'AgentAudioDone') {
					socket.emit('voice_audio_end');
					socket.emit('voice_text_end', textEnd(session.consumeTurn()));
				}
			},
			onError: (error) => socket.emit('error', { message: error.message }),
			onWarning: (error) => console.warn(`[deepgram] ${error.message}`),
			onClose: () => socket.emit('voice_closed'),
		});
		return { audio: (base64) => session.sendAudio(Buffer.from(base64, 'base64')), playbackDone: () => {}, close: () => session.close() };
	},

	// Cascade: speech to text, a chat model, text to speech. Any STT or TTS provider from the package fits here.
	cascade(socket) {
		const llm = new OpenAI({ apiKey: env.OPENAI_API_KEY });
		const history = [{ role: 'system', content: INSTRUCTIONS }];
		const tts = openaiTts({ apiKey: env.OPENAI_API_KEY, model: 'tts-1', voice: 'alloy', responseFormat: 'pcm', trimInitialBytes: 0 }).open();
		let heard = '';
		const stt = sttProviders[cascadeStt]().open({
			onTranscript: (text, isFinal) => {
				if (isFinal) heard += `${text} `;
			},
			onEndOfSpeech: async () => {
				const userTranscript = heard.trim();
				heard = '';
				if (!userTranscript) return;
				try {
					history.push({ role: 'user', content: userTranscript });
					const reply = (await llm.chat.completions.create({ model: 'gpt-4o-mini', messages: history })).choices[0].message.content ?? '';
					history.push({ role: 'assistant', content: reply });
					socket.emit('voice_text_chunk', { delta: reply });
					await tts.speak(reply, { onAudio: (chunk) => socket.emit('voice_audio_chunk', { delta: chunk.toString('base64') }) });
					socket.emit('voice_audio_end');
					socket.emit('voice_text_end', { text: reply, userTranscript, toolCalls: [] });
				} catch (error) {
					socket.emit('error', { message: error.message });
				}
			},
			onError: (error) => socket.emit('error', { message: error.message }),
		});
		socket.emit('voice_ready');
		return {
			audio: (base64) => stt.write(Buffer.from(base64, 'base64')),
			playbackDone: () => {},
			close: () => {
				stt.close();
				tts.close();
			},
		};
	},
};

const textEnd = ({ userTranscript, assistantText, toolCalls }) => ({ text: assistantText ?? '', userTranscript, toolCalls });

const io = new Server(createServer().listen(PORT), { cors: { origin: '*' } });
io.on('connection', (socket) => {
	const name = String(socket.handshake.query.pipeline ?? 'gpt');
	const start = pipelines[name];
	if (!start) {
		socket.emit('error', { message: `Unknown pipeline "${name}": use ${Object.keys(pipelines).join(', ')}` });
		return socket.disconnect();
	}
	let call = null;
	socket.on('voice_start', () => {
		try {
			call ??= start(socket);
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
console.log(`Voice example on :${PORT} — pipelines: ${Object.keys(pipelines).join(', ')}`);
