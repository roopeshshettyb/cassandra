import type { ToolCall } from './llm';

/** Mono 16-bit little-endian PCM, at the sample rate the provider was set up with. */
export type Pcm = Buffer;

/** What one stretch of speech work used, priced by the provider that did it. */
export interface SpeechUsage {
	provider: string;
	kind: 'stt' | 'tts';
	/** Seconds of audio heard (STT) or characters spoken (TTS). */
	units: number;
	unit: 'second' | 'character';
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

export interface SttHandlers {
	/** Every updated transcript, so a UI can show it live; isFinal marks the end of an utterance. */
	onTranscript(text: string, isFinal: boolean): void;
	onEndOfSpeech(): void;
	/** The caller started talking again, from providers that can tell. */
	onSpeechStart?(): void;
	/** Failures after open: the session keeps going where the provider can. */
	onError?(error: Error): void;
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
}

/** One call's speech. Providers that keep a connection open hold it until close. */
export interface TtsSession {
	/** Resolves once the utterance's audio has all gone to onAudio. */
	speak(text: string, options: SpeakOptions): Promise<void>;
	close(): void;
}

export interface TtsHandlers {
	/** Once per utterance spoken. */
	onUsage?(usage: SpeechUsage): void;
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

export interface SpeechToSpeechOptions {
	/** Built when the socket opens, so it reads the chat as it stands then. */
	instructions(): Promise<string>;
	tools: SpeechTool[];
	/** Chat language code, for the model's own transcription. */
	language?: string | null;
	/** A throw is sent back to the model as { error }. */
	executeTool(name: string, args: Record<string, unknown>): Promise<unknown>;
	/** Every vendor event, as the vendor sent it, after the provider has acted on it. */
	onEvent?(event: any): void;
	/** The session cannot go on as asked: the caller should hear about it. */
	onError?(error: Error): void;
	/** Something the call survives, such as a vendor error event: worth a log line, not the caller's attention. */
	onWarning?(error: Error): void;
	onClose?(): void;
}

/** What the caller and the agent said since the last call, and the tools it ran. */
export interface SpeechTurn<Usage = undefined> {
	userTranscript?: string;
	assistantText?: string;
	toolCalls: ToolCall[];
	usage?: Usage;
}

/** The shared speech-to-speech interface. Filled in once both vendors take the same handlers. */
export interface RealtimeProvider {}
