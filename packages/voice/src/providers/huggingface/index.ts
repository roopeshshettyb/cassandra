import { HUGGINGFACE_TTS_DEFAULTS } from '../../constants/providers';
import { readError, ttsSession, withDefaults } from '../../shared';
import type { TtsProvider } from '../../types/speech';

export interface HuggingfaceTtsConfig {
	apiKey: string;
	model?: string;
	inferenceBaseUrl?: string;
	/** A dedicated Inference Endpoint; custom models such as maya1 are not on the shared one. */
	baseUrl?: string;
	/** Leave out to report usage without a cost. */
	pricePerMillionCharacters?: number;
}

export function huggingfaceTts(config: HuggingfaceTtsConfig): TtsProvider {
	if (!config.apiKey) throw new Error('Hugging Face TTS needs an apiKey');
	const c = withDefaults(HUGGINGFACE_TTS_DEFAULTS, config);
	const url = c.baseUrl ?? `${c.inferenceBaseUrl}/${c.model}`;
	return {
		open(handlers) {
			// shortcut: Hugging Face bills endpoint compute time, not characters; price per character is an estimate. Switch to timed usage if this provider goes to production.
			return ttsSession('huggingface', c.pricePerMillionCharacters, handlers, async (text, _language, onAudio, signal) => {
				const res = await fetch(url, {
					method: 'POST',
					headers: { Authorization: `Bearer ${c.apiKey}`, 'Content-Type': 'application/json' },
					body: JSON.stringify({ text_inputs: text }),
					signal,
				});
				if (!res.ok) {
					let message = await readError(res);
					if (res.status === 404) message = `${message}. For custom models (e.g. maya1) set baseUrl to your Inference Endpoint URL.`;
					throw new Error(message);
				}
				const audio = Buffer.from(await res.arrayBuffer());
				// A WAV answer carries a 44-byte header the player would play as a click.
				onAudio((res.headers.get('content-type') ?? '').includes('wav') && audio.length > 44 ? audio.subarray(44) : audio);
			});
		},
	};
}
