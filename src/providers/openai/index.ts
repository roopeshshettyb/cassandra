import OpenAI from 'openai';
import WebSocket from 'ws';
import type { SttProvider, TtsProvider } from '../../types/speech';

const asError = (err: any) => (err instanceof Error ? err : new Error(err?.message ?? String(err)));

export interface OpenaiSttConfig {
	apiKey: string;
	/** The Realtime endpoint, wss://api.openai.com/v1/realtime. */
	url: string;
	/** gpt-4o-mini-transcribe, gpt-4o-transcribe or whisper-1. */
	transcribeModel: string;
	/** Silence that ends a turn, for OpenAI's server VAD. */
	vadSilenceMs: number;
	/** Of the audio written: pcm16 at 24kHz is what the realtime API takes. */
	sampleRate: number;
	/** Leave out to report usage without a cost. */
	pricePerMinute?: number;
}

/**
 * OpenAI Realtime transcription (the GA API: the Beta one is switched off).
 * A transcription-only session: OpenAI's server VAD ends each turn, and nothing is spoken back.
 */
export function openaiStt(config: OpenaiSttConfig): SttProvider {
	if (!config.apiKey) throw new Error('OpenAI STT needs an apiKey');
	return {
		open(handlers, options) {
			const socket = new WebSocket(`${config.url}?intent=transcription`, { headers: { Authorization: `Bearer ${config.apiKey}` } });
			let ready = false;
			let closed = false;
			let bytes = 0;
			// Audio written before the session is configured is held, not dropped: that gap is where opening words go missing.
			let pending: string[] = [];
			const send = (event: unknown) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(event));

			socket.on('open', () =>
				send({
					type: 'session.update',
					session: {
						type: 'transcription',
						audio: {
							input: {
								format: { type: 'audio/pcm', rate: 24000 },
								transcription: { model: config.transcribeModel, ...(options?.language ? { language: options.language } : {}) },
								turn_detection: { type: 'server_vad', silence_duration_ms: options?.utteranceEndMs ?? config.vadSilenceMs },
							},
						},
					},
				}),
			);
			socket.on('message', (data: WebSocket.RawData) => {
				if (closed) return;
				let event: any;
				try {
					event = JSON.parse(data.toString());
				} catch {
					return;
				}
				if (event.type === 'session.updated') {
					ready = true;
					pending.forEach((audio) => send({ type: 'input_audio_buffer.append', audio }));
					pending = [];
				} else if (event.type === 'conversation.item.input_audio_transcription.delta' && event.delta) {
					handlers.onTranscript(event.delta, false);
				} else if (event.type === 'conversation.item.input_audio_transcription.completed') {
					if (event.transcript) handlers.onTranscript(String(event.transcript), true);
					handlers.onEndOfSpeech();
				} else if (event.type === 'input_audio_buffer.speech_started') {
					handlers.onSpeechStart?.();
				} else if (event.type === 'error') {
					handlers.onError?.(new Error(event.error?.message ?? 'OpenAI transcription error'));
				}
			});
			socket.on('error', (err) => !closed && handlers.onError?.(asError(err)));

			return {
				write(audio) {
					if (closed) return;
					bytes += audio.byteLength;
					const base64 = audio.toString('base64');
					if (ready) send({ type: 'input_audio_buffer.append', audio: base64 });
					else pending.push(base64);
				},
				end() {
					if (!closed) send({ type: 'input_audio_buffer.commit' });
				},
				close() {
					if (closed) return;
					closed = true;
					pending = [];
					socket.close();
					const seconds = bytes / (config.sampleRate * 2);
					if (seconds > 0) {
						handlers.onUsage?.({ provider: 'openai', kind: 'stt', units: seconds, unit: 'second', costUsd: config.pricePerMinute === undefined ? undefined : (seconds / 60) * config.pricePerMinute });
					}
				},
			};
		},
	};
}

export interface OpenaiTtsConfig {
	apiKey: string;
	model: string;
	voice: string;
	responseFormat: 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';
	/** 0 unless there is evidence of encoder warm-up: OpenAI's PCM has no leading silence, and trimming cut the first word. */
	trimInitialBytes: number;
	/** Leave out to report usage without a cost. */
	pricePerMillionCharacters?: number;
}

export function openaiTts(config: OpenaiTtsConfig): TtsProvider {
	if (!config.apiKey) throw new Error('OpenAI TTS needs an apiKey');
	const client = new OpenAI({ apiKey: config.apiKey });
	return {
		open(handlers) {
			return {
				async speak(text, { onAudio }) {
					const response = await client.audio.speech.create({
						model: config.model,
						voice: config.voice,
						input: text,
						response_format: config.responseFormat,
						stream_format: 'audio',
					});
					// Sent whole, as before: OpenAI's chunks are not cut at sample boundaries, and an odd byte turns the rest to static.
					const audio = Buffer.from(await response.arrayBuffer()).subarray(config.trimInitialBytes);
					if (audio.length > 0) onAudio(audio);
					handlers?.onUsage?.({ provider: 'openai', kind: 'tts', units: text.length, unit: 'character', costUsd: config.pricePerMillionCharacters === undefined ? undefined : (text.length / 1e6) * config.pricePerMillionCharacters });
				},
				close() {},
			};
		},
	};
}

export * from './realtime';
