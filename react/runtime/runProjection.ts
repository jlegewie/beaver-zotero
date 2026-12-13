/**
 * Applies a run session's chat state to a window's store.
 *
 * The session is the authority for the atoms in `sessionStateAtoms()`. It
 * lives in the plugin realm, so the window reads its state by name. The
 * window renders from its own copies, which this projection keeps equal to
 * the session's: values are shared by reference, so state that did not
 * change keeps its identity and its memoized render.
 *
 * Streaming changes normally reach the window on its next animation frame.
 * Batch consecutive text appends further to limit how often the growing
 * Markdown is parsed. Every other change (cards, status, errors, the run
 * ending) is applied at once, together with any paced change still pending,
 * so the window never shows an event ahead of the text that preceded it.
 *
 * The window must not write these atoms itself. A write that does not come
 * from the projection is reverted to the session's value and reported.
 */

import type { createStore } from 'jotai';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import { activeRunAtom } from '@beaver/agent-core/run-state/atoms';
import { citationsAtom, processCitationsAtom } from '@beaver/agent-core/citations/atoms';
import { logger } from '@beaver/agent-core/platform/logger';
import { FrameScheduler } from '../utils/frameScheduler';
import type { SessionPort } from '../../src/services/agentRuns/sessionPort';
import type { SessionStateAtom } from '../../src/services/agentRuns/sessionState';

type Store = ReturnType<typeof createStore>;

/** A session's state by name: its port, or a store-backed stand-in. */
export type SessionStateSource = Pick<SessionPort, 'get' | 'sub' | 'isTextAppend'>;

const TEXT_INTERVAL_MS = 50;

export interface RunProjection {
    /** Apply every pending change now, paced ones included. */
    flush(): void;
    /** Stop applying changes and release the subscriptions. */
    detach(): void;
}

/**
 * Report a window write of session state. In strict mode
 * (`__beaverStrictRunProjection`) it throws, so the writer fails at once.
 */
function reportStrayWrite(name: string): void {
    const message = `runProjection: the window wrote session state "${name}" directly; reverted to the session's value`;
    if ((globalThis as any).__beaverStrictRunProjection) throw new Error(message);
    logger(message, 1);
}

export function attachRunProjection(
    session: SessionStateSource,
    view: Store,
    atoms: ReadonlyArray<readonly [string, SessionStateAtom]>,
    frameWindow: () => Window | null | undefined,
): RunProjection {
    /**
     * The write the projection is making to the window. Only that write is
     * the projection's own: a listener it wakes that writes session state to
     * the window, the same atom included, is still reported.
     */
    let writing: { atom: SessionStateAtom; value: unknown } | null = null;
    let detached = false;
    const names = new Map(atoms.map(([name, atom]) => [atom, name] as const));
    const sessionValue = (atom: SessionStateAtom): unknown => session.get(names.get(atom)!);

    const copy = (atom: SessionStateAtom): void => {
        const value = sessionValue(atom);
        writing = { atom, value };
        try {
            view.set(atom, value);
        } finally {
            writing = null;
        }
    };

    const apply = (): void => {
        if (detached) return;
        let citationsChanged = false;
        for (const [, atom] of atoms) {
            if (view.get(atom) === sessionValue(atom)) continue;
            copy(atom);
            if (atom === citationsAtom) citationsChanged = true;
        }
        // Citation markers are the window's render state, numbered in the
        // same update that brings the citations.
        if (citationsChanged) view.set(processCitationsAtom);
    };

    const scheduler = new FrameScheduler(frameWindow, apply);

    const onSessionChange = (atom: SessionStateAtom): void => {
        if (atom === activeRunAtom) {
            const shown = view.get(activeRunAtom);
            const next = sessionValue(atom) as AgentRun | null;
            if (shown && next && shown.id === next.id && shown.status === next.status) {
                scheduler.schedule(session.isTextAppend(next) ? TEXT_INTERVAL_MS : 0);
                return;
            }
        }
        scheduler.flush();
    };

    const onViewChange = (name: string, atom: SessionStateAtom): void => {
        if (detached || view.get(atom) === sessionValue(atom)) return;
        if (writing?.atom === atom && view.get(atom) === writing.value) return;
        copy(atom);
        reportStrayWrite(name);
    };

    const unsubscribers = atoms.flatMap(([name, atom]) => [
        session.sub(name, () => onSessionChange(atom)),
        view.sub(atom, () => onViewChange(name, atom)),
    ]);
    apply();

    return {
        flush: () => scheduler.flush(),
        detach: () => {
            detached = true;
            scheduler.cancel();
            unsubscribers.forEach((unsubscribe) => unsubscribe());
        },
    };
}
