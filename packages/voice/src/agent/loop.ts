import { estimateTokens } from '../memory';
import type { UsagePurpose } from '../types/hooks';
import type { AfterTurnContext, LlmMessage, LlmRequest, Tool, ToolCall, TurnContext } from '../types/llm';
import type { Id } from '../types/storage';
import type { Runtime } from './create-agent';
import type { CallUsage } from './report';
import { describeTool, runTool, type ToolOutcome } from './tool';

const REPLY_TEMPERATURE = 0.7;
const AFTER_TURN_TEMPERATURE = 0;
// The output of a call that spent the budget. The turn ends after that round, so only the nudge reads it.
const BUDGET_SPENT = 'You have used your tools enough for this turn. Do not call any more. Reply now.';

export interface LoopPolicy {
	maxToolRounds: number;
	// 0 is off.
	maxToolCalls: number;
	stopAfterSpokenToolCall: boolean;
	silenceNudge: string | null;
}

// Why the loop stopped calling the model. None of them is an error. 'interrupted': the signal aborted.
export type EndReason = 'answered' | 'rounds' | 'budget' | 'spoke' | 'interrupted';

export interface LoopResult {
	// Every round's text joined with no separator, exactly as it streamed, nudge included.
	text: string;
	toolCalls: ToolCall[];
	end: EndReason;
}

export interface ModelToolCall {
	toolCallId: string;
	toolName: string;
	input: unknown;
}

interface ModelResponse {
	text: string;
	toolCalls: ModelToolCall[];
}

// Which calls of one response run. made holds the keys of calls already made this turn. A call past maxToolCalls, or
// a word-for-word repeat, does not run and spends the budget; refused calls count too, as the backend's did.
export function admitCalls(policy: Pick<LoopPolicy, 'maxToolCalls'>, made: readonly string[], calls: readonly ModelToolCall[]) {
	if (policy.maxToolCalls === 0) return calls.map(() => ({ key: '', run: true }));
	const seen = new Set(made);
	let count = made.length;
	return calls.map((call) => {
		const key = `${call.toolName}${JSON.stringify(call.input)}`;
		count += 1;
		const run = count <= policy.maxToolCalls && !seen.has(key);
		seen.add(key);
		return { key, run };
	});
}

// After a round of tools: call the model again, or end.
export function nextStep(policy: LoopPolicy, state: { rounds: number; spent: boolean; spokeThisRound: boolean }): 'call' | EndReason {
	if (state.spent) return 'budget';
	if (policy.stopAfterSpokenToolCall && state.spokeThisRound) return 'spoke';
	if (state.rounds >= policy.maxToolRounds) return 'rounds';
	return 'call';
}

// The reply: model rounds with tools until the model answers or a guard ends the turn, then the nudge if one is set and
// the turn said nothing. Usage of every call is pushed onto spent as soon as it is known, so the caller can report it
// even when a later call throws. Once signal aborts, the streaming response is dropped with its tool calls, and no
// further call is made, the nudge included; tools already running finish and are recorded.
export async function runLoop<Ctx>(
	rt: Runtime<Ctx>,
	input: { ctx: Ctx; turn: TurnContext; system: string[]; tools: Tool<Ctx>[]; onText(text: string): void; spent: CallUsage[]; signal?: AbortSignal },
): Promise<LoopResult> {
	const { ctx, turn, tools, spent, signal } = input;
	const messages: LlmMessage[] = [
		...input.system.map((content) => ({ role: 'system' as const, content })),
		{ role: 'user', content: turn.message },
	];
	const llmTools = tools.length > 0 ? tools.map(describeTool) : undefined;
	const byName = new Map(tools.map((t) => [t.name, t]));
	let text = '';
	const onText = (piece: string) => {
		text += piece;
		input.onText(piece);
	};
	const records: ToolCall[] = [];
	const made: string[] = [];
	let rounds = 0;
	let end: EndReason;
	for (;;) {
		if (signal?.aborted) {
			end = 'interrupted';
			break;
		}
		const response = await callModel(rt, { messages, tools: llmTools, temperature: REPLY_TEMPERATURE, signal }, ctx, 'reply', spent, onText);
		if (signal?.aborted) {
			end = 'interrupted';
			break;
		}
		if (response.toolCalls.length === 0) {
			end = 'answered';
			break;
		}
		rounds += 1;
		// Every result must pair with its call, so a call the provider sent without an id gets one.
		const calls = response.toolCalls.map((call, i) => ({ ...call, toolCallId: call.toolCallId || `call_${records.length + i}` }));
		messages.push({
			role: 'assistant',
			content: response.text,
			toolCalls: calls.map(({ toolCallId, toolName, input }) => ({ toolCallId, toolName, input: isObject(input) ? input : {} })),
		});
		const admitted = admitCalls(rt.policy, made, calls);
		made.push(...admitted.map((a) => a.key));
		// Concurrent, as LangChain ran one response's calls.
		const outcomes: ToolOutcome[] = await Promise.all(
			calls.map((call, i) =>
				admitted[i].run
					? runTool(byName.get(call.toolName), call, ctx, turn)
					: { record: { toolName: call.toolName, toolCallId: call.toolCallId, input: isObject(call.input) ? call.input : {}, output: BUDGET_SPENT }, modelText: BUDGET_SPENT },
			),
		);
		for (const outcome of outcomes) {
			records.push(outcome.record);
			if (outcome.record.error) rt.report.error(new Error(`${outcome.record.toolName}: ${outcome.record.error}`), 'tool', turn.chatId, ctx);
			messages.push({ role: 'tool', toolCallId: outcome.record.toolCallId, content: outcome.modelText });
		}
		const step = nextStep(rt.policy, { rounds, spent: admitted.some((a) => !a.run), spokeThisRound: response.text.trim() !== '' });
		if (step !== 'call') {
			end = step;
			break;
		}
	}
	if (text.trim() === '' && rt.policy.silenceNudge && end !== 'interrupted') {
		// Built from this turn's own messages, so the model still has the system prompt and the tool results.
		await callModel(rt, { messages: [...messages, { role: 'system', content: rt.policy.silenceNudge }], temperature: REPLY_TEMPERATURE }, ctx, 'reply', spent, onText);
	}
	return { text, toolCalls: records, end };
}

