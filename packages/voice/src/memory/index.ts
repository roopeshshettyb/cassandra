import type { Runtime } from '../agent/create-agent';
import { maybeJudgeSummary } from '../agent/eval';
import { callModel } from '../agent/loop';
import type { CallUsage } from '../agent/report';
import type { TurnContext } from '../types/llm';
import type { Chat, Id, Message, Note } from '../types/storage';

// Raw note revisions read per turn, before keeping the newest per subject. The backend's SCRATCHPAD_NOTE_LIMIT.
const NOTES_LIMIT = 50;
const SUMMARY_TEMPERATURE = 0.2;

// What a turn reads before it saves anything, so history never contains the current message.
export interface Memory {
	chat: Chat | null;
	history: Message[];
	summary: string | null;
	notes: Note[];
}

// chat is null when ctx may not see chatId; the caller refuses the turn then.
export async function readMemory<Ctx>(rt: Runtime<Ctx>, ctx: Ctx, chatId: Id): Promise<Memory> {
	const [chat, history, summary, notes] = await Promise.all([
		rt.storage.readChat(chatId, ctx),
		rt.historyLimit > 0 ? rt.storage.readMessages(chatId, { limit: rt.historyLimit }, ctx) : [],
		rt.summary ? rt.storage.readSummary(chatId, ctx) : null,
		rt.storage.readNotes(chatId, NOTES_LIMIT, ctx),
	]);
	return { chat, history, summary: summary?.summary ?? null, notes: currentNotes(notes) };
}

// The newest content per subject, at the position the subject first appeared, as the backend's currentNotesByChatId.
export function currentNotes(revisions: readonly Note[]): Note[] {
	const bySubject = new Map<string, Note>();
	const unsubjected: Note[] = [];
	for (const note of revisions) {
		if (note.subject === '') unsubjected.push(note);
		else bySubject.set(note.subject, note);
	}
	return [...bySubject.values(), ...unsubjected];
}

// The backend's MessageFormatter: `User: …` or `Assistant: …`, one `[Tool: …]` line per tool call, a blank line between.
export function formatMessages(messages: readonly Pick<Message, 'role' | 'content' | 'toolCalls'>[]): string {
	return messages
		.map((m) => {
			const tools = (m.toolCalls ?? []).map(
				(c) =>
					`[Tool: ${c.toolName}] Input: ${JSON.stringify(c.input)}` +
					(c.output !== undefined ? ` Output: ${JSON.stringify(c.output)}` : '') +
					(c.error ? ` Error: ${c.error}` : ''),
			);
			return [`${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`, ...tools].join('\n');
		})
		.join('\n\n');
}

// The system message a string prompt gets after it: the concierge's context block, summary first.
export function memorySection(turn: Pick<TurnContext, 'summary' | 'history'>): string {
	const parts = [
		turn.summary ? `[Conversation summary]\n${turn.summary}` : '',
		turn.history.length > 0 ? `[Recent messages]\n${formatMessages(turn.history)}` : '',
	].filter(Boolean);
	return `This is the context of the conversation so far: ${parts.join('\n\n---\n\n') || '(No messages yet)'}`;
}

// shortcut: four characters per token, the backend's own fallback, so no tokenizer dependency. It undercounts Indic
// text, so those chats summarize later; switch to a real tokenizer if summaries lag on long Indic chats.
export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

export function summaryPrompt(instructions: string, existing: string | null, folded: string): string {
	return `${instructions}\n\n${existing ? `Existing summary:\n${existing}\n\n---\n\n` : ''}New messages to incorporate:\n${folded}`;
}

// Folds every unsummarized message older than the newest historyLimit into the rolling summary, once the summary plus
// those messages reach triggerTokens. Runs single-flight per chat, outside the lane. Never throws.
export async function foldSummary<Ctx>(rt: Runtime<Ctx>, ctx: Ctx, chatId: Id): Promise<void> {
	const settings = rt.summary!;
	const spent: CallUsage[] = [];
	try {
		const existing = await rt.storage.readSummary(chatId, ctx);
		const unsummarized = await rt.storage.readMessages(chatId, { afterId: existing?.lastMessageId ?? null }, ctx);
		if (unsummarized.length <= rt.historyLimit) return;
		if (estimateTokens((existing?.summary ?? '') + formatMessages(unsummarized)) < settings.triggerTokens) return;
		// shortcut: the first summary of a long chat folds it all in one call, as the backend does; cap the fold per pass
		// if summaries are turned on for chats with thousands of messages.
		const toFold = unsummarized.slice(0, unsummarized.length - rt.historyLimit);
		const folded = formatMessages(toFold);
		const response = await callModel(
			rt,
			{ messages: [{ role: 'user', content: summaryPrompt(settings.instructions, existing?.summary ?? null, folded) }], model: settings.model, temperature: SUMMARY_TEMPERATURE },
			ctx,
			'summary',
			spent,
		);
		const summary = response.text.trim();
		if (!summary) return;
		const lastMessageId = toFold[toFold.length - 1].id;
		await rt.storage.saveSummary(chatId, { summary, lastMessageId }, ctx);
		maybeJudgeSummary(rt, { ctx, chatId, lastMessageId, folded, summary });
	} catch (error) {
		rt.report.error(error, 'summary', chatId, ctx);
	} finally {
		for (const usage of spent) rt.report.usage(usage, { chatId, messageId: null }, ctx);
	}
}
