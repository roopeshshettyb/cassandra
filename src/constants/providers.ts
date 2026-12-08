// Every provider's defaults: the values the backend runs with today (backend constants.service.ts),
// so sarvamStt({ apiKey }) works on its own. Prices are left to the app: without one, usage has no costUsd.

/** How long a vendor may take to accept a session before the call is given up with onError. */
export const SETUP_TIMEOUT_MS = 10_000;

export const OPENAI_STT_DEFAULTS = {
	url: 'wss://api.openai.com/v1/realtime',
	transcribeModel: 'gpt-4o-mini-transcribe',
	vadSilenceMs: 800,
	sampleRate: 24000,
	setupTimeoutMs: SETUP_TIMEOUT_MS,
};

export const OPENAI_TTS_DEFAULTS = {
	baseUrl: 'https://api.openai.com/v1',
	model: 'tts-1',
	voice: 'alloy',
	responseFormat: 'pcm' as 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm',
	/** 0: OpenAI's PCM has no leading silence, and trimming cut the first word. */
	trimInitialBytes: 0,
};

export const OPENAI_REALTIME_DEFAULTS = {
	url: 'wss://api.openai.com/v1/realtime',
	model: 'gpt-realtime-2',
	transcribeModel: 'gpt-4o-mini-transcribe',
	voice: 'marin',
	setupTimeoutMs: SETUP_TIMEOUT_MS,
};

export const DEEPGRAM_STT_DEFAULTS = {
	model: 'nova-3',
	encoding: 'linear16',
	sampleRate: 24000,
	utteranceEndMs: 3000,
	/** Empty sends no language, which Deepgram reads as English. */
	language: '',
	setupTimeoutMs: SETUP_TIMEOUT_MS,
};

export const DEEPGRAM_AGENT_DEFAULTS = {
	url: 'wss://agent.deepgram.com/v1/agent/converse',
	listenModel: 'nova-3',
	thinkProvider: 'open_ai',
	thinkModel: 'gpt-4o-mini',
	speakModel: 'aura-2-thalia-en',
	setupTimeoutMs: SETUP_TIMEOUT_MS,
};

export const SARVAM_STT_DEFAULTS = {
	url: 'wss://api.sarvam.ai/speech-to-text-realtime/ws',
	model: 'saaras:v4',
	language: 'auto',
	mode: 'codemix',
	encoding: 'linear16',
	sampleRate: 24000,
	sarvamSampleRate: 16000,
	resampleCutoffHz: 7000,
	silenceDurationMs: 2000,
	reconnectMs: 1000,
	reconnectMaxMs: 8000,
	/** Reconnects in a row without one opening before the session gives up with onError. */
	maxReconnects: 6,
};

export const SARVAM_TTS_DEFAULTS = {
	url: 'wss://api.sarvam.ai/text-to-speech/ws',
	model: 'bulbul:v3',
	speaker: 'shruti',
	pace: 1,
	speechSampleRate: 24000,
	outputCodec: 'linear16',
	defaultLanguage: 'en-IN',
	responseTimeoutMs: 3000,
	retryDelayMs: 500,
};

export const ELEVENLABS_TTS_DEFAULTS = {
	baseUrl: 'https://api.elevenlabs.io',
	model: 'eleven_v3_conversational',
	voiceId: '21m00Tcm4TlvDq8ikWAM',
	outputFormat: 'pcm_24000',
	responseTimeoutMs: 3000,
	languageEnforcingModels: ['eleven_flash_v2_5', 'eleven_turbo_v2_5'],
	audioTag: '',
	voiceSettings: { stability: 0.5, similarityBoost: 0.75, style: 0, useSpeakerBoost: true, speed: 1 },
};

export const LIGHTNING_TTS_DEFAULTS = {
	baseUrl: 'https://waves-api.smallest.ai',
	model: 'lightning-v2',
	voiceId: 'rishika',
	sampleRate: 24000,
	speed: 0.9,
	outputFormat: 'pcm',
};

export const HUGGINGFACE_TTS_DEFAULTS = {
	model: 'maya-research/maya1',
	inferenceBaseUrl: 'https://router.huggingface.co/hf-inference/models',
};
