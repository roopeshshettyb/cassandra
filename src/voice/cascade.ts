// A cascade call (STT, the agent's own turn, TTS) with the reservation line's turn-taking, fillers, greeting, barge-in and
// limits. Every spoken turn goes through runTurn, the same runner as a text message.
//
// Who holds the floor is the state everything else reads. With no floor, the caller has it: accepted audio goes to the
// STT and the turn-taking rules. With a floor, the agent is speaking (a greeting, or a reply with its filler) and audio
// is dropped until the client reports playback done, the playback wait runs out, or the caller barges in.
//
// Timers, each with one owner: heardTimer (the turn-taking rules' next deadline) and a floor's playback wait, both
// cleared by close(); the call's clock belongs to callLimits. STT handlers act only while their session is the current
// one, except onUsage, which providers send on close. A floor's sends stop once it is released.
import { detectLanguage } from '../agent/chat';
import type { Runtime } from '../agent/create-agent';
import { runTurn, type TurnOutput } from '../agent/turn';
import { callLimits, type CallLimit } from '../limits';
import type { Pcm, SttSession } from '../types/speech';
import type { Id } from '../types/storage';
import type { Call, CascadeVoice, Line } from '.';
import { greetingAudio, openSpeech, readSpeech, speechKey, warmFillers, type Speech } from './speaker';
import { NOTHING_HEARD, deadline, hear, isNoise, type Heard, type HeardEvent, type TakenTurn } from './turn-taking';

