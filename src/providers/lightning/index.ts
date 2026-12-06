import type { TtsProvider } from '../../types/speech';

/** Chat language codes Lightning v2 speaks; anything else falls back to English. */
const LIGHTNING_LANGUAGES = new Set(['en', 'hi', 'ta', 'te', 'kn', 'ml', 'bn', 'gu', 'mr', 'es', 'fr', 'de', 'it', 'nl', 'pl', 'ru']);

export interface LightningTtsConfig {
	apiKey: string;
	baseUrl: string;
	model: string;
	voiceId: string;
	sampleRate: number;
	speed: number;
	outputFormat: string;
	/** Leave out to report usage without a cost. */
	pricePerMillionCharacters?: number;
}

export function lightningTts(config: LightningTtsConfig): TtsProvider {
	if (!config.apiKey) throw new Error('Lightning TTS needs an apiKey');
	const url = `${config.baseUrl}/api/v1/${config.model}/get_speech`;
	return {
		open(handlers) {
			return {
				async speak(text, { language, onAudio }) {
					const res = await fetch(url, {
						method: 'POST',
						headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
						body: JSON.stringify({
							text,
							voice_id: config.voiceId,
							language: language && LIGHTNING_LANGUAGES.has(language) ? language : 'en',
							sample_rate: config.sampleRate,
							speed: config.speed,
							output_format: config.outputFormat,
						}),
					});
					const contentType = res.headers.get('content-type') ?? '';
					if (!res.ok) {
						const body = await res.text();
						let message = body || res.statusText;
						if (contentType.includes('application/json')) {
							try {
								const parsed = JSON.parse(body);
								message = parsed.message ?? parsed.error ?? message;
							} catch {
								// keep the body
							}
						}
						throw new Error(message);
					}
					const audio = Buffer.from(await res.arrayBuffer());
					// A WAV answer carries a 44-byte header the player would play as a click.
					onAudio(contentType.includes('wav') && audio.length > 44 ? audio.subarray(44) : audio);
					handlers?.onUsage?.({ provider: 'lightning', kind: 'tts', units: text.length, unit: 'character', costUsd: config.pricePerMillionCharacters === undefined ? undefined : (text.length / 1e6) * config.pricePerMillionCharacters });
				},
				close() {},
			};
		},
	};
}
