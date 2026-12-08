import { ELEVENLABS_TTS_DEFAULTS } from '../../constants/providers';
import { pcmAligner, readBody, readError, ttsSession, withDefaults } from '../../shared';
import type { TtsProvider } from '../../types/speech';

/** Chat language codes ElevenLabs accepts as language_code. */
const ELEVENLABS_LANGUAGES = new Set(['en', 'hi', 'ta', 'te', 'kn', 'ml', 'bn', 'gu', 'mr', 'es', 'fr', 'de', 'it', 'nl', 'pl', 'ru']);

export interface ElevenlabsTtsConfig {
	apiKey: string;
	baseUrl?: string;
	/** eleven_v3_conversational is expressive (~280ms); eleven_flash_v2_5 is faster (~75ms) but flatter. */
	model?: string;
	voiceId?: string;
	/** pcm_24000 matches the rest of the pipeline. */
	outputFormat?: string;
	/** Only the wait for an answer is timed, not the audio that follows. */
	responseTimeoutMs?: number;
	/** Only these take language_code; eleven_v3 rejects a request that sends it. */
	languageEnforcingModels?: string[];
	/** A v3 tag such as [warm]. Other models read tags aloud, so leave it empty for them. */
	audioTag?: string;
	voiceSettings?: { stability: number; similarityBoost: number; style: number; useSpeakerBoost: boolean; speed: number };
	/** Leave out to report usage without a cost. */
	pricePerMillionCharacters?: number;
}

export function elevenlabsTts(config: ElevenlabsTtsConfig): TtsProvider {
	if (!config.apiKey) throw new Error('ElevenLabs TTS needs an apiKey');
	const c = withDefaults(ELEVENLABS_TTS_DEFAULTS, config);
	const url = `${c.baseUrl}/v1/text-to-speech/${c.voiceId}/stream?output_format=${c.outputFormat}`;
	const enforcesLanguage = c.languageEnforcingModels.includes(c.model);
	const audioTag = c.audioTag.trim();
	const settings = c.voiceSettings;

	/** Times only the wait for headers; the caller's signal stops the whole request, body included. */
	const request = async (init: RequestInit, signal: AbortSignal) => {
		const timeout = new AbortController();
		const timer = setTimeout(() => timeout.abort(), c.responseTimeoutMs);
		try {
			return await fetch(url, { ...init, signal: AbortSignal.any([timeout.signal, signal]) });
		} finally {
			clearTimeout(timer);
		}
	};

	return {
		open(handlers) {
			return ttsSession('elevenlabs', c.pricePerMillionCharacters, handlers, async (text, language, onAudio, signal) => {
				const init: RequestInit = {
					method: 'POST',
					headers: { 'xi-api-key': c.apiKey, 'Content-Type': 'application/json' },
					body: JSON.stringify({
						text: audioTag ? `${audioTag} ${text}` : text,
						model_id: c.model,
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
				const res = await request(init, signal).catch((err) => {
					if (signal.aborted) throw err;
					return request(init, signal);
				});
				if (!res.ok) throw new Error(await readError(res));
				if (!res.body) throw new Error('ElevenLabs returned no audio stream');
				await readBody(res.body, pcmAligner(onAudio), signal);
			});
		},
	};
}
