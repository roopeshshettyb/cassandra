import WebSocket from 'ws';
import type { SttProvider, TtsProvider } from '../../types/speech';

const asError = (err: any) => (err instanceof Error ? err : new Error(err?.message ?? String(err)));

/** Sarvam speaks 'auto' or a region-qualified code; anything else is another provider's dialect. */
const isSarvamLanguage = (value?: string | null) => typeof value === 'string' && (value === 'auto' || /^[a-z]{2}-[A-Z]{2}$/.test(value));

/**
 * A stateful PCM rate converter. The filter and the read position carry across chunks,
 * or every chunk boundary lands a click in the caller's speech and the words either side go missing.
 * Low-passed before decimating, because anything above the new Nyquist folds back into the speech as noise.
 */
export function createPcmResampler(fromRate: number, toRate: number, cutoffHz: number) {
	const ratio = fromRate / toRate;
	const dt = 1 / fromRate;
	const alpha = dt / (1 / (2 * Math.PI * cutoffHz) + dt);
	let filtered = 0;
	let previous = 0;
	let phase = 0;

	return (input: Buffer): Buffer => {
		const count = input.length >> 1;
		if (count === 0) return Buffer.alloc(0);
		// The previous chunk's last sample sits at index 0, so a read position between chunks still has both neighbours.
		const samples = new Float32Array(count + 1);
		samples[0] = previous;
		for (let i = 0; i < count; i += 1) {
			filtered += alpha * (input.readInt16LE(i * 2) / 32768 - filtered);
			samples[i + 1] = filtered;
		}
		const out: number[] = [];
		while (phase <= count) {
			const index = Math.floor(phase);
			const fraction = phase - index;
			const value = samples[index] * (1 - fraction) + (samples[index + 1] ?? samples[index]) * fraction;
			out.push(Math.max(-32768, Math.min(32767, Math.round(value * 32768))));
			phase += ratio;
		}
		phase -= count;
		previous = samples[count];
		const buffer = Buffer.alloc(out.length * 2);
		out.forEach((value, i) => buffer.writeInt16LE(value, i * 2));
		return buffer;
	};
}

export interface SarvamSttConfig {
	apiKey: string;
	url: string;
	/** saaras:v4: only v4 accepts keyterms, which make a property's own name transcribe right. */
	model: string;
	/** 'auto' hears Hindi and English without being told which is coming. */
	language: string;
	/** 'codemix': left unset, Sarvam was measured handing back an English translation. */
	mode: string;
	encoding: string;
	/** Of the audio written. Sarvam takes 8k or 16k only, so it is converted on the way in. */
	sampleRate: number;
	sarvamSampleRate: number;
	/** Just under the Nyquist of sarvamSampleRate, so nothing folds back into the speech. */
	resampleCutoffHz: number;
	/** Pause that ends a turn. Sarvam's own 1000ms split "a room for… the twenty sixth" into two turns. */
	silenceDurationMs: number;
	/** First wait before reopening a refused or dropped connection, doubled on each failure up to reconnectMaxMs. */
	reconnectMs: number;
	reconnectMaxMs: number;
	/** Leave out to report usage without a cost. */
	pricePerMinute?: number;
}

/**
 * Sarvam realtime STT. Hears "shrijit at the rate gmail dot com" as the address, not the words,
 * and does its own endpointing: the turn ends when Sarvam says speech ended.
 */
