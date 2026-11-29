/**
 * The engine's action atoms, by name.
 *
 * A window and the plugin realm each evaluate their own copy of the engine
 * modules, so the same action is a different atom object in each. A window
 * names an action to have its session run it (`SessionPort.set`); each realm
 * finds its own atom under that name here.
 *
 * Imports only the run session module, which loads nothing of the engine: the
 * engine registers its actions while its modules are still loading.
 */

import { atom, type Getter, type Setter, type WritableAtom } from 'jotai/vanilla';
import { getSessionPort, ownSessionOf } from './runSession';

type SessionWriteAtom = WritableAtom<unknown, any[], unknown>;

const actions = new Map<string, SessionWriteAtom>();

export function registerSessionAction(name: string, action: SessionWriteAtom): void {
    if (actions.has(name)) throw new Error(`Session action "${name}" is defined twice`);
    actions.set(name, action);
}

export function registeredSessionActions(): ReadonlyMap<string, SessionWriteAtom> {
    return actions;
}

/**
 * An action atom that runs on a session's store. Called on the session's own
 * store (by the engine), its body runs there and finds the session with
 * `sessionOf(get)`; each of its writes is a write of that store, so viewers
 * see it as it happens. Called on any other store (a window's), it asks the
 * session installed for that window's realm to run it, by `name`.
 */
export function sessionAction<Args extends unknown[], Result>(
    name: string,
    write: (get: Getter, set: Setter, ...args: Args) => Result,
): WritableAtom<null, Args, Result> {
    const action = atom(null, (get, _set, ...args: Args) => {
        const own = ownSessionOf(get);
        if (!own) return getSessionPort().set(name, ...args) as Result;
        return write(own.store.get, own.store.set, ...args);
    });
    registerSessionAction(name, action as SessionWriteAtom);
    return action;
}
