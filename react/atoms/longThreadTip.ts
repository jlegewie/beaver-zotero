import { atom } from 'jotai';
import { currentThreadIdAtom, lastRunSummaryAtom, threadRunIdsAtom } from '@beaver/agent-core/run-state/atoms';
import { getPref } from '../../src/utils/prefs';
import { preferencesRevisionAtom } from './preferences';

/** Only run completions flagged by the server count, even when token totals are available. */
export const backendHighTokenUsageRunsAtom = atom<Record<string, boolean>>({});
const dismissedByThreadAtom = atom<Record<string, boolean>>({});

/** The chat to show the tip in, or null. Dismissal lasts for this window's session. */
export const longThreadTipAtom = atom(
    (get) => {
        get(preferencesRevisionAtom);
        if (!getPref('showHighTokenUsageWarningMessage')) return null;
        const threadId = get(lastRunSummaryAtom)?.threadId ?? get(currentThreadIdAtom);
        if (!threadId || get(dismissedByThreadAtom)[threadId]) return null;
        const flagged = get(backendHighTokenUsageRunsAtom);
        return get(threadRunIdsAtom).some(id => flagged[id]) ? threadId : null;
    },
    (_get, set, threadId: string) => {
        set(dismissedByThreadAtom, prev => ({ ...prev, [threadId]: true }));
    },
);
