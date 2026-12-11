import WebSocket from 'ws';
import { SARVAM_STT_DEFAULTS, SARVAM_TTS_DEFAULTS } from '../../constants/providers';
import { asError, guard, priced, ttsSession, whenAborted, withDefaults } from '../../shared';
import type { SttProvider, TtsProvider } from '../../types/speech';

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
	url?: string;
	/** saaras:v4: only v4 accepts keyterms, which make a property's own name transcribe right. */
	model?: string;
	/** 'auto' hears Hindi and English without being told which is coming. */
	language?: string;
	/** 'codemix': left unset, Sarvam was measured handing back an English translation. */
	mode?: string;
	encoding?: string;
	/** Of the audio written. Sarvam takes 8k or 16k only, so it is converted on the way in. */
	sampleRate?: number;
	sarvamSampleRate?: number;
	/** Under the Nyquist of sarvamSampleRate, so nothing folds back into the speech. */
	resampleCutoffHz?: number;
	/** Pause that ends a turn. Sarvam's own 1000ms split "a room for… the twenty sixth" into two turns. */
	silenceDurationMs?: number;
	/** First wait before reopening a refused or dropped connection, doubled on each failure up to reconnectMaxMs. */
	reconnectMs?: number;
	reconnectMaxMs?: number;
	/** Reconnects in a row without one opening before the session gives up with onError. */
	maxReconnects?: number;
	/** Leave out to report usage without a cost. */
	pricePerMinute?: number;
}

/**
 * Sarvam realtime STT. Hears "shrijit at the rate gmail dot com" as the address, not the words,
 * and does its own endpointing: the turn ends when Sarvam says speech ended.
 * Its final transcript can come after that (measured: 120ms after vad.speech_end), so wait for it.
 */
