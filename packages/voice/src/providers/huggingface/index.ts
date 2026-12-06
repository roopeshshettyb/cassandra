import type { TtsProvider } from '../../types/speech';

export interface HuggingfaceTtsConfig {
	apiKey: string;
	model: string;
	inferenceBaseUrl: string;
	/** A dedicated Inference Endpoint; custom models such as maya1 are not on the shared one. */
	baseUrl?: string;
	/** Leave out to report usage without a cost. */
	pricePerMillionCharacters?: number;
}

export function huggingfaceTts(config: HuggingfaceTtsConfig): TtsProvider {
	if (!config.apiKey) throw new Error('Hugging Face TTS needs an apiKey');
	const url = config.baseUrl ?? `${config.inferenceBaseUrl}/${config.model}`;
	return {
		open(handlers) {
			return {
				async speak(text, { onAudio }) {
					const res = await fetch(url, {
						method: 'POST',
						headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
						body: JSON.stringify({ text_inputs: text }),
					});
					const contentType = res.headers.get('content-type') ?? '';
					if (!res.ok) {
						const body = await res.text();
						let message = body || res.statusText;
						if (contentType.includes('application/json')) {
							try {
								message = JSON.parse(body).error ?? message;
							} catch {
								// keep the body
							}
						}
						if (res.status === 404) message = `${message}. For custom models (e.g. maya1) set baseUrl to your Inference Endpoint URL.`;
						throw new Error(message);
					}
					const audio = Buffer.from(await res.arrayBuffer());
					// A WAV answer carries a 44-byte header the player would play as a click.
					onAudio(contentType.includes('wav') && audio.length > 44 ? audio.subarray(44) : audio);
					// shortcut: Hugging Face bills endpoint compute time, not characters; price per character is an estimate. Switch to timed usage if this provider goes to production.
					handlers?.onUsage?.({ provider: 'huggingface', kind: 'tts', units: text.length, unit: 'character', costUsd: config.pricePerMillionCharacters === undefined ? undefined : (text.length / 1e6) * config.pricePerMillionCharacters });
				},
				close() {},
			};
		},
	};
}
