import type { AgentConfig, ModelPrice } from '../types/config';
import type { EvalEvent, Hooks, Stage, TurnEndEvent, UsageEvent, UsagePurpose } from '../types/hooks';
import type { SpeechUsage } from '../types/speech';
import type { Id } from '../types/storage';

// One LLM call's spend.
export interface CallUsage {
	purpose: UsagePurpose;
	// The model the agent asked for, so it matches the app's pricing keys.
	model: string;
	inputTokens: number;
	outputTokens: number;
}

// The only caller of the hooks, so "a hook never fails a turn" holds in one place. No method throws or rejects.
export interface Reporter<Ctx> {
	usage(usage: CallUsage, ids: { chatId: Id | null; messageId: Id | null }, ctx: Ctx): void;
	// A speech provider's usage, priced by the provider itself. model is the provider's name, and messageId is null: STT
	// and Deepgram report on close and TTS per utterance, so none of it belongs to one saved message.
	speech(usage: SpeechUsage, chatId: Id | null, ctx: Ctx): void;
	turnEnd(turn: TurnEndEvent<Ctx>): void;
	error(error: unknown, stage: Stage, chatId: Id | null, ctx: Ctx): void;
	eval(result: EvalEvent<Ctx>): void;
}

const noop = () => {};

// An onError that throws is dropped: there is nowhere left to send it.
export function reportError<Ctx>(hooks: Hooks<Ctx>, error: unknown, stage: Stage, chatId: Id | null, ctx: Ctx): void {
	try {
		Promise.resolve(hooks.onError?.({ error, stage, chatId, ctx })).catch(noop);
	} catch {}
}

export function createReporter<Ctx>(config: AgentConfig<Ctx>): Reporter<Ctx> {
	const call = <T>(hook: ((payload: T) => unknown) | undefined, payload: T, stage: Stage, chatId: Id | null, ctx: Ctx) => {
		const fail = (error: unknown) => reportError(config, error, stage, chatId, ctx);
		try {
			Promise.resolve(hook?.call(config, payload)).catch(fail);
		} catch (error) {
			fail(error);
		}
	};
	return {
		usage(usage, ids, ctx) {
			const { purpose, model, inputTokens, outputTokens } = usage;
			const costUsd = priceOf(config.pricing?.[model], usage);
			// A failing onUsage is reported with the stage of the call it priced, so the app can see which record it lost.
			const stage: Stage = purpose === 'reply' ? 'llm' : purpose;
			call(config.onUsage, { kind: 'llm', purpose, model, inputTokens, outputTokens, costUsd, ...ids, ctx }, stage, ids.chatId, ctx);
		},
		speech(usage, chatId, ctx) {
			const base = { model: usage.provider, costUsd: usage.costUsd ?? null, chatId, messageId: null, ctx };
			const t = usage.tokens;
			const event: UsageEvent<Ctx> =
				usage.kind === 'stt'
					? { ...base, kind: 'stt', audioSeconds: usage.units }
					: usage.kind === 'tts'
						? { ...base, kind: 'tts', characters: usage.units }
						: {
								...base,
								kind: 'realtime',
								inputTokens: t?.textIn ?? 0,
								outputTokens: t?.textOut ?? 0,
								audioInputTokens: t?.audioIn ?? 0,
								audioOutputTokens: t?.audioOut ?? 0,
								connectionSeconds: usage.unit === 'second' ? usage.units : 0,
							};
			call(config.onUsage, event, event.kind, chatId, ctx);
		},
		// A failing onTurnEnd is reported as 'tts', the stage whose end it measures.
		turnEnd: (turn) => call(config.onTurnEnd, turn, 'tts', turn.chatId, turn.ctx),
		error: (error, stage, chatId, ctx) => reportError(config, error, stage, chatId, ctx),
		eval: (result) => call(config.onEval, result, 'eval', result.chatId, result.ctx),
	};
}

// Prices are per million tokens. A model missing from pricing gives null rather than a guess.
export function priceOf(price: ModelPrice | undefined, usage: Pick<CallUsage, 'inputTokens' | 'outputTokens'>): number | null {
	if (!price) return null;
	return (usage.inputTokens * (price.inputPerMillionTokens ?? 0) + usage.outputTokens * (price.outputPerMillionTokens ?? 0)) / 1e6;
}
