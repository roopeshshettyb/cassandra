import { foldSummary, memorySection, readMemory } from '../memory';
import type { Stage } from '../types/hooks';
import type { PromptContext, ToolCall, TurnContext } from '../types/llm';
import type { Id } from '../types/storage';
import { detectLanguage, writeTitle } from './chat';
import type { Runtime } from './create-agent';
import { AgentError } from './errors';
import { maybeJudgeTurn } from './eval';
import { runAfterTurn, runLoop } from './loop';
import type { CallUsage } from './report';

// What a transport hands the turn. The message is already admitted. Text and cascade voice are answered by the LLM loop;
// a speech-to-speech vendor answers its own turns. The lane, memory, both saves and the tail are the same for all three.
export type TurnInput<Ctx> = {
	ctx: Ctx;
	chatId: Id;
	message: string;
	// After a title is saved, so a session can send chat_history.
	onTitle?(title: string): void;
} & (
	| {
			// Each piece of the reply as it streams. Cascade voice passes its sentence splitter, which feeds TTS.
			onText(text: string): void;
			// Barge-in or hang-up: no further model call or tool round. A tool already running finishes and is recorded,
			// and the reply is saved as it streamed so far.
			signal?: AbortSignal;
	  }
	| {
			// Called once the caller's message is saved, with the TurnContext the vendor's tools run with. Resolves with
			// what the vendor said and the tools it ran.
			answer(turn: TurnContext): Promise<Answer>;
	  }
);

// A reply as it is saved.
export interface Answer {
	text: string;
	toolCalls: ToolCall[];
}

export interface TurnOutput {
	reply: string;
	toolCalls: ToolCall[];
	// Detected from this reply, or the chat's previous language when the reply has no letters.
	languageCode: string | null;
}

interface TurnDone extends TurnOutput {
	turn: TurnContext;
	assistantId: Id;
	previousLanguage: string | null;
	previousTitle: string | null;
}

// The single runner behind invoke, connect's message event, and voice turns.
//
// The turn enters the chat's lane before its first await, so turns on a chat run in arrival order from any transport.
// The lane is held through the language write and afterTurn, so the next turn reads what this one wrote. Titles,
// summaries and evals run beside the lane and never delay a reply.
//
// Resolves once the reply is saved, or rejects with an AgentError whose text is safe to show; the cause has already gone
// to onError. Usage of every LLM call reaches onUsage either way.
export function runTurn<Ctx>(rt: Runtime<Ctx>, input: TurnInput<Ctx>): Promise<TurnOutput> {
	return rt.lanes
		.serial(`chat:${input.chatId}`, () => foreground(rt, input), (done) => tail(rt, input, done))
		.then(({ reply, toolCalls, languageCode }) => ({ reply, toolCalls, languageCode }));
}

async function foreground<Ctx>(rt: Runtime<Ctx>, input: TurnInput<Ctx>): Promise<TurnDone> {
	const { ctx, chatId } = input;
	const spent: CallUsage[] = [];
	let stage: Stage = 'storage';
	let assistantId: Id | null = null;
	try {
		const memory = await readMemory(rt, ctx, chatId);
		if (!memory.chat) throw new AgentError('chatNotFound', rt.messages.chatNotFound);
		const messageId = await rt.storage.saveMessage(chatId, { role: 'user', content: input.message, toolCalls: null }, ctx);
		const turn: TurnContext = {
			chatId,
			message: input.message,
			messageId,
			history: memory.history,
			summary: memory.summary,
			notes: memory.notes,
			language: memory.chat.language,
		};
		stage = 'answer' in input ? 'realtime' : 'llm';
		const out: Answer =
			'answer' in input
				? await input.answer(turn)
				: await runLoop(rt, { ctx, turn, system: await systemOf(rt, ctx, turn), tools: await rt.tools(ctx), onText: input.onText, spent, signal: input.signal });
		stage = 'storage';
		assistantId = await rt.storage.saveMessage(chatId, { role: 'assistant', content: out.text, toolCalls: out.toolCalls.length > 0 ? out.toolCalls : null }, ctx);
		return {
			reply: out.text,
			toolCalls: out.toolCalls,
			languageCode: detectLanguage(out.text, rt.languages) ?? memory.chat.language,
			turn,
			assistantId,
			previousLanguage: memory.chat.language,
			previousTitle: memory.chat.title,
		};
	} catch (error) {
		if (error instanceof AgentError) throw error;
		rt.report.error(error, stage, chatId, ctx);
		// The user message may already be saved with no reply after it, as today.
		throw new AgentError('messageFailed', rt.messages.messageFailed, { cause: error });
	} finally {
		for (const usage of spent) rt.report.usage(usage, { chatId, messageId: assistantId }, ctx);
	}
}

// After the reply is saved. Never throws: each step reports its own failure.
async function tail<Ctx>(rt: Runtime<Ctx>, input: TurnInput<Ctx>, done: TurnDone): Promise<void> {
	const { ctx, chatId } = input;
	maybeJudgeTurn(rt, { ctx, chatId, messageId: done.assistantId, message: input.message, reply: done.reply, toolCalls: done.toolCalls });
	if (rt.summary) rt.lanes.single(`summary:${chatId}`, () => foldSummary(rt, ctx, chatId));
	if (rt.chatHistory && done.previousTitle === null) {
		rt.lanes.single(`title:${chatId}`, async () => {
			const messages = [...done.turn.history, { role: 'user' as const, content: input.message }, { role: 'assistant' as const, content: done.reply }];
			const title = await writeTitle(rt, { ctx, chatId, messages });
			if (title) input.onTitle?.(title);
		});
	}
	if (done.languageCode !== done.previousLanguage) {
		try {
			await rt.storage.updateChat(chatId, { language: done.languageCode }, ctx);
		} catch (error) {
			rt.report.error(error, 'storage', chatId, ctx);
		}
	}
	if (rt.afterTurn) await runAfterTurn(rt, { ctx, turn: { ...done.turn, reply: done.reply }, assistantId: done.assistantId, replyCalls: done.toolCalls });
}

// The system messages: a string prompt gets the memory section after it, an array is every system message. Shared with a
// speech-to-speech call's opening instructions.
export async function systemOf<Ctx>(rt: Runtime<Ctx>, ctx: Ctx, turn: PromptContext): Promise<string[]> {
	const prompt = await rt.prompt(ctx, turn);
	return typeof prompt === 'string' ? [prompt, memorySection(turn)] : prompt;
}
