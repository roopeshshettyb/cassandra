import { LIGHTNING_TTS_DEFAULTS } from '../../constants/providers';
import { readError, ttsSession, withDefaults } from '../../shared';
import type { TtsProvider } from '../../types/speech';

/** Chat language codes Lightning v2 speaks; anything else falls back to English. */
const LIGHTNING_LANGUAGES = new Set(['en', 'hi', 'ta', 'te', 'kn', 'ml', 'bn', 'gu', 'mr', 'es', 'fr', 'de', 'it', 'nl', 'pl', 'ru']);

export interface LightningTtsConfig {
	apiKey: string;
	baseUrl?: string;
	model?: string;
	voiceId?: string;
	sampleRate?: number;
	speed?: number;
	outputFormat?: string;
	/** Leave out to report usage without a cost. */
	pricePerMillionCharacters?: number;
}

export function lightningTts(config: LightningTtsConfig): TtsProvider {
	if (!config.apiKey) throw new Error('Lightning TTS needs an apiKey');
	const c = withDefaults(LIGHTNING_TTS_DEFAULTS, config);
	const url = `${c.baseUrl}/api/v1/${c.model}/get_speech`;
	return {
		open(handlers) {
			return ttsSession('lightning', c.pricePerMillionCharacters, handlers, async (text, language, onAudio, signal) => {
				const res = await fetch(url, {
					method: 'POST',
					headers: { Authorization: `Bearer ${c.apiKey}`, 'Content-Type': 'application/json' },
					body: JSON.stringify({
						text,
						voice_id: c.voiceId,
						language: language && LIGHTNING_LANGUAGES.has(language) ? language : 'en',
						sample_rate: c.sampleRate,
						speed: c.speed,
						output_format: c.outputFormat,
					}),
					signal,
				});
				if (!res.ok) throw new Error(await readError(res));
				const audio = Buffer.from(await res.arrayBuffer());
				// A WAV answer carries a 44-byte header the player would play as a click.
				onAudio((res.headers.get('content-type') ?? '').includes('wav') && audio.length > 44 ? audio.subarray(44) : audio);
			});
		},
	};
}