interface Floor {
	speech: Speech;
	// voice_audio_end is out: only now may voice_playback_done or the playback wait give the floor back.
	drained: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

export function cascadeCall<Ctx>(rt: Runtime<Ctx>, voice: CascadeVoice<Ctx>, line: Line<Ctx>): Call {
	const { ctx, send } = line;
	const tts = voice.tts.open({ onUsage: (usage) => rt.report.speech(usage, line.chatId(), ctx) });
	const limits = callLimits(rt, { ctx, ip: line.ip, end });
	let over = false;
	let greeted = false;
	let stt: SttSession | null = null;
	let heard: Heard = NOTHING_HEARD;
	let heardTimer: ReturnType<typeof setTimeout> | undefined;
	let floor: Floor | null = null;
	// The reply's language as last detected: for a sentence with no letters, and for the filler.
	let language: string | null = null;
	// Never the same filler twice running.
	let lastFiller = -1;

	const ready = () => send('voice_ready', { bargeIn: voice.bargeIn });
	const cut = (mine: Floor) => mine.speech.signal.aborted;

	// One STT session for the whole call (Sarvam refuses connections opened soon after five others).
	function openStt(): SttSession {
		const own = (event: HeardEvent) => {
			if (s === stt) feed(event);
		};
		const s = voice.stt.open(
			{
				onTranscript: (text, isFinal) => own({ type: 'transcript', text, isFinal }),
				onEndOfSpeech: () => own({ type: 'endOfSpeech' }),
				onSpeechStart: () => own({ type: 'speechStart' }),
				onError(error) {
					if (s !== stt) return;
					rt.report.error(error, 'stt', line.chatId(), ctx);
					send('error', { code: 'voiceFailed', message: rt.messages.voiceFailed });
					stopListening();
				},
				onWarning: (error) => rt.report.error(error, 'stt', line.chatId(), ctx),
				onUsage: (usage) => rt.report.speech(usage, line.chatId(), ctx),
			},
			{ utteranceEndMs: voice.turn.quickEndMs },
		);
		return s;
	}

	function stopListening(): void {
		stt?.close();
		stt = null;
		heard = NOTHING_HEARD;
		clearTimeout(heardTimer);
	}

	// The only way into the turn-taking rules: applies the step and re-arms the one timer.
	function feed(event: HeardEvent): void {
		const now = Date.now();
		const step = hear(heard, event, now, voice.turn);
		heard = step.state;
		if (step.partial) send('voice_user_chunk', { delta: step.partial.text, isFinal: step.partial.isFinal });
		clearTimeout(heardTimer);
		const at = deadline(heard);
		heardTimer = at === null ? undefined : setTimeout(() => feed({ type: 'tick' }), at - now);
		if (step.turn) taken(step.turn);
	}

	function taken(turn: TakenTurn): void {
		// Words still arriving from before a greeting took the floor.
		if (floor) return;
		send('voice_turn_end', undefined);
		if (isNoise(turn.text, voice.turn.noiseWords)) return ready();
		void reply(turn.text, turn.speechEndedAt ?? Date.now());
	}

	// One reply, spoken; for a spoken or a typed turn.
	async function reply(text: string, speechEndedAt: number): Promise<void> {
		const mine = takeFloor();
		const takenAt = Date.now();
		if (!(await limits.takeTurn())) return;
		if (!cut(mine)) send('voice_user_message', { text });
		mine.speech.play(filler(text));
		let chatId: Id;
		try {
			chatId = await line.chat();
		} catch (error) {
			if (!cut(mine)) line.fail(error);
			return finish(mine, null);
		}
		// Run even when the caller already cut in: the loop then makes no model call, and their words are still saved.
		runTurn(rt, { ctx, chatId, message: text, onTitle: line.titled, onText: mine.speech.write, signal: mine.speech.signal }).then(
			(done) => finish(mine, done, { chatId, speechEndedAt, takenAt }),
			(error) => {
				if (!cut(mine)) line.fail(error);
				return finish(mine, null);
			},
		);
	}

	// The speech has nothing more to say. Once per floor.
	async function finish(mine: Floor, done: TurnOutput | null, timing?: { chatId: Id; speechEndedAt: number; takenAt: number }): Promise<void> {
		await mine.speech.drain();
		if (cut(mine)) return;
		send('voice_audio_end', undefined);
		if (done) {
			send('voice_text_end', { text: done.reply, toolCalls: done.toolCalls });
			language = done.languageCode ?? language;
		}
		const { firstTextAt, firstAudioAt } = mine.speech;
		if (timing && firstTextAt !== null && firstAudioAt !== null) {
			const from = timing.speechEndedAt;
			rt.report.turnEnd({ chatId: timing.chatId, ctx, finalTranscriptMs: timing.takenAt - from, firstTokenMs: firstTextAt - from, firstAudioMs: firstAudioAt - from });
		}
		mine.drained = true;
		mine.timer = setTimeout(() => {
			release();
			ready();
		}, voice.turn.playbackDoneTimeoutMs);
	}

	// Only on a chat with no messages yet: a resumed call is not greeted again. Never saved.
	async function greet(): Promise<void> {
		const phrase = (await voice.greeting?.(ctx))?.trim();
		if (!phrase) return;
		const chatId = await line.openedChat();
		if (chatId !== null && (await rt.storage.readMessages(chatId, { limit: 1 }, ctx)).length > 0) return;
		if (over || floor) return;
		const mine = takeFloor();
		mine.speech.play(greetingAudio(rt, tts, phrase, ctx));
		await finish(mine, { reply: phrase, toolCalls: [], languageCode: null });
	}

	// A cached filler in the caller's language (their words' script, else the reply's), or null. A miss warms the
	// language for next time.
	function filler(text: string): Promise<Pcm | null> {
		const lang = detectLanguage(text, rt.languages) ?? language;
		if (lang === null || !voice.fillers[lang]?.length) return Promise.resolve(null);
		const phrases = voice.fillers[lang];
		let i = Math.floor(Math.random() * phrases.length);
		if (phrases.length > 1 && i === lastFiller) i = (i + 1) % phrases.length;
		lastFiller = i;
		return readSpeech(rt, speechKey(lang, phrases[i]), ctx).then((pcm) => pcm ?? (warmFillers(rt, voice, lang, ctx), null));
	}

	// The agent takes the floor. Each sentence is spoken in its own script's language, else the reply's last.
	function takeFloor(): Floor {
		const speech = openSpeech({
			tts,
			send,
			sentenceEnd: voice.sentenceEnd,
			language: (sentence) => (language = detectLanguage(sentence, rt.languages) ?? language),
			onError: (error) => rt.report.error(error, 'tts', line.chatId(), ctx),
		});
		floor = { speech, drained: false };
		return floor;
	}

	// The only way the floor goes back to the caller: stops the speech, the reply's model loop and its playback wait.
	function release(): void {
		if (!floor) return;
		clearTimeout(floor.timer);
		floor.speech.cut();
		floor = null;
	}

	function end(code: CallLimit): void {
		if (over) return;
		send('error', { code, message: rt.messages[code] });
		send('voice_call_ended', undefined);
		close();
	}

	// Turns in flight still save.
	function close(): void {
		if (over) return;
		over = true;
		stopListening();
		release();
		tts.close();
		limits.release();
	}

	return {
		// Opens the STT before the client has the mic, so it connects during the permission prompt.
		start() {
			if (over) return;
			stt ??= openStt();
			if (greeted) return;
			greeted = true;
			greet().catch((error) => rt.report.error(error, 'storage', line.chatId(), ctx));
		},
		audio(pcm) {
			if (over || floor || !stt || !limits.audio(pcm.length)) return;
			stt.write(pcm);
			feed({ type: 'audio' });
		},
		text(message) {
			if (over || floor) return;
			// A half-heard utterance cannot also be answered.
			heard = { ...NOTHING_HEARD, done: true };
			clearTimeout(heardTimer);
			send('voice_turn_end', undefined);
			void reply(message, Date.now());
		},
		// Always acknowledged. The preroll chunks the client sends next arrive after this, so they are accepted.
		interrupt() {
			if (over) return;
			release();
			stt ??= openStt();
			send('voice_interrupted', undefined);
		},
		played() {
			if (!floor?.drained) return;
			release();
			ready();
		},
		// A reply already in flight goes on.
		stop() {
			if (over) return;
			stopListening();
			ready();
		},
		close,
	};
}
