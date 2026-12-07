import type { Awaitable } from './llm';
import type { Id } from './storage';

// What an LLM call was for, so an app can map spend onto its own cost types.
export type UsagePurpose = 'reply' | 'afterTurn' | 'title' | 'summary' | 'eval';

interface UsageBase<Ctx> {
	model: string;
	// null when pricing has no entry for the model.
	costUsd: number | null;
	chatId: Id | null;
	messageId: Id | null;
	ctx: Ctx;
}

export type UsageEvent<Ctx = unknown> = UsageBase<Ctx> &
	(
		| { kind: 'llm'; purpose: UsagePurpose; inputTokens: number; outputTokens: number }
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
	chatId: Id;
	ctx: Ctx;
	finalTranscriptMs: number;
	firstTokenMs: number;
	firstAudioMs: number;
}

export type Stage =
	| 'auth'
	| 'limits'
	| 'storage'
	| 'llm'
	| 'tool'
	| 'afterTurn'
	| 'title'
	| 'stt'
	| 'tts'
	| 'realtime'
	| 'summary'
	| 'eval';

export interface ErrorEvent<Ctx = unknown> {
	error: unknown;
	stage: Stage;
	chatId: Id | null;
	ctx: Ctx;
}

export interface EvalEvent<Ctx = unknown> {
	dimension: 'tool_call' | 'response_quality' | 'summary_accuracy' | 'chat_title';
	passed: boolean;
	reasoning: string;
	judgeModel: string;
	chatId: Id;
	// null for a title, which belongs to the chat rather than one message.
	messageId: Id | null;
	ctx: Ctx;
}

// A hook that throws or rejects never fails a turn: the error goes to onError, and an onError that throws is dropped.
export interface Hooks<Ctx = unknown> {
	onUsage?(usage: UsageEvent<Ctx>): Awaitable<void>;
	onTurnEnd?(turn: TurnEndEvent<Ctx>): Awaitable<void>;
	onError?(error: ErrorEvent<Ctx>): Awaitable<void>;
	onEval?(result: EvalEvent<Ctx>): Awaitable<void>;
}
