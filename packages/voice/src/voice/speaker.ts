// How the agent speaks in a cascade call: one stretch of speech at a time (a greeting, or a reply with its filler), cut
// into sentences and spoken in order on the call's TTS session, all of it stopped at once by cut(). Also the cache of
// phrase audio (greeting, fillers).
import type { Runtime } from '../agent/create-agent';
import { SPEECH_CACHE_NO_LANGUAGE, SPEECH_CACHE_PREFIX } from '../constants/voice';
import type { Pcm, TtsSession } from '../types/speech';
import type { CascadeVoice, Send } from '.';

// Where a streamed reply is cut for TTS. An ASCII terminator ends a sentence only when whitespace follows, so "10.5
// lakh" stays whole; any other ends it on its own.
export function sentenceBoundary(terminators: readonly string[]): RegExp {
	const escape = (chars: readonly string[]) => chars.join('').replace(/[.^$*+?()[\]{}|\\-]/g, '\\$&');
	const ascii = terminators.filter((t) => t.charCodeAt(0) < 128);
	const other = terminators.filter((t) => t.charCodeAt(0) >= 128);
	return new RegExp(`[${escape(ascii)}]\\s+|[${escape(other)}]\\s*`, 'g');
}

// The backend's splitSentences: the complete sentences in buffer, trimmed, and the unfinished rest to keep.
export function splitSentences(buffer: string, boundary: RegExp): { parts: string[]; rest: string } {
	const parts: string[] = [];
	let from = 0;
	for (const match of buffer.matchAll(boundary)) {
		const sentence = buffer.slice(from, match.index + 1).trim();
		if (sentence) parts.push(sentence);
		from = match.index + match[0].length;
	}
	return { parts, rest: buffer.slice(from) };
}

export interface Speech {
	// Aborted by cut(). The same signal stops the TTS utterance and the reply's model loop.
	readonly signal: AbortSignal;
	// When the reply's first text and first spoken audio went out, for onTurnEnd. Filler audio does not count.
	firstTextAt: number | null;
	firstAudioAt: number | null;
	// Ready-made audio (greeting, filler), queued in order with everything else.
	play(audio: Promise<Pcm | null>): void;
	// The reply as it streams: each finished sentence goes out as voice_text_chunk at once, then is spoken in turn.
	write(text: string): void;
	// Speaks the unfinished tail, which clients read from voice_text_end, then resolves once everything queued is done.
	drain(): Promise<void>;
	cut(): void;
}

export function openSpeech(input: {
	tts: TtsSession;
	send: Send;
	sentenceEnd: RegExp;
	// The TTS language for one sentence.
	language(sentence: string): string | null;
	// A sentence the vendor failed on: the queue goes on with the next one.
	onError(error: unknown): void;
}): Speech {
	const controller = new AbortController();
	const { signal } = controller;
	let queue = Promise.resolve();
	let buffer = '';
	const sendAudio = (pcm: Pcm) => {
		if (!signal.aborted) input.send('voice_audio_chunk', { delta: pcm.toString('base64') });
	};
	// One utterance at a time on the session, as its contract asks.
	const enqueue = (step: () => Promise<void>) => {
		queue = queue.then(() => (signal.aborted ? undefined : step())).catch((error) => (signal.aborted ? undefined : input.onError(error)));
	};
	const speak = (sentence: string) =>
		enqueue(() =>
			input.tts.speak(sentence, {
				language: input.language(sentence),
				signal,
				onAudio: (pcm) => {
					speech.firstAudioAt ??= Date.now();
					sendAudio(pcm);
				},
			}),
		);
	const speech: Speech = {
		signal,
		firstTextAt: null,
		firstAudioAt: null,
		play: (audio) => enqueue(async () => {
			const pcm = await audio;
			if (pcm) sendAudio(pcm);
		}),
		write(text) {
			if (signal.aborted || !text) return;
			speech.firstTextAt ??= Date.now();
			const { parts, rest } = splitSentences(buffer + text, input.sentenceEnd);
			buffer = rest;
			for (const part of parts) {
				input.send('voice_text_chunk', { delta: part });
				speak(part);
			}
		},
		drain() {
			const tail = buffer.trim();
			buffer = '';
			if (tail) speak(tail);
			return queue;
		},
		cut: () => controller.abort(),
	};
	return speech;
}

export const speechKey = (language: string | null, phrase: string) => `${SPEECH_CACHE_PREFIX}${language ?? SPEECH_CACHE_NO_LANGUAGE}:${phrase}`;

// null when missing, or when the read fails: phrase audio is never worth failing a turn.
export async function readSpeech<Ctx>(rt: Runtime<Ctx>, key: string, ctx: Ctx): Promise<Pcm | null> {
	try {
		const value = await rt.storage.readCache(key);
		return value ? Buffer.from(value, 'base64') : null;
	} catch (error) {
		rt.report.error(error, 'storage', null, ctx);
		return null;
	}
}

// The greeting from cache, or synthesized on the call's own session while the caller waits, then cached.
export async function greetingAudio<Ctx>(rt: Runtime<Ctx>, tts: TtsSession, phrase: string, ctx: Ctx): Promise<Pcm | null> {
	const key = speechKey(null, phrase);
	return (await readSpeech(rt, key, ctx)) ?? cacheSpeech(rt, tts, key, phrase, null, ctx);
}

// A filler missed the cache: that language's missing phrases are synthesized in the background on a TTS session of their
// own, so the call's stays free for the reply. This turn plays no filler; the next one in the language does.
export function warmFillers<Ctx>(rt: Runtime<Ctx>, voice: CascadeVoice<Ctx>, language: string, ctx: Ctx): void {
	rt.lanes.single(`speech-warm:${language}`, async () => {
		const tts = voice.tts.open({ onUsage: (usage) => rt.report.speech(usage, null, ctx) });
		try {
			for (const phrase of voice.fillers[language]) {
				const key = speechKey(language, phrase);
				if (!(await readSpeech(rt, key, ctx))) await cacheSpeech(rt, tts, key, phrase, language, ctx);
			}
		} finally {
			tts.close();
		}
	});
}

// Speaks a phrase whole and caches it with no expiry. null when the vendor failed or said nothing.
async function cacheSpeech<Ctx>(rt: Runtime<Ctx>, tts: TtsSession, key: string, phrase: string, language: string | null, ctx: Ctx): Promise<Pcm | null> {
	const chunks: Pcm[] = [];
	try {
		await tts.speak(phrase, { language, onAudio: (chunk) => void chunks.push(chunk) });
	} catch (error) {
		rt.report.error(error, 'tts', null, ctx);
		return null;
	}
	const pcm = Buffer.concat(chunks);
	if (pcm.length === 0) return null;
	try {
		await rt.storage.saveCache(key, pcm.toString('base64'), null);
	} catch (error) {
		rt.report.error(error, 'storage', null, ctx);
	}
	return pcm;
}
