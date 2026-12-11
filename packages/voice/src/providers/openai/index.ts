import WebSocket from 'ws';
import { OPENAI_STT_DEFAULTS, OPENAI_TTS_DEFAULTS } from '../../constants/providers';
import { asError, guard, pcmAligner, priced, readBody, readError, ttsSession, withDefaults } from '../../shared';
import type { SttProvider, TtsProvider } from '../../types/speech';
import { isoLanguage } from './realtime';

export interface OpenaiSttConfig {
	apiKey: string;
	/** The Realtime endpoint, wss://api.openai.com/v1/realtime. */
	url?: string;
	/** gpt-4o-mini-transcribe, gpt-4o-transcribe or whisper-1. */
	transcribeModel?: string;
	/** Silence that ends a turn, for OpenAI's server VAD. */
	vadSilenceMs?: number;
	/** Of the audio written: pcm16 at 24kHz is what the realtime API takes. */
	sampleRate?: number;
	/** How long OpenAI may take to accept the session before it ends with onError. */
	setupTimeoutMs?: number;
	/** Leave out to report usage without a cost. */
	pricePerMinute?: number;
}

/**
 * OpenAI Realtime transcription (the GA API: the Beta one is switched off).
 * A transcription-only session: OpenAI's server VAD ends each turn, and nothing is spoken back.
 */
export function openaiStt(config: OpenaiSttConfig): SttProvider {
	if (!config.apiKey) throw new Error('OpenAI STT needs an apiKey');
	const c = withDefaults(OPENAI_STT_DEFAULTS, config);
	return {
		open(handlers, options) {
			const h = guard(handlers);
			const socket = new WebSocket(`${c.url}?intent=transcription`, { headers: { Authorization: `Bearer ${c.apiKey}` } });
			let ready = false;
			let stopped = false;
			let closed = false;
			let bytes = 0;
			// Audio written before the session is configured is held, not dropped: that gap is where opening words go missing.
			let pending: string[] = [];
			const send = (event: unknown) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(event));
			// After a failure the session takes no more audio: nothing would hear it.
			const fail = (error: Error) => {
				if (stopped) return;
				stopped = true;
				pending = [];
				clearTimeout(setupTimer);
				h.onError?.(error);
				socket.close();
			};
			const setupTimer = setTimeout(() => fail(new Error(`OpenAI STT did not accept the session within ${c.setupTimeoutMs}ms`)), c.setupTimeoutMs);
			const language = isoLanguage(options?.language);
			const keyterms = (options?.keyterms ?? []).filter((term) => term.length > 0);

			socket.on('open', () =>
				send({
					type: 'session.update',
					session: {
						type: 'transcription',
						audio: {
							input: {
								format: { type: 'audio/pcm', rate: 24000 },
								transcription: {
									model: c.transcribeModel,
									...(language ? { language } : {}),
									// OpenAI takes no keyterms; a prompt naming them is its way to bias the spelling.
									...(keyterms.length > 0 ? { prompt: `Names that may come up: ${keyterms.join(', ')}.` } : {}),
								},
								turn_detection: { type: 'server_vad', silence_duration_ms: options?.utteranceEndMs ?? c.vadSilenceMs },
							},
						},
					},
				}),
			);
			socket.on('message', (data: WebSocket.RawData) => {
				if (stopped) return;
				let event: any;
				try {
					event = JSON.parse(data.toString());
				} catch {
					return;
				}
				if (event.type === 'session.updated') {
					if (ready) return;
					ready = true;
					clearTimeout(setupTimer);
					pending.forEach((audio) => send({ type: 'input_audio_buffer.append', audio }));
					pending = [];
				} else if (event.type === 'conversation.item.input_audio_transcription.delta' && event.delta) {
					h.onTranscript(event.delta, false);
				} else if (event.type === 'conversation.item.input_audio_transcription.completed') {
					if (event.transcript) h.onTranscript(String(event.transcript), true);
					h.onEndOfSpeech();
				} else if (event.type === 'input_audio_buffer.speech_started') {
					h.onSpeechStart?.();
				} else if (event.type === 'error') {
					const error = new Error(event.error?.message ?? 'OpenAI transcription error');
					// Refused settings mean nothing is transcribed: end it rather than hold audio forever.
					if (!ready) fail(error);
					else h.onWarning?.(error);
				}
			});
			socket.on('error', (err) => fail(asError(err)));
			socket.on('close', () => !closed && fail(new Error('OpenAI STT connection closed')));

			return {
				write(audio) {
					if (stopped) return;
					bytes += audio.byteLength;
					const base64 = audio.toString('base64');
					if (ready) send({ type: 'input_audio_buffer.append', audio: base64 });
					else pending.push(base64);
				},
				end() {
					if (!stopped) send({ type: 'input_audio_buffer.commit' });
				},
				close() {
					if (closed) return;
					closed = true;
					stopped = true;
					pending = [];
					clearTimeout(setupTimer);
					socket.close();
					const seconds = bytes / (c.sampleRate * 2);
					if (seconds > 0) h.onUsage?.({ provider: 'openai', kind: 'stt', units: seconds, unit: 'second', costUsd: priced(seconds / 60, c.pricePerMinute) });
				},
			};
		},
	};
}

export interface OpenaiTtsConfig {
	apiKey: string;
	/** Given, never read from the environment: https://api.openai.com/v1. */
	baseUrl?: string;
	model?: string;
	voice?: string;
	responseFormat?: 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';
	/** 0 unless there is evidence of encoder warm-up: OpenAI's PCM has no leading silence, and trimming cut the first word. */
	trimInitialBytes?: number;
	/** Leave out to report usage without a cost. */
	pricePerMillionCharacters?: number;
}

/** OpenAI speech, streamed: audio goes out as it arrives instead of once the whole reply is made. */
export function openaiTts(config: OpenaiTtsConfig): TtsProvider {
	if (!config.apiKey) throw new Error('OpenAI TTS needs an apiKey');
	const c = withDefaults(OPENAI_TTS_DEFAULTS, config);
	return {
		open(handlers) {
			return ttsSession('openai', c.pricePerMillionCharacters, handlers, async (text, _language, onAudio, signal) => {
				const res = await fetch(`${c.baseUrl}/audio/speech`, {
					method: 'POST',
					headers: { Authorization: `Bearer ${c.apiKey}`, 'Content-Type': 'application/json' },
					body: JSON.stringify({ model: c.model, voice: c.voice, input: text, response_format: c.responseFormat, stream_format: 'audio' }),
					signal,
				});
				if (!res.ok) throw new Error(await readError(res));
				if (!res.body) throw new Error('OpenAI returned no audio stream');
				// OpenAI's chunks are not cut at sample boundaries: the aligner carries the odd byte over.
				await readBody(res.body, pcmAligner(onAudio, c.trimInitialBytes), signal);
			});
		},
	};
}

export * from './realtime';
