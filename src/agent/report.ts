import type { AgentConfig, ModelPrice } from '../types/config';
import type { EvalEvent, Hooks, Stage, UsagePurpose } from '../types/hooks';
import type { Id } from '../types/storage';

// One LLM call's spend.
export interface CallUsage {
	purpose: UsagePurpose;
	// The model the agent asked for, so it matches the app's pricing keys.
	model: string;
	inputTokens: number;
	outputTokens: number;
}

// The only caller of onUsage, onError and onEval, so "a hook never fails a turn" holds in one place. No method throws
// or rejects.
export interface Reporter<Ctx> {
	usage(usage: CallUsage, ids: { chatId: Id | null; messageId: Id | null }, ctx: Ctx): void;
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
		error: (error, stage, chatId, ctx) => reportError(config, error, stage, chatId, ctx),
		eval: (result) => call(config.onEval, result, 'eval', result.chatId, result.ctx),
	};
}

// Prices are per million tokens. A model missing from pricing gives null rather than a guess.
export function priceOf(price: ModelPrice | undefined, usage: Pick<CallUsage, 'inputTokens' | 'outputTokens'>): number | null {
	if (!price) return null;
	return (usage.inputTokens * (price.inputPerMillionTokens ?? 0) + usage.outputTokens * (price.outputPerMillionTokens ?? 0)) / 1e6;
}
