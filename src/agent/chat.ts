import type { Id, Message } from '../types/storage';
import type { Runtime } from './create-agent';
import { maybeJudgeTitle } from './eval';
import { callModel } from './loop';
import type { CallUsage } from './report';

// Checked in this order. Latin is last, so a Kannada reply that quotes an English word is still Kannada. A language
// not listed here cannot be detected, so createAgent refuses it.
export const LANGUAGE_SCRIPTS: Record<string, RegExp> = {
	hi: /[ऀ-ॿ]/,
	kn: /[ಀ-೿]/,
	ta: /[஀-௿]/,
	te: /[ఀ-౿]/,
	en: /[A-Za-z]/,
};

// The first script in LANGUAGE_SCRIPTS order that appears anywhere in the reply, among the agent's languages. null
// (keep the previous one) for a reply with no letters, such as a phone number.
// shortcut: script, not language, so a Hindi reply quoting a Kannada name can read as Kannada; switch to a
// majority-of-letters count if a mis-stored language shows up in practice.
export function detectLanguage(reply: string, languages: readonly string[]): string | null {
	for (const [language, script] of Object.entries(LANGUAGE_SCRIPTS)) {
		if (languages.includes(language) && script.test(reply)) return language;
	}
	return null;
}

const TITLE_PROMPT = 'Generate a conversation title in exactly three words. Return only the three words.';
const TITLE_WINDOW = 8;

// Three title-cased words, or null when the model did not give three. Letters, combining marks and digits of any script
// survive, so a Hindi title keeps its vowel signs (\p{M}).
export function cleanTitle(raw: string): string | null {
	const words = raw.replace(/[^\p{L}\p{M}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 3);
	if (words.length < 3) return null;
	return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

export function titleTranscript(messages: readonly Pick<Message, 'role' | 'content'>[]): string {
	return messages
		.slice(-TITLE_WINDOW)
		.filter((m) => m.content.trim() !== '')
		.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}\n`)
		.join('');
}

// Titles a chat that has none, from the turn just finished. Runs single-flight per chat beside the lane. Returns the
// saved title, or null. Never throws.
export async function writeTitle<Ctx>(rt: Runtime<Ctx>, input: { ctx: Ctx; chatId: Id; messages: Pick<Message, 'role' | 'content'>[] }): Promise<string | null> {
	const { ctx, chatId } = input;
	const spent: CallUsage[] = [];
	try {
		if ((await rt.storage.readChat(chatId, ctx))?.title) return null;
		const transcript = titleTranscript(input.messages);
		const response = await callModel(
			rt,
			{ messages: [{ role: 'system', content: TITLE_PROMPT }, { role: 'user', content: transcript }], temperature: 0 },
			ctx,
			'title',
			spent,
		);
		const title = cleanTitle(response.text);
		if (!title) return null;
		await rt.storage.updateChat(chatId, { title }, ctx);
		maybeJudgeTitle(rt, { ctx, chatId, transcript, title });
		return title;
	} catch (error) {
		rt.report.error(error, 'title', chatId, ctx);
		return null;
	} finally {
		for (const usage of spent) rt.report.usage(usage, { chatId, messageId: null }, ctx);
	}
}
