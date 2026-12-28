// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultStore } from 'jotai';
import { collapsedHistorySectionsAtom } from '../../../react/atoms/threadList';
import { historyUpdatesAtom } from '../../../react/atoms/runActivity';
import { useThreadHistoryScroll } from '../../../react/hooks/useThreadHistoryScroll';
import type { ThreadHistory } from '../../../react/hooks/useThreadHistory';

let observers: { notify: (visible: boolean) => void; disconnect: ReturnType<typeof vi.fn>; options: IntersectionObserverInit }[];
let root: Root;
let container: HTMLDivElement;
let history: ThreadHistory;
function Harness({ enabled = true }) {
    const { scrollRef, sentinelRef } = useThreadHistoryScroll(history, enabled);
    return React.createElement('div', { ref: scrollRef }, React.createElement('div', { ref: sentinelRef }));
}
function render(enabled = true) {
    act(() => root.render(React.createElement(Harness, { enabled })));
}
function notify(visible = true) {
    act(() => observers.at(-1)!.notify(visible));
}

beforeEach(() => {
    observers = [];
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('IntersectionObserver', class {
        disconnect = vi.fn();
        observe = vi.fn();
        constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit) {
            observers.push({
                notify: visible => callback([{ isIntersecting: visible } as IntersectionObserverEntry], this as unknown as IntersectionObserver),
                disconnect: this.disconnect,
                options,
            });
        }
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    history = {
        viewKey: 'all', activeQuery: '', searchQuery: '', loadMore: vi.fn(),
        view: { status: 'ready', hasMore: true, cursor: 'page-2', error: null },
    } as unknown as ThreadHistory;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
    getDefaultStore().set(historyUpdatesAtom, {});
    getDefaultStore().set(collapsedHistorySectionsAtom, collapsedHistorySectionsAtom.init);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('continuous thread history', () => {
    it('checks only listed chats when focused, including updates that arrive while the list stays open', () => {
        const acknowledgeHistory = vi.fn();
        vi.stubGlobal('Zotero', { Beaver: { agentRuns: { acknowledgeHistory } } });
        const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
        history.attentionIds = ['chat', 'pin', 'filtered'];
        history.groups = [{ label: 'Today', threads: [{ id: 'chat' }] }] as ThreadHistory['groups'];
        history.pinnedThreads = [{ id: 'pin' }] as ThreadHistory['pinnedThreads'];
        const store = getDefaultStore();
        store.set(historyUpdatesAtom, { chat: 1, pin: 2, filtered: 3 });
        render(false);
        focus.mockReturnValue(true);
        window.dispatchEvent(new Event('focus'));
        expect(acknowledgeHistory).not.toHaveBeenCalled();
        focus.mockReturnValue(false);
        render(true);
        expect(acknowledgeHistory).not.toHaveBeenCalled();
        hidden.mockReturnValue(true);
        focus.mockReturnValue(true);
        window.dispatchEvent(new Event('focus'));
        expect(acknowledgeHistory).not.toHaveBeenCalled();
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
        expect(acknowledgeHistory).toHaveBeenCalledExactlyOnceWith({ chat: 1, pin: 2 });
        act(() => store.set(historyUpdatesAtom, { chat: 4 }));
        expect(acknowledgeHistory).toHaveBeenLastCalledWith({ chat: 4 });
        render(false);
        window.dispatchEvent(new Event('focus'));
        expect(acknowledgeHistory).toHaveBeenCalledTimes(2);
        render(true);
        expect(acknowledgeHistory).toHaveBeenCalledTimes(3);
    });

    it('covers off-page attention only once the unfiltered list is ready and revealed', () => {
        const acknowledgeHistory = vi.fn();
        vi.stubGlobal('Zotero', { Beaver: { agentRuns: { acknowledgeHistory } } });
        vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(0);
        let resize: () => void;
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: () => void) { resize = callback; }
            observe() {}
            disconnect() {}
        });
        history.attentionIds = ['beyond'];
        history.groups = [];
        history.pinnedThreads = [];
        history.showPinnedGroup = true;
        getDefaultStore().set(historyUpdatesAtom, { beyond: 1, excluded: 2 });
        history.view.status = 'loading';
        render();
        history.view.status = 'ready';
        render();
        expect(acknowledgeHistory).not.toHaveBeenCalled();
        height.mockReturnValue(400);
        resize!();
        expect(acknowledgeHistory).toHaveBeenCalledExactlyOnceWith({ beyond: 1 });
    });

    it('pauses paging and leaves hidden chat updates pending until their section opens', () => {
        const acknowledgeHistory = vi.fn();
        vi.stubGlobal('Zotero', { Beaver: { agentRuns: { acknowledgeHistory } } });
        vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        history.showPinnedGroup = true;
        history.attentionIds = ['chat', 'pin', 'beyond'];
        history.groups = [{ label: 'Today', threads: [{ id: 'chat' }] }] as ThreadHistory['groups'];
        history.pinnedThreads = [{ id: 'pin' }] as ThreadHistory['pinnedThreads'];
        const store = getDefaultStore();
        render();
        act(() => store.set(collapsedHistorySectionsAtom, { Pinned: false, Recent: true, Projects: false }));
        act(() => store.set(historyUpdatesAtom, { chat: 1, pin: 2, beyond: 3 }));
        expect(acknowledgeHistory).toHaveBeenCalledExactlyOnceWith({ pin: 2 });
        notify();
        expect(history.loadMore).not.toHaveBeenCalled();
        act(() => store.set(collapsedHistorySectionsAtom, { Pinned: true, Recent: false, Projects: false }));
        expect(acknowledgeHistory).toHaveBeenLastCalledWith({ chat: 1, beyond: 3 });
        notify();
        expect(history.loadMore).toHaveBeenCalledTimes(1);
    });

    it('prefetches inside its own viewport and admits only one request per page', () => {
        render();
        expect(observers[0].options.root).toBe(container.firstElementChild);
        expect(observers[0].options.rootMargin).toBe('0px 0px 160px 0px');
        notify(false);
        expect(history.loadMore).not.toHaveBeenCalled();
        notify();
        notify();
        expect(history.loadMore).toHaveBeenCalledTimes(1);
    });
    it('keeps filling an underfilled viewport after the next page arrives', () => {
        render();
        notify();
        history.view = { ...history.view, status: 'loading' };
        render();
        expect(observers[0].disconnect).toHaveBeenCalled();
        history.view = { ...history.view, status: 'ready', cursor: 'page-3' };
        render();
        notify();
        expect(history.loadMore).toHaveBeenCalledTimes(2);
    });
    it.each(['loading', 'error', 'idle'] as const)('does not page while %s', status => {
        history.view.status = status;
        render();
        expect(observers).toHaveLength(0);
    });
    it('stops at the last page and ignores callbacks queued before cleanup', () => {
        render();
        history.view = { ...history.view, hasMore: false, cursor: null };
        render();
        notify();
        expect(history.loadMore).not.toHaveBeenCalled();
    });
    it('pauses during a debounced search and resets scroll only for a changed view', () => {
        render();
        const scroll = container.firstElementChild as HTMLDivElement;
        scroll.scrollTop = 500;
        history.view = { ...history.view, cursor: 'page-3' };
        render();
        expect(scroll.scrollTop).toBe(500);
        history.searchQuery = 'new';
        render();
        notify();
        expect(history.loadMore).not.toHaveBeenCalled();
        history.activeQuery = 'new';
        history.viewKey = 'search:new';
        render();
        expect(scroll.scrollTop).toBe(0);
    });
    it('pauses a collapsed sidebar and resumes when expanded', () => {
        render(false);
        expect(observers).toHaveLength(0);
        render();
        notify();
        expect(history.loadMore).toHaveBeenCalledTimes(1);
    });
    it('does not page an invisible viewport', () => {
        vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(0);
        render();
        notify();
        expect(history.loadMore).not.toHaveBeenCalled();
    });
});
