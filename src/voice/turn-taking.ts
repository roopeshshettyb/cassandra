// When the caller's turn is over: the reservation line's tuned rules as one pure function. Time comes in as `now`, and
// the line's three timers (the late-final wait, the unfinished hold, the audio fallback) are deadlines in the state, so a
// cascade call needs one timer, armed for deadline(state), and the rules are tested as a table.
import { SPOKEN_DIGITS } from '../constants/voice';
import type { TurnOptions } from '../types/config';

// What has been heard of the caller's current turn.
export interface Heard {
	finals: string[];
	// The newest interim transcript, whole. Answered only when no final came.
	interim: string;
	// The newest transcript was final and the caller has not started talking since, so end of speech need not wait.
	newestIsFinal: boolean;
	// Taken: transcripts are ignored until the next audio chunk starts a fresh turn on the same STT session.
	done: boolean;
	speechEndedAt: number | null;
	// Deadlines in ms, null when not armed. End of speech came before the corrected final transcript.
	finalDueAt: number | null;
	// The words trail off ("my number is nine eight two"): the turn is held open.
	holdUntil: number | null;
	// Audio stopped arriving (a backgrounded tab, a stall): what was heard is answered.
	fallbackAt: number | null;
}

export const NOTHING_HEARD: Heard = {
	finals: [],
	interim: '',
	newestIsFinal: false,
	done: false,
	speechEndedAt: null,
	finalDueAt: null,
	holdUntil: null,
	fallbackAt: null,
};

export type HeardEvent =
	| { type: 'audio' }
	| { type: 'transcript'; text: string; isFinal: boolean }
	| { type: 'speechStart' }
	| { type: 'endOfSpeech' }
	| { type: 'tick' };

// text may be '': nothing was heard by the time the hold ran out, which the call answers with voice_ready.
export interface TakenTurn {
	text: string;
	speechEndedAt: number | null;
}

export interface Step {
	state: Heard;
	// For voice_user_chunk: every transcript while the turn is open, exactly as the STT sent it.
	partial: { text: string; isFinal: boolean } | null;
	turn: TakenTurn | null;
}

// The gateway's rules, with one deliberate change: when the final is already in at end of speech, the turn settles at
// once instead of waiting finalTranscriptGraceMs. OpenAI and Deepgram STT send the final before end of speech, so on
// them every turn paid the whole wait; Sarvam sends it after, so on Sarvam nothing changes.
export function hear(state: Heard, event: HeardEvent, now: number, rules: TurnOptions): Step {
	const s = { ...state };
	const step = (partial: Step['partial'] = null): Step => ({ state: s, partial, turn: null });
	if (event.type === 'audio') {
		const fallbackAt = now + rules.utteranceEndMs + rules.fallbackGraceMs;
		return { state: { ...(s.done ? NOTHING_HEARD : s), fallbackAt }, partial: null, turn: null };
	}
	if (s.done) return step();
	switch (event.type) {
		case 'transcript': {
			const text = event.text.trim();
			if (text && event.isFinal) {
				s.finals = [...s.finals, text];
				s.newestIsFinal = true;
			} else if (text) {
				s.interim = text;
				s.newestIsFinal = false;
				s.holdUntil = null;
			}
			const partial = { text: event.text, isFinal: event.isFinal };
			// The corrected transcript that was owed: answer it, not the half sentence before it.
			return event.isFinal && s.finalDueAt !== null ? settle(s, now, rules, partial) : step(partial);
		}
		case 'speechStart':
			s.holdUntil = null;
			s.newestIsFinal = false;
			return step();
		case 'endOfSpeech':
			if (s.finalDueAt !== null) return step();
			s.speechEndedAt = now;
			if (s.newestIsFinal) return settle(s, now, rules, null);
			s.finalDueAt = now + rules.finalTranscriptGraceMs;
			return step();
		case 'tick':
			if (s.finalDueAt !== null && s.finalDueAt <= now) return settle(s, now, rules, null);
			if (s.holdUntil !== null && s.holdUntil <= now) return take(s, null);
			if (s.fallbackAt !== null && s.fallbackAt <= now) {
				s.fallbackAt = null;
				if (heardSoFar(s)) return take(s, null);
			}
			return step();
	}
}

// The next moment hear() must be fed a tick, or null when nothing is armed.
export function deadline(state: Heard): number | null {
	const armed = [state.finalDueAt, state.holdUntil, state.fallbackAt].filter((at): at is number => at !== null);
	return armed.length > 0 ? Math.min(...armed) : null;
}

function settle(s: Heard, now: number, rules: TurnOptions, partial: Step['partial']): Step {
	s.finalDueAt = null;
	if (looksFinished(heardSoFar(s), rules)) return take(s, partial);
	s.holdUntil = now + rules.unfinishedHoldMs;
	return { state: s, partial, turn: null };
}

function take(s: Heard, partial: Step['partial']): Step {
	const turn = { text: heardSoFar(s), speechEndedAt: s.speechEndedAt };
	return { state: { ...s, done: true, finalDueAt: null, holdUntil: null, fallbackAt: null }, partial, turn };
}

const heardSoFar = (s: Heard) => s.finals.join(' ') || s.interim;

// The gateway's looksFinished, word for word. Length is no sign of an unfinished turn (measured).
export function looksFinished(text: string, rules: Pick<TurnOptions, 'affirmationWords' | 'danglingWords' | 'partialNumberDigits'>): boolean {
	const words = tokens(text);
	if (words.length === 0) return false;
	if (words.every((word) => rules.affirmationWords.includes(word))) return true;
	let digits = '';
	for (let i = words.length - 1; i >= 0 && /^\d+$/.test(SPOKEN_DIGITS[words[i]] ?? words[i]); i -= 1) digits = (SPOKEN_DIGITS[words[i]] ?? words[i]) + digits;
	const halfANumber = digits.length >= rules.partialNumberDigits.min && digits.length < rules.partialNumberDigits.full;
	const spelling = words.length > 1 && words.slice(-2).every((word) => word.length === 1);
	return !rules.danglingWords.includes(words[words.length - 1]) && !halfANumber && !spelling;
}

// Nothing but noise ("um", "a", "so"), or nothing at all: no reply, no cost, no turn counted. The gateway's noise check
// also dropped combining marks and apostrophes; on the default list both answer the same, and keeping marks lets an
// app list Indic noise words.
export function isNoise(text: string, noiseWords: readonly string[]): boolean {
	return tokens(text).every((word) => noiseWords.includes(word));
}

function tokens(text: string): string[] {
	return text.toLowerCase().replace(/’/g, "'").replace(/[^\p{L}\p{M}\p{N}'\s]/gu, ' ').split(/\s+/).filter(Boolean);
}