// Reads one streamed response to the end, forwarding text as it arrives. An aborted request is not an error: the
// response is what streamed before the abort, whether the provider throws on it or just stops.
export async function callModel<Ctx>(
	rt: Runtime<Ctx>,
	request: LlmRequest,
	ctx: Ctx,
	purpose: UsagePurpose,
	spent: CallUsage[],
	onText?: (text: string) => void,
): Promise<ModelResponse> {
	const response: ModelResponse = { text: '', toolCalls: [] };
	const model = request.model ?? rt.llm.model;
	const counted = spent.length;
	try {
		for await (const event of rt.llm.stream(request, ctx)) {
			if (request.signal?.aborted) break;
			if (event.type === 'text') {
				response.text += event.text;
				onText?.(event.text);
			} else if (event.type === 'tool_call') {
				response.toolCalls.push(event);
			} else {
				spent.push({ purpose, model, inputTokens: event.inputTokens, outputTokens: event.outputTokens });
			}
		}
	} catch (error) {
		if (!request.signal?.aborted) throw error;
	}
	if (request.signal?.aborted && spent.length === counted) {
		// shortcut: the vendor bills a cancelled stream but sends no usage for it, so this is an estimate at four characters
		// per token; switch to the vendor's own count if one ever arrives after an abort.
		spent.push({ purpose, model, inputTokens: estimateTokens(request.messages.map((m) => m.content).join('\n')), outputTokens: estimateTokens(response.text) });
	}
	return response;
}

// The second pass after the reply (the reservation note-taker). Runs inside the chat's lane, so the next turn starts
// only after its notes are saved. Never throws: every failure goes to onError as 'afterTurn'.
export async function runAfterTurn<Ctx>(
	rt: Runtime<Ctx>,
	input: { ctx: Ctx; turn: AfterTurnContext; assistantId: Id; replyCalls: ToolCall[] },
): Promise<void> {
	const { ctx, turn, assistantId } = input;
	const afterTurn = rt.afterTurn!;
	const spent: CallUsage[] = [];
	try {
		const messages = await afterTurn.prompt(ctx, turn);
		const tools = afterTurn.tools.map(describeTool);
		const response = await callModel(
			rt,
			{ messages, tools: tools.length > 0 ? tools : undefined, model: afterTurn.model, temperature: AFTER_TURN_TEMPERATURE },
			ctx,
			'afterTurn',
			spent,
		);
		const records: ToolCall[] = [];
		// One after another, in order. Results never go back to the model.
		for (const call of response.toolCalls) {
			const outcome = await runTool(
				afterTurn.tools.find((t) => t.name === call.toolName),
				{ ...call, toolCallId: call.toolCallId || `call_${records.length}` },
				ctx,
				turn,
			);
			records.push(outcome.record);
			if (outcome.record.error) rt.report.error(new Error(`${outcome.record.toolName}: ${outcome.record.error}`), 'afterTurn', turn.chatId, ctx);
		}
		if (records.length > 0) await rt.storage.updateMessage(assistantId, { toolCalls: [...input.replyCalls, ...records] }, ctx);
	} catch (error) {
		rt.report.error(error, 'afterTurn', turn.chatId, ctx);
	} finally {
		for (const usage of spent) rt.report.usage(usage, { chatId: turn.chatId, messageId: assistantId }, ctx);
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