export function sarvamStt(config: SarvamSttConfig): SttProvider {
	if (!config.apiKey) throw new Error('Sarvam STT needs an apiKey');
	const c = withDefaults(SARVAM_STT_DEFAULTS, config);
	return {
		open(handlers, options) {
			const h = guard(handlers);
			const keyterms = (options?.keyterms ?? []).filter((term) => term.length > 0);
			const query = new URLSearchParams({
				model: c.model,
				// A caller's code is honoured only in Sarvam's spelling: a plain 'en' would be rejected and lose detection.
				language_code: isSarvamLanguage(options?.language) ? String(options?.language) : c.language,
				mode: c.mode,
				encoding: c.encoding,
				sample_rate: String(c.sarvamSampleRate),
				silence_duration_ms: String(options?.utteranceEndMs ?? c.silenceDurationMs),
			});
			// A JSON array, not a comma-joined string: the endpoint is strict.
			if (keyterms.length > 0) query.set('keyterms', JSON.stringify(keyterms));

			const resample = createPcmResampler(c.sampleRate, c.sarvamSampleRate, c.resampleCutoffHz);
			let stopped = false;
			let closed = false;
			let bytes = 0;
			// Anything spoken before the socket is up is held: that gap is where opening words go missing.
			let pending: string[] = [];
			let socket: WebSocket;
			let retryMs = c.reconnectMs;
			let failures = 0;
			let retryTimer: ReturnType<typeof setTimeout> | undefined;

			const send = (payload: string) => {
				if (socket.readyState === WebSocket.OPEN) socket.send(payload);
				else pending.push(payload);
			};
			const stop = () => {
				stopped = true;
				pending = [];
				clearTimeout(retryTimer);
				try {
					socket.close();
				} catch {
					// already gone
				}
			};

			const connect = () => {
				socket = new WebSocket(`${c.url}?${query.toString()}`, { headers: { 'API-SUBSCRIPTION-KEY': c.apiKey } });
				let openedAt: number | undefined;
				let heardBack = false;
				socket.on('open', () => {
					openedAt = Date.now();
					for (const payload of pending) socket.send(payload);
					pending = [];
				});
				// Measured: Sarvam refuses a connection opened soon after five others, and a session that kept
				// the refused socket heard nothing for the rest of the call. So it opens again, holding the audio,
				// but not forever: a key that is refused every time ends the session instead of buffering silently.
				socket.on('close', () => {
					if (stopped) return;
					// Only a connection that worked resets the count: one accepted and dropped at once is another refusal.
					if (heardBack || (openedAt !== undefined && Date.now() - openedAt > c.reconnectMaxMs)) {
						failures = 0;
						retryMs = c.reconnectMs;
					}
					failures += 1;
					if (failures > c.maxReconnects) {
						stop();
						h.onError?.(new Error(`Sarvam STT could not reconnect after ${c.maxReconnects} attempts`));
						return;
					}
					retryTimer = setTimeout(() => !stopped && connect(), retryMs);
					retryMs = Math.min(retryMs * 2, c.reconnectMaxMs);
				});
				socket.on('message', (raw: Buffer) => {
					if (stopped) return;
					let message: any;
					try {
						message = JSON.parse(raw.toString());
					} catch {
						return;
					}
					if (message?.event === 'error') {
						const error = new Error(`${message?.message ?? 'Sarvam STT error'} (${message?.code})`);
						// A refused key is refused on every reconnect too: end the session once instead of looping.
						if (/subscription_key|unauthori[sz]ed|forbidden/i.test(String(message?.code))) {
							stop();
							h.onError?.(error);
						} else h.onWarning?.(error);
						return;
					}
					heardBack = true;
					const text = typeof message?.text === 'string' ? message.text.trim() : '';
					if (message?.event === 'transcript.partial' && text) h.onTranscript(text, false);
					else if (message?.event === 'transcript.final' && text) h.onTranscript(text, true);
					else if (message?.event === 'vad.speech_start') h.onSpeechStart?.();
					else if (message?.event === 'vad.speech_end') h.onEndOfSpeech();
				});
				// The close that follows retries, or gives up with onError once out of reconnects.
				socket.on('error', (err) => !stopped && h.onWarning?.(asError(err)));
			};
			connect();

			return {
				write(audio) {
					if (stopped) return;
					bytes += audio.byteLength;
					const converted = resample(audio);
					if (converted.length > 0) send(JSON.stringify({ event: 'audio_input', audio: converted.toString('base64') }));
				},
				end() {
					if (!stopped) send(JSON.stringify({ event: 'audio_end' }));
				},
				close() {
					if (closed) return;
					closed = true;
					stop();
					const seconds = bytes / (c.sampleRate * 2);
					if (seconds > 0) h.onUsage?.({ provider: 'sarvam', kind: 'stt', units: seconds, unit: 'second', costUsd: priced(seconds / 60, c.pricePerMinute) });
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
	url?: string;
	model?: string;
	speaker?: string;
	pace?: number;
	speechSampleRate?: number;
	outputCodec?: string;
	/** Used when the chat has no language yet, as on the greeting. */
	defaultLanguage?: string;
	/** How long to wait for the first audio before asking once more. */
	responseTimeoutMs?: number;
	/** Pause before that second ask: Sarvam refuses connections opened in quick succession. */
	retryDelayMs?: number;
	/** Leave out to report usage without a cost. */
	pricePerMillionCharacters?: number;
}

const NO_AUDIO = 'Sarvam TTS sent no audio in time';

/**
 * Bulbul over Sarvam's streaming socket: first audio in ~0.2s on an open connection, against 1.5–1.9s for REST.
 * One connection per session (per call): a connection per sentence hit "Rate limit exceeded" within minutes,
 * because Sarvam counts how fast connections open, not how many are open. So close() opens nothing more.
 */
export function sarvamTts(config: SarvamTtsConfig): TtsProvider {
	if (!config.apiKey) throw new Error('Sarvam TTS needs an apiKey');
	const c = withDefaults(SARVAM_TTS_DEFAULTS, config);
	return {
		open(handlers) {
			let closed = false;
			let ws: WebSocket | null = null;
			let wsLanguage: string | null = null;
			// A connection speaks one utterance at a time: its audio carries no request id.
			let queue: Promise<unknown> = Promise.resolve();

			const configure = (socket: WebSocket, language: string) => {
				socket.send(JSON.stringify({
					type: 'config',
					data: {
						model: c.model,
						language_code: language,
						speaker: c.speaker,
						pace: c.pace,
						speech_sample_rate: String(c.speechSampleRate),
						output_audio_codec: c.outputCodec,
					},
				}));
				wsLanguage = language;
				return socket;
			};

			/** The connection, opened or switched to this language as needed. */
			const connect = (language: string): Promise<WebSocket> => {
				if (closed) return Promise.reject(new Error('Sarvam TTS session is closed'));
				if (ws?.readyState === WebSocket.OPEN) return Promise.resolve(wsLanguage === language ? ws : configure(ws, language));
				const socket = new WebSocket(`${c.url}?model=${encodeURIComponent(c.model)}&send_completion_event=true`, {
					headers: { 'Api-Subscription-Key': c.apiKey },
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

			/**
			 * One utterance on the connection. Once aborted, its audio is dropped but the utterance runs to
			 * Sarvam's final event, so none of it leaks into the next one and the connection is kept.
			 */
			const say = async (text: string, language: string, onAudio: (chunk: Buffer) => void, signal: AbortSignal) => {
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
					const timer = setTimeout(() => fail(new Error(NO_AUDIO)), c.responseTimeoutMs);
					const onMessage = (raw: WebSocket.RawData) => {
						let msg: any;
						try {
							msg = JSON.parse(raw.toString());
						} catch {
							return;
						}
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
					const onClose = () => finish(sentAudio || closed ? undefined : new Error(NO_AUDIO));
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
					// Nothing has reached the caller when no audio came, so it is safe to ask once more; not after close or abort.
					if (sentAudio || closed || signal.aborted) throw err;
					await new Promise((r) => setTimeout(r, c.retryDelayMs));
					if (closed || signal.aborted) return;
					await attempt();
				}
			};

			return ttsSession(
				'sarvam',
				c.pricePerMillionCharacters,
				handlers,
				async (text, language, onAudio, signal) => {
					const code = (language && SARVAM_LANGUAGES[language]) || c.defaultLanguage;
					let started = false;
					const spoken = queue.then(() => {
						if (signal.aborted || closed) return;
						started = true;
						return say(text, code, onAudio, signal);
					});
					queue = spoken.catch(() => undefined);
					// An abort answers at once; the utterance itself finishes behind it, silently.
					await Promise.race([spoken, whenAborted(signal)]);
					return started;
				},
				() => {
					closed = true;
					ws?.close();
				},
			);
		},
	};
}
