import type { Pcm, SpeechUsage, TtsHandlers, TtsSession } from '../types/speech';

export const asError = (err: any): Error => (err instanceof Error ? err : new Error(err?.message ?? String(err)));

/**
 * The app's on* callbacks, each wrapped so a throw or a rejected promise cannot crash the process:
 * it goes to onWarning instead, and a throwing onWarning is dropped.
 */
export function guard<T extends object>(handlers: T): T {
	const callbacks: any = handlers;
	const warn = (err: unknown) => {
		try {
			const result = callbacks.onWarning?.(asError(err));
			if (typeof result?.then === 'function') result.then(undefined, () => undefined);
		} catch {
			// nowhere left to report it
		}
	};
	const out: Record<string, unknown> = { ...(handlers as Record<string, unknown>) };
	for (const [key, value] of Object.entries(handlers)) {
		if (!key.startsWith('on') || typeof value !== 'function') continue;
		const report = key === 'onWarning' ? () => undefined : warn;
		out[key] = (...args: unknown[]) => {
			try {
				const result = value.apply(handlers, args);
				if (typeof result?.then === 'function') result.then(undefined, report);
			} catch (err) {
				report(err);
			}
		};
	}
	return out as T;
}

/** The defaults with every field the config sets; a field set to undefined keeps its default. */
export function withDefaults<D extends object, C extends object>(defaults: D, config: C): D & C {
	const out: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
	for (const [key, value] of Object.entries(config)) if (value !== undefined) out[key] = value;
	return out as D & C;
}

/** A tool's answer as the model reads it: a tool that returns nothing still answers. */
export const toolOutput = (output: unknown) => (typeof output === 'string' ? output : JSON.stringify(output === undefined ? {} : output));

export const priced = (units: number, pricePerUnit: number | undefined) => (pricePerUnit === undefined ? undefined : units * pricePerUnit);

/** Resolves when the signal aborts; never rejects. */
export const whenAborted = (signal: AbortSignal) =>
	new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })));

/**
 * Streamed PCM, cut at 16-bit sample boundaries: a player that drops a trailing odd byte shifts every
 * later sample by one and turns the rest into static. The odd byte carries over to the next chunk.
 */
export function pcmAligner(onAudio: (chunk: Pcm) => void, skipBytes = 0) {
	let carry = Buffer.alloc(0);
	let skip = skipBytes;
	return (chunk: Uint8Array) => {
		let combined = Buffer.concat([carry, Buffer.from(chunk)]);
		if (skip > 0) {
			const dropped = Math.min(skip, combined.length);
			skip -= dropped;
			combined = combined.subarray(dropped);
		}
		const aligned = combined.length - (combined.length % 2);
		carry = combined.subarray(aligned);
		if (aligned > 0) onAudio(combined.subarray(0, aligned));
	};
}

/** Reads a fetch body to its end, chunk by chunk, until the signal aborts. */
export async function readBody(body: ReadableStream<Uint8Array>, onChunk: (chunk: Uint8Array) => void, signal: AbortSignal) {
	const reader = body.getReader();
	const cancel = () => void reader.cancel().catch(() => undefined);
	signal.addEventListener('abort', cancel, { once: true });
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done || signal.aborted) return;
			if (value && value.length > 0) onChunk(value);
		}
	} finally {
		signal.removeEventListener('abort', cancel);
	}
}

/** Best-effort message out of a vendor's JSON error envelope. */
export async function readError(res: Response): Promise<string> {
	const body = await res.text().catch(() => '');
	if (!(res.headers.get('content-type') ?? '').includes('application/json')) return body || res.statusText;
	try {
		const parsed = JSON.parse(body);
		const detail = parsed.detail ?? parsed.error;
		return (typeof detail === 'string' ? detail : detail?.message) ?? parsed.message ?? (body || res.statusText);
	} catch {
		return body || res.statusText;
	}
}

/**
 * Speaks one utterance: audio goes to onAudio, and it resolves once it has all gone.
 * Resolve false when nothing reached the vendor, so no usage is reported for it.
 */
type Say = (text: string, language: string | null | undefined, onAudio: (chunk: Pcm) => void, signal: AbortSignal) => Promise<boolean | void>;

/**
 * What every TTS session shares: speak stops when its signal or close() aborts it, stops delivering audio,
 * and still reports the characters it sent; close() stops whatever is still speaking.
 */
export function ttsSession(provider: string, pricePerMillionCharacters: number | undefined, handlers: TtsHandlers | undefined, say: Say, onClose?: () => void): TtsSession {
	const h = guard(handlers ?? {});
	const session = new AbortController();
	return {
		async speak(text, options) {
			if (session.signal.aborted) throw new Error(`${provider} TTS session is closed`);
			const signal = options.signal ? AbortSignal.any([options.signal, session.signal]) : session.signal;
			if (signal.aborted) return;
			const onAudio = (chunk: Pcm) => {
				if (signal.aborted) return;
				try {
					options.onAudio(chunk);
				} catch (err) {
					h.onWarning?.(asError(err));
				}
			};
			let sent: boolean | void = true;
			try {
				sent = await say(text, options.language, onAudio, signal);
			} catch (err) {
				if (!signal.aborted) throw err;
			}
			if (sent === false) return;
			const usage: SpeechUsage = { provider, kind: 'tts', units: text.length, unit: 'character', costUsd: priced(text.length / 1e6, pricePerMillionCharacters) };
			h.onUsage?.(usage);
		},
		close() {
			if (session.signal.aborted) return;
			session.abort();
			onClose?.();
		},
	};
}
