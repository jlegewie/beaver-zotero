import { userAtom } from '../atoms/auth';
import { newThreadAtom } from '../atoms/threads';
import { threadNavigationSeqAtom } from '../atoms/threadNavigation';
import {
    addItemsToCurrentMessageItemsAtom, attachQuoteAtom, composerResetTokenAtom,
    isReaderLibrarySearchable, notifyReaderLibraryExcludedAtom, readerActionContextAtom,
} from '../atoms/messageComposition';
import { searchableLibraryIdsAtom } from '../atoms/profile';
import { sendWSMessageAtom } from '../atoms/agentRunAtoms';
import { eventManager } from '../events/eventManager';
import { useEventSubscription } from './useEventSubscription';
import { store } from '../store';
import { logger } from '@beaver/agent-core/platform/logger';
import { getPref } from '../../src/utils/prefs';
import { readerExplainMessage } from '../utils/readerExplainPrompt';
import { beginReaderActionThread } from '../utils/beginReaderActionThread';
import { getCurrentReader } from '../utils/readerUtils';
import { toQuoteAttachment } from '../types/attachments/converters';
import { addPopupMessageAtom } from '../utils/popupMessageUtils';

/** Ask adds to the current draft. Only Explain starts and submits a new chat. */
export function useReaderSelectionActionHandler() {
    useEventSubscription('readerSelectionAction', async detail => {
        const { action, readerItemID, readerLocation } = detail;
        const user = store.get(userAtom);
        if (!user) return;
        eventManager.dispatch('toggleChat', { forceOpen: true, keepDraft: true });
        const reader = { itemID: readerItemID };
        const allowed = () => isReaderLibrarySearchable(store.get(searchableLibraryIdsAtom), reader);
        if (!allowed()) {
            store.set(notifyReaderLibraryExcludedAtom, reader);
            return;
        }

        const navigation = store.get(threadNavigationSeqAtom);
        const draft = store.get(composerResetTokenAtom);
        try {
            const item = await Zotero.Items.getAsync(readerItemID);
            if (!item || !allowed()) return;
            await Zotero.Items.loadDataTypes([item], ['itemData']);
            if (item.parentItem) await Zotero.Items.loadDataTypes([item.parentItem], ['itemData', 'creators']);
            if (navigation !== store.get(threadNavigationSeqAtom) || draft !== store.get(composerResetTokenAtom)
                || !allowed() || user.id !== store.get(userAtom)?.id) return;

            const quote = detail.text ? toQuoteAttachment(item, detail, 'manual', readerLocation?.contentKind) : null;
            if (detail.text && !quote) throw new Error('Unavailable quote source');
            if (action === 'explain') {
                if (!quote) return;
                const current = await beginReaderActionThread(options => store.set(newThreadAtom, { ...options, leaveUnsent: true }));
                if (!current?.() || !allowed() || user.id !== store.get(userAtom)?.id) return;
            }

            const attached = quote ? store.set(attachQuoteAtom, quote) : null;
            if (!attached) void store.set(addItemsToCurrentMessageItemsAtom, [item]);
            // A reader in a separate window may have routed here while another
            // document is open. Keep that destination out of this command.
            const routed = getCurrentReader()?.itemID !== item.id;
            store.set(readerActionContextAtom, routed || action === 'explain'
                ? { item, quoteId: attached?.quote_id, location: readerLocation } : null);
            if (action === 'explain') {
                const { prompt, origin } = readerExplainMessage(getPref('readerExplainPrompt'));
                await store.set(sendWSMessageAtom, prompt, { fromComposer: true, origin });
            } else {
                eventManager.dispatch('focusInput', {});
            }
        } catch (error) {
            logger(`useReaderSelectionActionHandler: ${error}`, 1);
            store.set(addPopupMessageAtom, { type: 'error', title: 'Unable to use this passage', text: 'Reopen the source document and try again.', expire: true });
        }
    }, []);
}
