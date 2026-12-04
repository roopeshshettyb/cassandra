import type { ServerEvents } from './events';
import type { Hooks } from './hooks';
import type { Awaitable, LlmProvider, Tool, ToolCall } from './llm';
import type { RealtimeProvider, SttProvider, TtsProvider } from './speech';
import type { Storage } from './storage';

type PerSession<Ctx, T> = T | ((ctx: Ctx) => Awaitable<T>);

export interface TurnOptions {
	utteranceEndMs: number;
	quickEndMs: number;
	unfinishedHoldMs: number;
	finalTranscriptGraceMs: number;
	fallbackGraceMs: number;
	playbackDoneTimeoutMs: number;
	affirmationWords: string[];
	danglingWords: string[];
	noiseWords: string[];
	partialNumberDigits: { min: number; full: number };
}

export interface BargeInOptions {
	rms: number;
	frames: number;
	prerollFrames: number;
}

export interface MemoryOptions {
	historyLimit: number;
	summary: boolean;
	summaryTriggerTokens: number;
	recentMessages: number;
	summaryWords: number;
	summaryModel: string;
	summaryInstructions: string;
}

export interface LimitOptions {
	maxTurnsPerSession: number;
	maxTurnsPerIp: number;
	maxConcurrentSessionsPerIp: number;
	maxSessionSeconds: number;
	maxAudioSeconds: number;
	maxMessagesPerSession: number;
	maxMessagesPerIp: number;
	ipWindowMinutes: number;
	maxMessageLength: number;
}

export type LimitName = Exclude<keyof LimitOptions, 'ipWindowMinutes'>;

export interface AfterTurnOptions<Ctx> {
	model?: string;
	prompt: PerSession<Ctx, string>;
	tools: Tool<Ctx>[];
}

export interface ModelPrice {
	inputPerMillionTokens?: number;
	outputPerMillionTokens?: number;
	audioInputPerMillionTokens?: number;
	audioOutputPerMillionTokens?: number;
	perMinute?: number;
	perMillionCharacters?: number;
}

export interface EvalOptions {
	sampleRate: number;
	judgeModel: string;
}

// The fields of socket.io's handshake that auth may read.
export interface Handshake {
	auth: Record<string, unknown>;
	headers: Record<string, string | string[] | undefined>;
	query: Record<string, unknown>;
	address: string;
}

export interface AgentConfig<Ctx = unknown> extends Hooks<Ctx> {
	llm: LlmProvider;
	stt?: SttProvider;
	tts?: TtsProvider;
	realtime?: RealtimeProvider;
	// Required by attachSocketIo only. invoke and connect take a ctx the caller already checked.
	auth?(handshake: Handshake): Awaitable<Ctx | null>;
	prompt: PerSession<Ctx, string>;
	tools?: Tool<Ctx>[];
	maxToolRounds?: number;
	languages?: string[];
	greeting?: PerSession<Ctx, string>;
	fillers?: Record<string, string[]>;
	sentenceTerminators?: string[];
	afterTurn?: AfterTurnOptions<Ctx>;
	turn?: Partial<TurnOptions>;
	bargeIn?: Partial<BargeInOptions>;
	memory?: Partial<MemoryOptions>;
	limits?: Partial<LimitOptions> & { messages?: Partial<Record<LimitName, string>> };
	storage?: Storage<Ctx>;
	pricing?: Record<string, ModelPrice>;
	eval?: EvalOptions;
}

export type InvokeInput<Ctx> = {
	ip?: string;
	chatId?: string;
	message: string;
	onChunk?(text: string): void;
} & (undefined extends Ctx ? { ctx?: Ctx } : { ctx: Ctx });

export interface InvokeResult {
	chatId: string;
	reply: string;
	toolCalls: ToolCall[];
}

export interface ConnectInput<Ctx> {
	ctx: Ctx;
	ip?: string;
	send<E extends keyof ServerEvents>(event: E, data: ServerEvents[E]): void;
}

export interface Session {
	// event and data come straight from the client, so the session validates both.
	receive(event: string, data: unknown): void;
	close(): void;
}

export interface Agent<Ctx = unknown> {
	readonly config: AgentConfig<Ctx>;
	invoke(input: InvokeInput<Ctx>): Promise<InvokeResult>;
	connect(input: ConnectInput<Ctx>): Session;
}
