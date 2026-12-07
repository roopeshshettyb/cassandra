import type { Awaitable } from './llm';

interface UsageBase<Ctx> {
	model: string;
	// null when pricing has no entry for the model.
	costUsd: number | null;
	chatId: string | null;
	messageId: string | null;
	ctx: Ctx;
}

export type UsageEvent<Ctx = unknown> = UsageBase<Ctx> &
	(
		| { kind: 'llm'; inputTokens: number; outputTokens: number }
		| { kind: 'stt'; audioSeconds: number }
		| { kind: 'tts'; characters: number }
		| {
				kind: 'realtime';
				inputTokens: number;
				outputTokens: number;
				audioInputTokens: number;
				audioOutputTokens: number;
				connectionSeconds: number;
		  }
	);

export interface TurnEndEvent<Ctx = unknown> {
	chatId: string;
	ctx: Ctx;
	finalTranscriptMs: number;
	firstTokenMs: number;
	firstAudioMs: number;
}

export type Stage = 'auth' | 'limits' | 'storage' | 'llm' | 'tool' | 'stt' | 'tts' | 'realtime' | 'summary' | 'eval';

export interface ErrorEvent<Ctx = unknown> {
	error: unknown;
	stage: Stage;
	chatId: string | null;
	ctx: Ctx;
}

export interface EvalEvent<Ctx = unknown> {
	dimension: 'tool_call' | 'response_quality' | 'summary_accuracy';
	passed: boolean;
	reasoning: string;
	judgeModel: string;
	chatId: string;
	messageId: string;
	ctx: Ctx;
}

export interface Hooks<Ctx = unknown> {
	onUsage?(usage: UsageEvent<Ctx>): Awaitable<void>;
	onTurnEnd?(turn: TurnEndEvent<Ctx>): Awaitable<void>;
	onError?(error: ErrorEvent<Ctx>): Awaitable<void>;
	onEval?(result: EvalEvent<Ctx>): Awaitable<void>;
}
