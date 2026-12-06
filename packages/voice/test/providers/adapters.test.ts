import { readFileSync } from 'fs';
import { join } from 'path';
import { deepgramStt } from '../../src/providers/deepgram';
import { elevenlabsTts } from '../../src/providers/elevenlabs';
import { huggingfaceTts } from '../../src/providers/huggingface';
import { lightningTts } from '../../src/providers/lightning';
import { openaiStt, openaiTts } from '../../src/providers/openai';
import { sarvamStt, sarvamTts } from '../../src/providers/sarvam';
import type { SpeechUsage, SttProvider, SttSession, TtsProvider } from '../../src/types/speech';

// Calls the real vendors, so each provider runs only when its key is in the environment:
//   node --env-file=../../backend/.env node_modules/jest/bin/jest.js test/providers
const env = process.env;
const audio = readFileSync(join(__dirname, 'fixtures/audio/book-a-room.pcm')); // "I would like to book a room for two nights.", 24kHz

const stts: [string, string | undefined, () => SttProvider][] = [
	['deepgram', env.DEEPGRAM_API_KEY, () => deepgramStt({ apiKey: env.DEEPGRAM_API_KEY!, model: 'nova-3', encoding: 'linear16', sampleRate: 24000, utteranceEndMs: 1000, pricePerMinute: 1 })],
	['openai', env.OPENAI_API_KEY, () => openaiStt({ apiKey: env.OPENAI_API_KEY!, url: 'wss://api.openai.com/v1/realtime', transcribeModel: 'gpt-4o-mini-transcribe', vadSilenceMs: 800, sampleRate: 24000, pricePerMinute: 1 })],
	['sarvam', env.SARVAM_API_KEY, () => sarvamStt({ apiKey: env.SARVAM_API_KEY!, url: 'wss://api.sarvam.ai/speech-to-text-realtime/ws', model: 'saaras:v4', language: 'auto', mode: 'codemix', encoding: 'linear16', sampleRate: 24000, sarvamSampleRate: 16000, resampleCutoffHz: 7600, silenceDurationMs: 1000, reconnectMs: 1000, reconnectMaxMs: 8000, pricePerMinute: 1 })],
];

const ttss: [string, string | undefined, () => TtsProvider][] = [
	['openai', env.OPENAI_API_KEY, () => openaiTts({ apiKey: env.OPENAI_API_KEY!, model: 'tts-1', voice: 'alloy', responseFormat: 'pcm', trimInitialBytes: 0, pricePerMillionCharacters: 1 })],
	['sarvam', env.SARVAM_API_KEY, () => sarvamTts({ apiKey: env.SARVAM_API_KEY!, url: 'wss://api.sarvam.ai/text-to-speech/ws', model: 'bulbul:v3', speaker: 'shruti', pace: 1, speechSampleRate: 24000, outputCodec: 'linear16', defaultLanguage: 'en-IN', responseTimeoutMs: 3000, retryDelayMs: 500, pricePerMillionCharacters: 1 })],
	['elevenlabs', env.ELEVENLABS_API_KEY, () => elevenlabsTts({ apiKey: env.ELEVENLABS_API_KEY!, baseUrl: 'https://api.elevenlabs.io', model: 'eleven_flash_v2_5', voiceId: '21m00Tcm4TlvDq8ikWAM', outputFormat: 'pcm_24000', responseTimeoutMs: 3000, languageEnforcingModels: ['eleven_flash_v2_5'], audioTag: '', voiceSettings: { stability: 0.5, similarityBoost: 0.75, style: 0, useSpeakerBoost: true, speed: 1 }, pricePerMillionCharacters: 1 })],
	['lightning', env.LIGHTNING_TTS_API_KEY, () => lightningTts({ apiKey: env.LIGHTNING_TTS_API_KEY!, baseUrl: 'https://waves-api.smallest.ai', model: 'lightning-v3.1', voiceId: 'rishika', sampleRate: 24000, speed: 1, outputFormat: 'pcm', pricePerMillionCharacters: 1 })],
	['huggingface', env.HUGGINGFACE_API_KEY ?? env.HF_TOKEN, () => huggingfaceTts({ apiKey: (env.HUGGINGFACE_API_KEY ?? env.HF_TOKEN)!, model: 'maya-research/maya1', inferenceBaseUrl: 'https://router.huggingface.co/hf-inference/models', baseUrl: env.HUGGINGFACE_TTS_BASE_URL, pricePerMillionCharacters: 1 })],
];

describe.each(stts)('%s STT', (_, key, make) => {
	(key ? test : test.skip)('transcribes the recorded caller and reports the seconds heard', async () => {
		const usage: SpeechUsage[] = [];
		const errors: Error[] = [];
		let final = '';
		let session!: SttSession;
		await new Promise<void>((resolve) => {
			session = make().open({
				onTranscript: (text, isFinal) => {
					if (isFinal) final += ` ${text}`;
				},
				onEndOfSpeech: () => final && resolve(),
				onError: (e) => errors.push(e),
				onUsage: (u) => usage.push(u),
			});
			// 100ms chunks, as the gateway sends them.
			for (let i = 0; i < audio.length; i += 4800) session.write(audio.subarray(i, i + 4800));
			session.end();
			setTimeout(resolve, 20000).unref();
		});
		session.close();
		expect({ final: final.toLowerCase(), errors }).toEqual({ final: expect.stringContaining('room'), errors: [] });
		expect(usage).toEqual([expect.objectContaining({ kind: 'stt', unit: 'second', units: audio.length / 48000, costUsd: audio.length / 48000 / 60 })]);
	}, 30000);
});

describe.each(ttss)('%s TTS', (_, key, make) => {
	(key ? test : test.skip)('speaks in whole samples and reports the characters', async () => {
		const usage: SpeechUsage[] = [];
		const chunks: Buffer[] = [];
		const session = make().open({ onUsage: (u) => usage.push(u) });
		try {
			await session.speak('Hello there.', { language: 'en', onAudio: (chunk) => chunks.push(chunk) });
		} finally {
			session.close();
		}
		expect(chunks.length).toBeGreaterThan(0);
		expect(chunks.every((c) => c.length % 2 === 0)).toBe(true);
		expect(usage).toEqual([expect.objectContaining({ kind: 'tts', unit: 'character', units: 12, costUsd: 12 / 1e6 })]);
	}, 30000);
});
