import { SENTENCE_TERMINATORS, TURN_DEFAULTS } from '../../src/constants/voice';
import { sentenceBoundary, splitSentences } from '../../src/voice/speaker';
import { NOTHING_HEARD, deadline, hear, isNoise, looksFinished, type HeardEvent } from '../../src/voice/turn-taking';

// The reservation line's turn-taking as timed scripts, with no sockets and no timers: every deadline that falls before
// the next row fires between rows, exactly as the cascade call's one timer fires it.
const audio: HeardEvent = { type: 'audio' };
const eos: HeardEvent = { type: 'endOfSpeech' };
const speech: HeardEvent = { type: 'speechStart' };
const interim = (text: string): HeardEvent => ({ type: 'transcript', text, isFinal: false });
const final = (text: string): HeardEvent => ({ type: 'transcript', text, isFinal: true });

function play(script: [number, HeardEvent][], until = 10_000) {
	let state = NOTHING_HEARD;
	const turns: { at: number; text: string }[] = [];
	const apply = (now: number, event: HeardEvent) => {
		const step = hear(state, event, now, TURN_DEFAULTS);
		state = step.state;
		if (step.turn) turns.push({ at: now, text: step.turn.text });
	};
	const advance = (to: number) => {
		for (let at = deadline(state); at !== null && at <= to; at = deadline(state)) apply(at, { type: 'tick' });
	};
	for (const [at, event] of script) {
		advance(at);
		apply(at, event);
	}
	advance(until);
	return turns;
}

// Defaults: final grace 1500, hold 700, fallback 1000 + 2000 after the last chunk.
test.each<[string, [number, HeardEvent][], { at: number; text: string }[]]>([
	['Sarvam order: end of speech, then the late final, answered when the final lands', [[0, audio], [200, interim('book a room')], [1000, eos], [1120, final('Book a room for two.')]], [{ at: 1120, text: 'Book a room for two.' }]],
	['the final never comes: the interim is answered when the grace runs out', [[0, audio], [200, interim('book a room')], [1000, eos]], [{ at: 2500, text: 'book a room' }]],
	['OpenAI and Deepgram order: the final before end of speech ends the turn with no wait', [[0, audio], [900, final('yes')], [900, eos]], [{ at: 900, text: 'yes' }]],
	['half a phone number holds the turn open', [[0, audio], [900, final('my number is nine eight two')], [900, eos]], [{ at: 1600, text: 'my number is nine eight two' }]],
	['talking again cancels the hold, and the whole number then ends the turn at once', [[0, audio], [900, final('my number is nine eight two')], [900, eos], [1300, speech], [1300, audio], [2100, final('one two three four five six seven')], [2100, eos]], [{ at: 2100, text: 'my number is nine eight two one two three four five six seven' }]],
	['talking again after a final waits for the new final, in Sarvam order', [[0, audio], [800, eos], [900, final('my name is')], [1200, speech], [1200, audio], [1800, eos], [1900, final('Ravi')]], [{ at: 1900, text: 'my name is Ravi' }]],
	['a new final alone does not cancel the hold', [[0, audio], [900, final('my name is')], [900, eos], [1200, final('Ravi')]], [{ at: 1600, text: 'my name is Ravi' }]],
	['affirmations end the turn however long', [[0, audio], [800, final('yes that is all correct')], [800, eos]], [{ at: 800, text: 'yes that is all correct' }]],
	['a dangling last word holds', [[0, audio], [800, final('नाम मेरा')], [800, eos]], [{ at: 1500, text: 'नाम मेरा' }]],
	['spelling holds', [[0, audio], [800, final('it is s h')], [800, eos]], [{ at: 1500, text: 'it is s h' }]],
	['audio stops arriving: the fallback answers what was heard', [[0, audio], [300, interim('hello')]], [{ at: 3000, text: 'hello' }]],
	['the fallback answers nothing when nothing was heard', [[0, audio]], []],
	['end of speech over silence: a hold, then an empty turn', [[0, audio], [500, eos]], [{ at: 2700, text: '' }]],
	['every chunk pushes the fallback back', [[0, audio], [300, interim('hello')], [2900, audio]], [{ at: 5900, text: 'hello' }]],
	['after a turn, transcripts are ignored until the next chunk starts a fresh one', [[0, audio], [800, final('yes')], [800, eos], [900, final('late')], [5000, audio], [5300, final('no')], [5300, eos]], [{ at: 800, text: 'yes' }, { at: 5300, text: 'no' }]],
])('%s', (_, script, turns) => {
	expect(play(script)).toEqual(turns);
});

test('partials are every transcript of an open turn, untrimmed, and none once it is taken', () => {
	const open = hear(NOTHING_HEARD, audio, 0, TURN_DEFAULTS).state;
	const first = hear(open, interim(' book '), 100, TURN_DEFAULTS);
	expect(first.partial).toEqual({ text: ' book ', isFinal: false });
	const taken = hear(hear(first.state, final('yes'), 200, TURN_DEFAULTS).state, eos, 200, TURN_DEFAULTS);
	expect(taken.turn).toEqual({ text: 'yes', speechEndedAt: 200 });
	expect(hear(taken.state, final('late'), 300, TURN_DEFAULTS).partial).toBeNull();
});

test.each([
	['yes that is all correct', true],
	['हाँ जी', true],
	['my number is nine eight two', false],
	['nine eight two one two three four five six seven', true],
	['nine eight double two', true],
	// The gateway's rule, quirk included: 'double' is not a digit, so nothing trails and the turn is finished.
	['nine eight two double', true],
	['it is s h', false],
	['book a room for', false],
	['', false],
])('looksFinished(%j) is %s', (text, finished) => {
	expect(looksFinished(text, TURN_DEFAULTS)).toBe(finished);
});

test.each([
	['um uh', true],
	['So, the…', true],
	['', true],
	['yes', false],
	['two', false],
])('isNoise(%j) is %s', (text, noise) => {
	expect(isNoise(text, TURN_DEFAULTS.noiseWords)).toBe(noise);
});

test.each<[string, string[], string]>([
	['Sure. Your room is booked! ', ['Sure.', 'Your room is booked!'], ''],
	['It costs ₹3.5 lakh. And', ['It costs ₹3.5 lakh.'], 'And'],
	['ठीक है।आपका कमरा', ['ठीक है।'], 'आपका कमरा'],
	// Tool rounds join with no space, so these are spoken whole, as today.
	['Let me check.Your room', [], 'Let me check.Your room'],
])('splitSentences(%j)', (buffer, parts, rest) => {
	expect(splitSentences(buffer, sentenceBoundary(SENTENCE_TERMINATORS))).toEqual({ parts, rest });
});
