import type { ToolCall } from './llm';

/** Mono 16-bit little-endian PCM, at the sample rate the provider was set up with. */
export type Pcm = Buffer;

/** A speech-to-speech model's tokens: text and audio bill at different rates, cached input at its own. */
export interface SpeechTokens {
	textIn: number;
	audioIn: number;
	/** Part of textIn and audioIn: billed at the cached rate instead of their own. */
	cachedTextIn: number;
	cachedAudioIn: number;
	textOut: number;
	audioOut: number;
}

/** What one stretch of speech work used, priced by the provider that did it. */
export interface SpeechUsage {
	provider: string;
	kind: 'stt' | 'tts' | 'speech-to-speech';
	/** Seconds of audio heard or of connection (STT, Deepgram's agent), characters spoken (TTS), or tokens. */
	units: number;
	unit: 'second' | 'character' | 'token';
	/** With unit 'token': the split that prices them. */
	tokens?: SpeechTokens;
	/** Absent when the provider was given no price. */
	costUsd?: number;
}

/** Per-session overrides. Omitted fields use the provider's own config. */
export interface SttOptions {
	/** Silence in ms that ends a turn. */
	utteranceEndMs?: number;
	/** BCP-47 code, or the provider's own word for detection ('multi', 'auto'). */
	language?: string;
	/** Proper nouns to bias the transcript towards, such as the property's name. */
	keyterms?: string[];
}

/**
 * A throw in any of these is caught and goes to onWarning: it never crashes the process.
 *
 * The final transcript can arrive after onEndOfSpeech: Sarvam was measured sending vad.speech_end at
 * 4492ms and transcript.final at 4612ms. Wait a moment for it (the backend waits up to 1500ms)
 * before treating an empty transcript as silence.
 */
export interface SttHandlers {
	/** Every updated transcript, so a UI can show it live; isFinal marks the end of an utterance. */
	onTranscript(text: string, isFinal: boolean): void;
	onEndOfSpeech(): void;
	/** The caller started talking again, from providers that can tell. */
	onSpeechStart?(): void;
	/**
	 * The session cannot hear the caller: refused or never set up, dropped, or out of reconnects.
	 * After onError the session takes no more audio. Vendor errors it survives also come here.
	 */
	onError?(error: Error): void;
	/** A callback above threw. */
	onWarning?(error: Error): void;
	/** Once, on close, for the audio written to the session. */
	onUsage?(usage: SpeechUsage): void;
}

/** One streaming transcription, usually one per call or voice turn. */
export interface SttSession {
	write(audio: Pcm): void;
	/** No more audio is coming: flush what the provider holds. */
	end(): void;
	close(): void;
}

export interface SttProvider {
	open(handlers: SttHandlers, options?: SttOptions): SttSession;
}

export interface SpeakOptions {
	/** Chat language code (en, hi, ta…); each provider maps it to its own. */
	language?: string | null;
	/** Audio as it arrives, cut at whole samples. */
	onAudio(chunk: Pcm): void;
	/**
	 * Aborts this utterance, as on barge-in: no more audio goes to onAudio, speak resolves,
	 * and the characters already sent are still reported in onUsage.
	 */
	signal?: AbortSignal;
}

/** One call's speech. Providers that keep a connection open hold it until close. */
export interface TtsSession {
	/** Resolves once the utterance's audio has all gone to onAudio, or once it is aborted. */
	speak(text: string, options: SpeakOptions): Promise<void>;
	/** Stops anything still speaking, and closes the connection for good. */
	close(): void;
}

export interface TtsHandlers {
	/** Once per utterance spoken, interrupted ones included. */
	onUsage?(usage: SpeechUsage): void;
	/** A callback threw. */
	onWarning?(error: Error): void;
}

export interface TtsProvider {
	open(handlers?: TtsHandlers): TtsSession;
}

/** A tool a speech-to-speech model may call, as JSON Schema. */
export interface SpeechTool {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

/** What the caller and the agent said in one reply, and the tools it ran. */
export interface SpeechTurn {
	userTranscript?: string;
	assistantText?: string;
	toolCalls: ToolCall[];
}

/**
 * The same events from every speech-to-speech vendor, so the core can drive one without knowing which.
 * A throw in any of these is caught and goes to onWarning.
 */
export interface SpeechToSpeechHandlers {
	/** The vendor took the session settings: audio sent from now on is heard. Once per session. */
	onReady?(): void;
	/** The agent's speech, 24kHz mono PCM. */
	onAudio(chunk: Pcm): void;
	/** The vendor has sent all of this reply's audio; the caller's player may still be playing it. */
	onAudioEnd?(): void;
	/** What the caller said, once transcribed. */
	onUserText?(text: string): void;
	/** The agent's words as they stream, alongside its audio. */
	onAssistantText?(delta: string): void;
	/** The caller talked over the agent: stop playing what is queued. */
	onInterrupt?(): void;
	/** A reply is complete. Tool rounds inside it do not end it. */
	onTurn?(turn: SpeechTurn): void;
	/** Per reply for token-billed vendors, once on close for time-billed ones. */
	onUsage?(usage: SpeechUsage): void;
	/** The session cannot go on: refused, never set up, or dropped. Followed by onClose. */
	onError?(error: Error): void;
	/** Something the call survives, such as a vendor error event: worth a log line, maybe the client's. */
	onWarning?(error: Error): void;
	onClose?(): void;
	/** Every vendor event as the vendor sent it, after the provider acted on it: for logging only. */
	onEvent?(event: unknown): void;
}

export interface SpeechToSpeechOptions extends SpeechToSpeechHandlers {
	/** Built when the socket opens, so it reads the chat as it stands then. */
	instructions(): Promise<string>;
	tools: SpeechTool[];
	/** Chat language code, for the model's own transcription. */
	language?: string | null;
	/** A throw is sent back to the model as { error }. */
	executeTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface SpeechToSpeechSession {
	/** 24kHz mono PCM from the caller. Held until the session is ready. */
	sendAudio(audio: Pcm): void;
	/** The caller typed instead of speaking: answered like a spoken turn. */
	sendText(text: string): void;
	/** The caller's player finished the agent's audio. Vendors that track playback themselves ignore it. */
	playbackDone(): void;
	/** New instructions, and the transcription language where the vendor takes one. Safe before the session is ready. */
	update(change: { instructions: string; language?: string | null }): void;
	close(): void;
}

/** A speech-to-speech vendor: OpenAI Realtime or Deepgram's Voice Agent. */
export interface RealtimeProvider {
	open(options: SpeechToSpeechOptions): SpeechToSpeechSession;
}
