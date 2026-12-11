import { createClient, LiveTranscriptionEvents } from '@deepgram/sdk';
import { DEEPGRAM_STT_DEFAULTS } from '../../constants/providers';
import { asError, guard, priced, withDefaults } from '../../shared';
import type { SttProvider } from '../../types/speech';

export interface DeepgramSttConfig {
	apiKey: string;
	model?: string;
	encoding?: string;
	sampleRate?: number;
	utteranceEndMs?: number;
	/** Empty sends no language, which Deepgram reads as English. */
	language?: string;
	/** How long the connection may take to open before the session ends with onError. */
	setupTimeoutMs?: number;
	/** Leave out to report usage without a cost. */
	pricePerMinute?: number;
}

export function deepgramStt(config: DeepgramSttConfig): SttProvider {
	if (!config.apiKey) throw new Error('Deepgram STT needs an apiKey');
	const c = withDefaults(DEEPGRAM_STT_DEFAULTS, config);
	return {
		open(handlers, options) {
			const h = guard(handlers);
			const language = options?.language || c.language;
			const keyterms = options?.keyterms ?? [];
			const live = createClient(c.apiKey).listen.live({
				model: c.model,
				encoding: c.encoding,
				sample_rate: c.sampleRate,
				utterance_end_ms: options?.utteranceEndMs ?? c.utteranceEndMs,
				interim_results: true,
				// Left out rather than defaulted when unset, so a caller that asks for nothing gets Deepgram's own behaviour.
				...(language ? { language } : {}),
				...(keyterms.length > 0 ? { keyterm: keyterms } : {}),
			});
			let opened = false;
			let ending = false;
			let stopped = false;
			let closed = false;
			let bytes = 0;
			// Audio written before the socket opens is held: the SDK queues it too, but never sends its queue.
			let pending: ArrayBuffer[] = [];
			const stop = () => {
				stopped = true;
				pending = [];
				clearTimeout(setupTimer);
				live.requestClose?.();
				live.disconnect?.();
			};
			// After a failure the session takes no more audio: nothing would hear it.
			const fail = (error: Error) => {
				if (stopped) return;
				stop();
				h.onError?.(error);
			};
			const setupTimer = setTimeout(() => fail(new Error(`Deepgram STT did not open within ${c.setupTimeoutMs}ms`)), c.setupTimeoutMs);

			live.setupConnection();
			live.on(LiveTranscriptionEvents.Open, () => {
				opened = true;
				clearTimeout(setupTimer);
				for (const audio of pending) live.send(audio);
				pending = [];
			});
			live.on(LiveTranscriptionEvents.Transcript, (data: any) => {
				const text = data?.channel?.alternatives?.[0]?.transcript?.trim();
				if (stopped || !text) return;
				// is_final with speech_final is Deepgram's end of utterance; everything before it streams as interim.
				h.onTranscript(text, data?.is_final === true && data?.speech_final === true);
			});
			live.on(LiveTranscriptionEvents.UtteranceEnd, () => !stopped && h.onEndOfSpeech());
			live.on(LiveTranscriptionEvents.Error, (err: any) => fail(asError(err)));
			// Deepgram closed the connection under the call (a dead key closes it before it opens).
			live.on(LiveTranscriptionEvents.Close, () => {
				if (ending) return void stop();
				fail(new Error(opened ? 'Deepgram STT connection closed' : 'Deepgram STT closed before it opened'));
			});

			return {
				write(audio) {
					if (stopped) return;
					const data = audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength) as ArrayBuffer;
					bytes += audio.byteLength;
					if (!live.isConnected()) return void pending.push(data);
					try {
						live.send(data);
					} catch (e) {
						h.onWarning?.(asError(e));
					}
				},
				end() {
					if (stopped) return;
					// The close that follows is the one asked for here, not a failure.
					ending = true;
					live.finalize?.();
					live.requestClose?.();
				},
				close() {
					if (closed) return;
					closed = true;
					stop();
					const seconds = bytes / (c.sampleRate * 2);
					if (seconds > 0) h.onUsage?.({ provider: 'deepgram', kind: 'stt', units: seconds, unit: 'second', costUsd: priced(seconds / 60, c.pricePerMinute) });
				},
			};
		},
	};
}

export * from './agent';
