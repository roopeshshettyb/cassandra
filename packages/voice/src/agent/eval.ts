import { z } from 'zod';
import type { EvalEvent } from '../types/hooks';
import type { LlmMessage, ToolCall } from '../types/llm';
import type { Id } from '../types/storage';
import type { Runtime } from './create-agent';
import { callModel } from './loop';
import type { CallUsage } from './report';
import { describeTool } from './tool';

// The backend's task judge sees at most this much of a summary's or title's input.
const TASK_INPUT_MAX_CHARS = 8000;
const JUDGE_SYSTEM = 'You are an impartial QA judge for an AI assistant. Answer only by calling the verdict tool.';

const VERDICT = z.object({ passed: z.boolean(), reasoning: z.string() });
type Verdict = z.output<typeof VERDICT>;

// The judge answers by calling this one tool, so structured output needs nothing beyond LlmRequest.tools.
const TURN_VERDICT = z.object({ toolCall: VERDICT.nullable(), responseQuality: VERDICT });
const TASK_VERDICT = z.object({ accuracy: VERDICT });

// Every function here samples, judges in the background, and never throws or rejects.

export function maybeJudgeTurn<Ctx>(
	rt: Runtime<Ctx>,
	input: { ctx: Ctx; chatId: Id; messageId: Id; message: string; reply: string; toolCalls: ToolCall[] },
): void {
	if (!rt.eval || Math.random() >= rt.eval.sampleRate) return;
	void judge(rt, input.ctx, input.chatId, turnPrompt(input), TURN_VERDICT).then((verdict) => {
		if (!verdict) return;
		if (input.toolCalls.length > 0 && verdict.toolCall) emit(rt, input, 'tool_call', verdict.toolCall);
		emit(rt, input, 'response_quality', verdict.responseQuality);
	});
}

// messageId is the last folded message, as the backend records it.
export function maybeJudgeSummary<Ctx>(rt: Runtime<Ctx>, input: { ctx: Ctx; chatId: Id; lastMessageId: Id; folded: string; summary: string }): void {
	if (!rt.eval || Math.random() >= rt.eval.taskSampleRate) return;
	void judge(rt, input.ctx, input.chatId, taskPrompt('Summarize a conversation, keeping every fact the assistant must remember', input.folded, input.summary), TASK_VERDICT).then(
		(verdict) => verdict && emit(rt, { ...input, messageId: input.lastMessageId }, 'summary_accuracy', verdict.accuracy),
	);
}

// A title belongs to the chat, so messageId is null.
export function maybeJudgeTitle<Ctx>(rt: Runtime<Ctx>, input: { ctx: Ctx; chatId: Id; transcript: string; title: string }): void {
	if (!rt.eval || Math.random() >= rt.eval.taskSampleRate) return;
	void judge(rt, input.ctx, input.chatId, taskPrompt('Title a conversation in exactly three words', input.transcript, input.title), TASK_VERDICT).then(
		(verdict) => verdict && emit(rt, { ...input, messageId: null }, 'chat_title', verdict.accuracy),
	);
}

function emit<Ctx>(rt: Runtime<Ctx>, ids: { ctx: Ctx; chatId: Id; messageId: Id | null }, dimension: EvalEvent['dimension'], verdict: Verdict) {
	rt.report.eval({ dimension, ...verdict, judgeModel: rt.eval!.judgeModel, chatId: ids.chatId, messageId: ids.messageId, ctx: ids.ctx });
}

// One call at temperature 0. Returns the parsed verdict, or null after reporting why.
async function judge<Ctx, T>(rt: Runtime<Ctx>, ctx: Ctx, chatId: Id, messages: LlmMessage[], schema: z.ZodType<T>): Promise<T | null> {
	const spent: CallUsage[] = [];
	try {
		const verdictTool = describeTool({ name: 'verdict', description: 'Record the verdict.', schema, run: () => null });
		const response = await callModel(rt, { messages, tools: [verdictTool], model: rt.eval!.judgeModel, temperature: 0 }, ctx, 'eval', spent);
		const parsed = schema.safeParse(response.toolCalls.find((c) => c.toolName === 'verdict')?.input);
		if (parsed.success) return parsed.data;
		rt.report.error(new Error('The judge gave no verdict'), 'eval', chatId, ctx);
		return null;
	} catch (error) {
		rt.report.error(error, 'eval', chatId, ctx);
		return null;
	} finally {
		for (const usage of spent) rt.report.usage(usage, { chatId, messageId: null }, ctx);
	}
}

export function turnPrompt(input: { message: string; reply: string; toolCalls: ToolCall[] }): LlmMessage[] {
	const tools =
		input.toolCalls.length > 0
			? JSON.stringify(input.toolCalls.map(({ toolName, input, output, error }) => ({ tool: toolName, input, output, error })))
			: 'No tools were called.';
	return [
		{ role: 'system', content: JUDGE_SYSTEM },
		{
			role: 'user',
			content:
				`User message:\n"${input.message}"\n\nTool calls made by the assistant:\n${tools}\n\nAssistant response:\n"${input.reply}"\n\n` +
				'Judge two things, each with passed and a one-sentence reasoning. toolCall: were the right tools called with the right ' +
				'arguments, and were their results used correctly? Use null when no tools were called. responseQuality: is the response ' +
				'accurate, helpful, on topic and concise?',
		},
	];
}

export function taskPrompt(task: string, input: string, output: string): LlmMessage[] {
	return [
		{ role: 'system', content: JUDGE_SYSTEM },
		{
			role: 'user',
			content:
				`Task: ${task}.\n\nInput:\n${input.slice(0, TASK_INPUT_MAX_CHARS)}\n\nOutput:\n${output}\n\n` +
				'Judge accuracy, with passed and a one-sentence reasoning: does the output do the task faithfully, with nothing invented?',
		},
	];
}
