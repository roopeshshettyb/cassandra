// Every voice default: the reservation line's values (backend constants.service.ts, private.RESERVATION_VOICE and
// private.RESERVATION), most of them measured on live calls.
import type { BargeInOptions, TurnOptions } from '../types/config';

export const TURN_DEFAULTS: TurnOptions = {
	utteranceEndMs: 1000,
	quickEndMs: 500,
	unfinishedHoldMs: 700,
	finalTranscriptGraceMs: 1500,
	fallbackGraceMs: 2000,
	playbackDoneTimeoutMs: 20000,
	affirmationWords: [
		'yes', 'yeah', 'yep', 'yup', 'ya', 'no', 'nope', 'ok', 'okay', 'sure', 'correct', 'right', 'exactly', 'perfect',
		'fine', 'good', 'great', 'alright', 'that', "that's", 'thats', 'is', 'it', "it's", 'all', 'absolutely', 'please',
		'thanks', 'thank', 'you', 'हाँ', 'हां', 'जी', 'नहीं', 'सही', 'है', 'ठीक', 'बिल्कुल', 'ಹೌದು', 'ಸರಿ', 'ಇಲ್ಲ',
		'ஆமாம்', 'சரி', 'இல்லை', 'అవును', 'సరే', 'సరి', 'లేదు',
	],
	danglingWords: [
		'and', 'or', 'but', 'so', 'the', 'a', 'an', 'my', 'our', 'is', 'are', 'to', 'at', 'for', 'from', 'of', 'with',
		'in', 'on', 'um', 'uh', 'er', 'hmm', 'like', 'dot', 'number', 'phone', 'email', 'name', 'then', 'till', 'until',
		'और', 'या', 'लेकिन', 'तो', 'मेरा', 'मेरी', 'मेरे', 'का', 'की', 'के', 'से', 'नाम', 'नंबर', 'ईमेल',
		'ನನ್ನ', 'ಹೆಸರು', 'ನಂಬರ್', 'என்', 'பெயர்', 'நம்பர்', 'నా', 'పేరు', 'నంబర్',
	],
	noiseWords: ['a', 'i', 'uh', 'um', 'umm', 'hmm', 'mm', 'ah', 'eh', 'so', 'the', 'and', 'oh'],
	partialNumberDigits: { min: 3, full: 10 },
};

export const BARGE_IN_DEFAULTS: BargeInOptions = { rms: 0.03, frames: 3, prerollFrames: 6 };

export const FILLER_DEFAULTS: Record<string, string[]> = {
	en: ['Okay…', 'Sure…', 'Got it…', 'Mm-hmm…', 'Alright…'],
	hi: ['अच्छा…', 'जी…', 'हाँ जी…', 'ठीक है…', 'एक सेकंड…'],
	kn: ['ಸರಿ…', 'ಆಯ್ತು…'],
	ta: ['சரி…', 'ஆமாங்க…'],
	te: ['సరే…', 'అలాగే…'],
};

// LLM.SENTENCE_TERMINATORS_LATIN, then _OTHER. The ASCII ones end a sentence only when whitespace follows.
export const SENTENCE_TERMINATORS: string[] = ['.', '!', '?', '।', '॥', '۔', '。', '！', '？'];

// Number words in the five languages, for the half-a-phone-number rule. 'double' and 'triple' are not digits, so they
// break a run, as they do on the line today.
// shortcut: fixed, not an option; a sixth language gets its number words here when it gets its word lists.
export const SPOKEN_DIGITS: Record<string, string> = {
	zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', double: 'x2', triple: 'x3',
	शून्य: '0', जीरो: '0', एक: '1', दो: '2', तीन: '3', चार: '4', पाँच: '5', पांच: '5', छह: '6', छः: '6', छे: '6', सात: '7', आठ: '8', नौ: '9', डबल: 'x2', ट्रिपल: 'x3',
	ಸೊನ್ನೆ: '0', ಶೂನ್ಯ: '0', ಜೀರೋ: '0', ಒಂದು: '1', ಎರಡು: '2', ಮೂರು: '3', ನಾಲ್ಕು: '4', ಐದು: '5', ಆರು: '6', ಏಳು: '7', ಎಂಟು: '8', ಒಂಬತ್ತು: '9', ಒಂಭತ್ತು: '9', ಡಬಲ್: 'x2', ಟ್ರಿಪಲ್: 'x3',
	பூஜ்ஜியம்: '0', பூஜ்யம்: '0', ஜீரோ: '0', சைபர்: '0', ஒன்று: '1', ஒண்ணு: '1', இரண்டு: '2', ரெண்டு: '2', மூன்று: '3', மூணு: '3', நான்கு: '4', நாலு: '4', ஐந்து: '5', அஞ்சு: '5', ஆறு: '6', ஏழு: '7', எட்டு: '8', ஒன்பது: '9', டபுள்: 'x2', ட்ரிபிள்: 'x3',
	సున్నా: '0', జీరో: '0', ఒకటి: '1', రెండు: '2', మూడు: '3', నాలుగు: '4', ఐదు: '5', ఆరు: '6', ఏడు: '7', ఎనిమిది: '8', తొమ్మిది: '9', డబుల్: 'x2', ట్రిపుల్: 'x3',
};

// 24 kHz mono 16-bit PCM, the only audio on the wire in v1.
export const PCM_BYTES_PER_SECOND = 48000;

// Greeting and filler audio in storage's cache: `${prefix}${language}:${phrase}`, base64 PCM, no expiry.
export const SPEECH_CACHE_PREFIX = 'numa-ai:speech:';
// The language part of the key for a phrase with no language, such as the greeting.
export const SPEECH_CACHE_NO_LANGUAGE = 'auto';
