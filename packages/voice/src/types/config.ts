import type { ServerEvents } from './events';
import type { Hooks } from './hooks';
import type { AfterTurnContext, Awaitable, LlmMessage, LlmProvider, PromptContext, Tool, ToolCall } from './llm';
import type { RealtimeProvider, SttProvider, TtsProvider } from './speech';
import type { Id, Storage } from './storage';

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

export interface SummaryOptions {
	// Model that writes the summary, through the llm provider. Default 'openai/gpt-4o-mini'.
	model?: string;
	// What the summary must keep, and how long it should be. Default: generic instructions asking for about 300 words.
	instructions?: string;
	// Estimated tokens of the summary plus every unsummarized message that start a new summary. Default 4000.
	triggerTokens?: number;
}

export interface MemoryOptions {
	// Past messages sent word for word with each turn. With a summary, older messages are folded into it. Default 50.
	historyLimit?: number;
	// Present means on. The summary is written after the reply, so it never adds to a turn's latency.
	summary?: SummaryOptions;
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

// Every error a client can be sent. The error event carries the code, and messages[code] (or the default) as its text.
// voiceFailed: the STT or speech-to-speech session cannot hear the caller; voice_start opens a new one.
export type ErrorCode = LimitName | 'messageRequired' | 'messageFailed' | 'chatNotFound' | 'setupFailed' | 'unauthorized' | 'voiceFailed';

// One extra LLM pass after the reply has gone out. The next turn on the chat waits for it.
// Rules: one call at temperature 0; the tools it asks for run one after another in order; their results are not sent
// back to the model; a tool that throws is recorded with its error and the rest still run; the calls are appended to
// the reply's toolCalls through updateMessage.
export interface AfterTurnOptions<Ctx> {
	model?: string;
	// The whole request, system messages and the user message both.
	prompt(ctx: Ctx, turn: AfterTurnContext): Awaitable<LlmMessage[]>;
	tools: Tool<Ctx>[];
}

export interface ModelPrice {
	inputPerMillionTokens?: number;
	outputPerMillionTokens?: number;
	audioInputPerMillionTokens?: number;
	audioOutputPerMillionTokens?: number;
}

export interface EvalOptions {
	// Share of turns the judge scores, from 0 to 1.
	sampleRate: number;
	// Share of summaries and titles the judge scores. Default sampleRate.
	taskSampleRate?: number;
	// Default: the llm provider's model.
	judgeModel?: string;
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
	// A string is the system prompt, and the agent adds the summary and recent messages after it as a second system
	// message. An array is every system message, in order, and the agent adds nothing: the app places memory itself.
	// Either way the agent appends the caller's message as the user message. With realtime, prompt runs once per call, as
	// the vendor's instructions (an array joined with blank lines), and turn.message is ''.
	prompt: string | ((ctx: Ctx, turn: PromptContext) => Awaitable<string | string[]>);
	// A function is called on every turn, so tools can depend on who is asking.
	tools?: PerSession<Ctx, Tool<Ctx>[]>;
	// Tool rounds one turn may take. After the last one the turn ends without another model call. Default 8.
	maxToolRounds?: number;
	// Tool calls one turn may make. A call past the budget, or a word-for-word repeat of an earlier call, is not run
	// and ends the turn after its round. 0 is off. Default 0.
	maxToolCalls?: number;
	// When one model response both says something and calls tools, run the tools and end the turn. Default false.
	stopAfterSpokenToolCall?: boolean;
	// When a turn ends without a word, one more call without tools runs with this as a last system message. Default: off.
	silenceNudge?: string;
	// The client shows a list of chats: the agent writes titles, sends chat_history, and accepts new_chat, open_chat
	// and get_chat_history. Off, those events are ignored, so an anonymous client cannot list or open chats. Default false.
	chatHistory?: boolean;
	// Languages the agent detects from each reply. Default ['en', 'hi', 'kn', 'ta', 'te'].
	languages?: string[];
	greeting?: PerSession<Ctx, string>;
	fillers?: Record<string, string[]>;
	sentenceTerminators?: string[];
	afterTurn?: AfterTurnOptions<Ctx>;
	turn?: Partial<TurnOptions>;
	bargeIn?: Partial<BargeInOptions>;
	memory?: MemoryOptions;
	// 0 turns a limit off. Text defaults: maxMessageLength 1000, ipWindowMinutes 60, the rest 0.
	// maxMessagesPerSession counts per connect() session; invoke has none, so maxMessagesPerIp is its cap.
	limits?: Partial<LimitOptions>;
	messages?: Partial<Record<ErrorCode, string>>;
	storage?: Storage<Ctx>;
	pricing?: Record<string, ModelPrice>;
	eval?: EvalOptions;
}

export type InvokeInput<Ctx> = {
	ip?: string;
	chatId?: Id;
	message: string;
	onChunk?(text: string): void;
} & (undefined extends Ctx ? { ctx?: Ctx } : { ctx: Ctx });

export interface InvokeResult {
	chatId: Id;
	reply: string;
	toolCalls: ToolCall[];
	languageCode: string | null;
}

export interface ConnectInput<Ctx> {
	ctx: Ctx;
	ip?: string;
	// The chat to open. The client may have picked it, so readChat checks it; a chat ctx may not see opens none.
	// With no chat, the first message creates one and sends session.
	chatId?: Id | null;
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
