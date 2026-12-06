import type { TtsProvider } from '../../types/speech';

/** Chat language codes ElevenLabs accepts as language_code. */
const ELEVENLABS_LANGUAGES = new Set(['en', 'hi', 'ta', 'te', 'kn', 'ml', 'bn', 'gu', 'mr', 'es', 'fr', 'de', 'it', 'nl', 'pl', 'ru']);

export interface ElevenlabsTtsConfig {
	apiKey: string;
	baseUrl: string;
	/** eleven_v3_conversational is expressive (~280ms); eleven_flash_v2_5 is faster (~75ms) but flatter. */
	model: string;
	voiceId: string;
	/** pcm_24000 matches the rest of the pipeline. */
	outputFormat: string;
	/** Only the wait for an answer is timed, not the audio that follows. */
	responseTimeoutMs: number;
	/** Only these take language_code; eleven_v3 rejects a request that sends it. */
	languageEnforcingModels: string[];
	/** A v3 tag such as [warm]. Other models read tags aloud, so leave it empty for them. */
	audioTag: string;
	voiceSettings: { stability: number; similarityBoost: number; style: number; useSpeakerBoost: boolean; speed: number };
	/** Leave out to report usage without a cost. */
	pricePerMillionCharacters?: number;
}

/** Best-effort message out of ElevenLabs' error envelope, which nests under `detail`. */
async function readError(res: Response): Promise<string> {
	const body = await res.text();
	if (!(res.headers.get('content-type') ?? '').includes('application/json')) return body || res.statusText;
	try {
		const parsed = JSON.parse(body);
		return typeof parsed.detail === 'string' ? parsed.detail : parsed.detail?.message ?? parsed.message ?? body;
	} catch {
		return body || res.statusText;
	}
}

export function elevenlabsTts(config: ElevenlabsTtsConfig): TtsProvider {
	if (!config.apiKey) throw new Error('ElevenLabs TTS needs an apiKey');
	const url = `${config.baseUrl}/v1/text-to-speech/${config.voiceId}/stream?output_format=${config.outputFormat}`;
	const enforcesLanguage = config.languageEnforcingModels.includes(config.model);
	const audioTag = config.audioTag.trim();
	const settings = config.voiceSettings;

	const request = async (init: RequestInit) => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), config.responseTimeoutMs);
		try {
			return await fetch(url, { ...init, signal: controller.signal });
		} finally {
			clearTimeout(timer);
		}
	};

	return {
		open(handlers) {
			return {
				async speak(text, { language, onAudio }) {
					const init: RequestInit = {
						method: 'POST',
						headers: { 'xi-api-key': config.apiKey, 'Content-Type': 'application/json' },
						body: JSON.stringify({
							text: audioTag ? `${audioTag} ${text}` : text,
							model_id: config.model,
							voice_settings: {
								stability: settings.stability,
								similarity_boost: settings.similarityBoost,
								style: settings.style,
								use_speaker_boost: settings.useSpeakerBoost,
								speed: settings.speed,
							},
							...(language && enforcesLanguage && ELEVENLABS_LANGUAGES.has(language) && { language_code: language }),
						}),
					};
					// Nothing has reached the caller when a request fails to answer, so it is safe to ask once more.
					const res = await request(init).catch(() => request(init));
					if (!res.ok) throw new Error(await readError(res));
					if (!res.body) throw new Error('ElevenLabs returned no audio stream');

					// Sent as it arrives, cut at 16-bit sample boundaries: a player that drops a trailing odd byte
					// shifts every later sample by one and turns the rest into static. The odd byte carries over.
					const reader = res.body.getReader();
					let carry = Buffer.alloc(0);
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						if (!value || value.length === 0) continue;
						const combined = Buffer.concat([carry, Buffer.from(value)]);
						const aligned = combined.length - (combined.length % 2);
						carry = combined.subarray(aligned);
						if (aligned > 0) onAudio(combined.subarray(0, aligned));
					}
					handlers?.onUsage?.({ provider: 'elevenlabs', kind: 'tts', units: text.length, unit: 'character', costUsd: config.pricePerMillionCharacters === undefined ? undefined : (text.length / 1e6) * config.pricePerMillionCharacters });
				},
				close() {},
			};
		},
	};
}