export function sarvamStt(config: SarvamSttConfig): SttProvider {
	if (!config.apiKey) throw new Error('Sarvam STT needs an apiKey');
	return {
		open(handlers, options) {
			const keyterms = (options?.keyterms ?? []).filter((term) => term.length > 0);
			const query = new URLSearchParams({
				model: config.model,
				// A caller's code is honoured only in Sarvam's spelling: a plain 'en' would be rejected and lose detection.
				language_code: isSarvamLanguage(options?.language) ? String(options?.language) : config.language,
				mode: config.mode,
				encoding: config.encoding,
				sample_rate: String(config.sarvamSampleRate),
				silence_duration_ms: String(options?.utteranceEndMs ?? config.silenceDurationMs),
			});
			// A JSON array, not a comma-joined string: the endpoint is strict.
			if (keyterms.length > 0) query.set('keyterms', JSON.stringify(keyterms));

			const resample = createPcmResampler(config.sampleRate, config.sarvamSampleRate, config.resampleCutoffHz);
			let closed = false;
			let bytes = 0;
			// Anything spoken before the socket is up is held: that gap is where opening words go missing.
			let pending: string[] = [];
			let socket: WebSocket;
			let retryMs = config.reconnectMs;

			const send = (payload: string) => {
				if (socket.readyState === WebSocket.OPEN) socket.send(payload);
				else pending.push(payload);
			};

			const connect = () => {
				socket = new WebSocket(`${config.url}?${query.toString()}`, { headers: { 'API-SUBSCRIPTION-KEY': config.apiKey } });
				socket.on('open', () => {
					retryMs = config.reconnectMs;
					for (const payload of pending) socket.send(payload);
					pending = [];
				});
				// Measured: Sarvam refuses a connection opened soon after five others, and a session that kept
				// the refused socket heard nothing for the rest of the call. So it opens again, holding the audio.
				socket.on('close', () => {
					if (closed) return;
					setTimeout(() => !closed && connect(), retryMs);
					retryMs = Math.min(retryMs * 2, config.reconnectMaxMs);
				});
				socket.on('message', (raw: Buffer) => {
					if (closed) return;
					let message: any;
					try {
						message = JSON.parse(raw.toString());
					} catch {
						return;
					}
					const text = typeof message?.text === 'string' ? message.text.trim() : '';
					if (message?.event === 'transcript.partial' && text) handlers.onTranscript(text, false);
					else if (message?.event === 'transcript.final' && text) handlers.onTranscript(text, true);
					else if (message?.event === 'vad.speech_start') handlers.onSpeechStart?.();
					else if (message?.event === 'vad.speech_end') handlers.onEndOfSpeech();
					else if (message?.event === 'error') handlers.onError?.(new Error(`${message?.message ?? 'Sarvam STT error'} (${message?.code})`));
				});
				socket.on('error', (err) => !closed && handlers.onError?.(asError(err)));
			};
			connect();

			return {
				write(audio) {
					if (closed) return;
					bytes += audio.byteLength;
					const converted = resample(audio);
					if (converted.length > 0) send(JSON.stringify({ event: 'audio_input', audio: converted.toString('base64') }));
				},
				end() {
					if (!closed) send(JSON.stringify({ event: 'audio_end' }));
				},
				close() {
					if (closed) return;
					closed = true;
					pending = [];
					try {
						socket.close();
					} catch {
						// already gone
					}
					const seconds = bytes / (config.sampleRate * 2);
					if (seconds > 0) {
						handlers.onUsage?.({ provider: 'sarvam', kind: 'stt', units: seconds, unit: 'second', costUsd: config.pricePerMinute === undefined ? undefined : (seconds / 60) * config.pricePerMinute });
					}
				},
			};
		},
	};
}

/** Chat language code -> Sarvam's BCP-47 target_language_code. */
const SARVAM_LANGUAGES: Record<string, string> = {
	en: 'en-IN',
	hi: 'hi-IN',
	ta: 'ta-IN',
	te: 'te-IN',
	kn: 'kn-IN',
	ml: 'ml-IN',
	bn: 'bn-IN',
	gu: 'gu-IN',
	mr: 'mr-IN',
	pa: 'pa-IN',
	or: 'or-IN',
};

export interface SarvamTtsConfig {
	apiKey: string;
	url: string;
	model: string;
	speaker: string;
	pace: number;
	speechSampleRate: number;
	outputCodec: string;
	/** Used when the chat has no language yet, as on the greeting. */
	defaultLanguage: string;
	/** How long to wait for the first audio before asking once more. */
	responseTimeoutMs: number;
	/** Pause before that second ask: Sarvam refuses connections opened in quick succession. */
	retryDelayMs: number;
	/** Leave out to report usage without a cost. */
	pricePerMillionCharacters?: number;
}

const NO_AUDIO = 'Sarvam TTS sent no audio in time';

/**
 * Bulbul over Sarvam's streaming socket: first audio in ~0.2s on an open connection, against 1.5–1.9s for REST.
 * One connection per session (per call): a connection per sentence hit "Rate limit exceeded" within minutes,
 * because Sarvam counts how fast connections open, not how many are open.
 */
