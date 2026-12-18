import { atom } from 'jotai';
import { eventManager } from '../events/eventManager';
import { tryGetWindowRuntime } from '../runtime/windowRuntime';
import { historyKindAtom } from './historyKind';
import { isThreadListViewAtom, threadListFilterAtom } from './ui';
import { windowNavCollapsedAtom } from './windowLayout';

export const showAllChatsAtom = atom(null, (_get, set) => {
    set(historyKindAtom, 'chats');
    if (tryGetWindowRuntime()?.kind === 'standalone') {
        eventManager.dispatch('showAllChats', {});
        set(windowNavCollapsedAtom, false);
    } else {
        set(threadListFilterAtom, null);
        set(isThreadListViewAtom, true);
    }
});
