import { createStore } from 'jotai';

/** Each evaluated renderer owns its atoms and store; its mounted surfaces share both. */
export let store = createStore();

/**
 * A closed host window can keep the renderer module alive. Drop its whole
 * store after unmount, including derived atoms caching the previous history.
 */
export function resetWindowStore(): void {
    store = createStore();
}