export function sarvamTts(config: SarvamTtsConfig): TtsProvider {
	if (!config.apiKey) throw new Error('Sarvam TTS needs an apiKey');
	return {
		open(handlers) {
			let ws: WebSocket | null = null;
			let wsLanguage: string | null = null;
			// A connection speaks one utterance at a time: its audio carries no request id.
			let queue: Promise<void> = Promise.resolve();

			const configure = (socket: WebSocket, language: string) => {
				socket.send(JSON.stringify({
					type: 'config',
					data: {
						model: config.model,
						language_code: language,
						speaker: config.speaker,
						pace: config.pace,
						speech_sample_rate: String(config.speechSampleRate),
						output_audio_codec: config.outputCodec,
					},
				}));
				wsLanguage = language;
				return socket;
			};

			/** The connection, opened or switched to this language as needed. */
			const connect = (language: string): Promise<WebSocket> => {
				if (ws?.readyState === WebSocket.OPEN) return Promise.resolve(wsLanguage === language ? ws : configure(ws, language));
				const socket = new WebSocket(`${config.url}?model=${encodeURIComponent(config.model)}&send_completion_event=true`, {
					headers: { 'Api-Subscription-Key': config.apiKey },
				});
				ws = socket;
				// Sarvam closes a connection idle for a minute; the next utterance opens another.
				socket.on('close', () => ws === socket && (ws = null));
				// Failures surface through close and the utterance's own timer; an unheard 'error' would crash the process.
				socket.on('error', () => undefined);
				return new Promise((resolve, reject) => {
					socket.once('open', () => resolve(configure(socket, language)));
					socket.once('error', reject);
				});
			};

			const say = async (text: string, language: string, onAudio: (chunk: Buffer) => void) => {
				let sentAudio = false;
				const attempt = () => new Promise<void>((resolve, reject) => {
					let socket: WebSocket | null = null;
					const finish = (err?: Error) => {
						clearTimeout(timer);
						socket?.off('message', onMessage);
						socket?.off('close', onClose);
						if (err) reject(err);
						else resolve();
					};
					// A connection that failed mid-utterance could still deliver its audio later, into the next one.
					const fail = (err: Error) => {
						(socket ?? ws)?.terminate();
						finish(err);
					};
					const timer = setTimeout(() => fail(new Error(NO_AUDIO)), config.responseTimeoutMs);
					const onMessage = (raw: WebSocket.RawData) => {
						const msg = JSON.parse(raw.toString());
						if (msg.type === 'audio') {
							clearTimeout(timer);
							sentAudio = true;
							onAudio(Buffer.from(msg.data.audio, 'base64'));
						} else if (msg.type === 'event' && msg.data?.event_type === 'final') {
							finish();
						} else if (msg.type === 'error') {
							fail(new Error(msg.data?.message));
						}
					};
					// Closed without its final event: keep what was spoken, or let it be asked again.
					const onClose = () => finish(sentAudio ? undefined : new Error(NO_AUDIO));
					connect(language).then((opened) => {
						socket = opened;
						socket.on('message', onMessage);
						socket.on('close', onClose);
						socket.send(JSON.stringify({ type: 'text', data: { text } }));
						socket.send(JSON.stringify({ type: 'flush' }));
					}, fail);
				});
				try {
					await attempt();
				} catch (err) {
					// Nothing has reached the caller when no audio came, so it is safe to ask once more.
					if (sentAudio) throw err;
					await new Promise((r) => setTimeout(r, config.retryDelayMs));
					await attempt();
				}
			};

			return {
				async speak(text, { language, onAudio }) {
					const code = (language && SARVAM_LANGUAGES[language]) || config.defaultLanguage;
					const spoken = queue.then(() => say(text, code, onAudio));
					queue = spoken.catch(() => undefined);
					await spoken;
					handlers?.onUsage?.({ provider: 'sarvam', kind: 'tts', units: text.length, unit: 'character', costUsd: config.pricePerMillionCharacters === undefined ? undefined : (text.length / 1e6) * config.pricePerMillionCharacters });
				},
				close() {
					ws?.close();
				},
			};
		},
	};
}
