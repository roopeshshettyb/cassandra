// Ordering inside one process. Keys are namespaced by the caller: 'chat:<id>', a per-IP count's cache key, 'title:<id>',
// 'summary:<id>', 'speech-warm:<language>'.
// shortcut: in-process only, so two servers can run turns of one chat side by side; a storage-backed lock is later work (P8).
export interface Lanes {
	// Runs fn once every earlier fn on key has finished, including its after. The returned promise settles with fn, so a
	// turn's caller gets its reply without waiting for after; the next fn on key does wait for it.
	// A rejection in fn or after never blocks the key.
	serial<T>(key: string, fn: () => Promise<T>, after?: (result: T) => Promise<void>): Promise<T>;
	// Runs fn unless one is already running on key, in which case it does nothing. Never rejects.
	single(key: string, fn: () => Promise<void>): void;
}

const noop = () => {};

export function createLanes(): Lanes {
	const tails = new Map<string, Promise<void>>();
	const running = new Set<string>();
	return {
		serial(key, fn, after) {
			const result = (tails.get(key) ?? Promise.resolve()).then(fn);
			const tail = result.then((value) => after?.(value)).then(noop, noop);
			tails.set(key, tail);
			tail.then(() => tails.get(key) === tail && tails.delete(key));
			return result;
		},
		single(key, fn) {
			if (running.has(key)) return;
			running.add(key);
			// fn reports its own errors; the catch only keeps a bug from becoming an unhandled rejection.
			fn()
				.catch(noop)
				.finally(() => running.delete(key));
		},
	};
}
