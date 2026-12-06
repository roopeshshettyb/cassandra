import { createClient, LiveTranscriptionEvents } from '@deepgram/sdk';
import type { SttProvider } from '../../types/speech';

export interface DeepgramSttConfig {
	apiKey: string;
	model: string;
	encoding: string;
	sampleRate: number;
	utteranceEndMs: number;
	/** Empty sends no language, which Deepgram reads as English. */
	language?: string;
	/** Leave out to report usage without a cost. */
	pricePerMinute?: number;
}

export function deepgramStt(config: DeepgramSttConfig): SttProvider {
	if (!config.apiKey) throw new Error('Deepgram STT needs an apiKey');
	return {
		open(handlers, options) {
			const language = options?.language || config.language;
			const keyterms = options?.keyterms ?? [];
			const live = createClient(config.apiKey).listen.live({
				model: config.model,
				encoding: config.encoding,
				sample_rate: config.sampleRate,
				utterance_end_ms: options?.utteranceEndMs ?? config.utteranceEndMs,
				interim_results: true,
				// Left out rather than defaulted when unset, so a caller that asks for nothing gets Deepgram's own behaviour.
				...(language ? { language } : {}),
				...(keyterms.length > 0 ? { keyterm: keyterms } : {}),
			});
			let closed = false;
			let bytes = 0;
			// Audio written before the socket opens is held: the SDK queues it too, but never sends its queue.
			let pending: ArrayBuffer[] = [];

			live.setupConnection();
			live.on(LiveTranscriptionEvents.Open, () => {
				for (const audio of pending) live.send(audio);
				pending = [];
			});
			live.on(LiveTranscriptionEvents.Transcript, (data: any) => {
				const text = data?.channel?.alternatives?.[0]?.transcript?.trim();
				if (closed || !text) return;
				// is_final with speech_final is Deepgram's end of utterance; everything before it streams as interim.
				handlers.onTranscript(text, data?.is_final === true && data?.speech_final === true);
			});
			live.on(LiveTranscriptionEvents.UtteranceEnd, () => !closed && handlers.onEndOfSpeech());
			live.on(LiveTranscriptionEvents.Error, (err: any) => !closed && handlers.onError?.(new Error(err?.message ?? String(err))));

			return {
				write(audio) {
					if (closed) return;
					const data = audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength) as ArrayBuffer;
					bytes += audio.byteLength;
					if (!live.isConnected()) return void pending.push(data);
					try {
						live.send(data);
					} catch (e) {
						handlers.onError?.(e instanceof Error ? e : new Error(String(e)));
					}
				},
				end() {
					if (closed) return;
					live.finalize?.();
					live.requestClose?.();
				},
				close() {
					if (closed) return;
					closed = true;
					pending = [];
					live.requestClose?.();
					live.disconnect?.();
					const seconds = bytes / (config.sampleRate * 2);
					if (seconds > 0) {
						handlers.onUsage?.({ provider: 'deepgram', kind: 'stt', units: seconds, unit: 'second', costUsd: config.pricePerMinute === undefined ? undefined : (seconds / 60) * config.pricePerMinute });
					}
				},
			};
		},
	};
}

export * from './agent';
