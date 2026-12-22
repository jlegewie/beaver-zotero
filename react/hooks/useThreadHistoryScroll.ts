import { useEffect, useLayoutEffect, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { historyUpdatesAtom } from '../atoms/runActivity';
import type { ThreadHistory } from './useThreadHistory';

/** Keeps both history surfaces paging against their own scroll viewport. */
export function useThreadHistoryScroll(history: ThreadHistory, enabled = true) {
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const sentinelRef = useRef<HTMLDivElement | null>(null);
    const { viewKey, activeQuery, searchQuery, view, loadMore, groups, pinnedThreads } = history;

    const updates = useAtomValue(historyUpdatesAtom);
    const { attentionIds } = history;
    const fullList = history.showPinnedGroup && !searchQuery.trim() && view.status === 'ready';

    // Both lists use this viewport. A collapsed nav stays mounted, and a
    // search or item filter may leave some updates out of the visible list.
    useEffect(() => {
        const root = scrollRef.current;
        const doc = root?.ownerDocument;
        const win = doc?.defaultView;
        if (!enabled || !root || !win || !doc || !Object.keys(updates).length) return;
        // Checking the unfiltered list covers the whole indicator, even if a
        // completed chat is beyond the loaded page. A narrowed list covers its rows.
        const rows = fullList ? null : new Set([...pinnedThreads, ...groups.flatMap(group => group.threads)].map(t => t.id));
        const displayed: Record<string, number> = {};
        for (const id of attentionIds) {
            if (updates[id] && (!rows || rows.has(id))) displayed[id] = updates[id];
        }
        if (!Object.keys(displayed).length) return;
        const check = () => {
            if (!doc.hidden && doc.hasFocus() && root.clientHeight) Zotero.Beaver?.agentRuns?.acknowledgeHistory(displayed);
        };
        // A pane can finish expanding without a focus or document event.
        const resize = root.clientHeight ? null : new win.ResizeObserver(check);
        resize?.observe(root);
        check();
        win.addEventListener('focus', check);
        doc.addEventListener('visibilitychange', check);
        return () => {
            resize?.disconnect();
            win.removeEventListener('focus', check);
            doc.removeEventListener('visibilitychange', check);
        };
    }, [enabled, updates, groups, pinnedThreads, attentionIds, fullList]);

    // A new search or scope starts at the top; appending a page never moves it.
    useLayoutEffect(() => {
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }, [viewKey, activeQuery]);

    useEffect(() => {
        const root = scrollRef.current;
        const sentinel = sentinelRef.current;
        const win = root?.ownerDocument.defaultView;
        if (!enabled || !root || !sentinel || !win || searchQuery !== activeQuery
            || view.status !== 'ready' || view.error || !view.hasMore || !view.cursor) return;

        let requested = false;
        let disposed = false;
        const observer = new win.IntersectionObserver(entries => {
            if (disposed || requested || root.clientHeight === 0) return;
            if (entries.some(entry => entry.isIntersecting)) {
                requested = true;
                loadMore();
            }
        }, { root, rootMargin: '0px 0px 160px 0px' });
        observer.observe(sentinel);
        return () => {
            disposed = true;
            observer.disconnect();
        };
        // Re-observe after each page, including pages that still leave the
        // viewport underfilled. One observer may request only one page.
    }, [enabled, viewKey, activeQuery, searchQuery, view.status, view.error, view.hasMore, view.cursor, loadMore]);

    return { scrollRef, sentinelRef };
}
