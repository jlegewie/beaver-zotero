import { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { userIdAtom } from '../atoms/auth';
import { homeSeenAtom } from '../atoms/firstRun';
import { onHomeAtom } from '../atoms/ui';
import { whereToStartSubmittingAtom } from '../atoms/whereToStart';

/** A window that opens on a chat passes through the home screen first. */
export const HOME_SEEN_DELAY_MS = 1000;

/**
 * Records that the user has seen the home screen once it has stayed up for a
 * moment. Starting a first task closes the first page before its chat has a
 * run, which shows the home screen in between; that does not count.
 */
export function useMarkHomeSeen(): void {
    const onHome = useAtomValue(onHomeAtom);
    const isStartingTask = useAtomValue(whereToStartSubmittingAtom);
    const userId = useAtomValue(userIdAtom);
    const markSeen = useSetAtom(homeSeenAtom);

    useEffect(() => {
        if (!onHome || isStartingTask || !userId) return;
        const timer = setTimeout(markSeen, HOME_SEEN_DELAY_MS);
        return () => clearTimeout(timer);
    }, [onHome, isStartingTask, userId, markSeen]);
}
