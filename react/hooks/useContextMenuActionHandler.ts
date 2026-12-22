/**
 * Hook that listens for "contextMenuAction" events dispatched from the esbuild
 * bundle's MenuManager integration and orchestrates the sidebar-open → load-items
 * → new-thread-with-items → stage-action-pill flow. The user submits the message
 * themselves.
 */

import { beginReaderActionThread } from '../utils/beginReaderActionThread';
import { getContextWindow } from '../runtime/windowRuntime';

import { useRef } from 'react';
import { useSetAtom, useAtomValue } from 'jotai';
import { userAtom } from '../atoms/auth';
import { searchableLibraryIdsAtom } from '../atoms/profile';
import { addPopupMessageAtom } from '../utils/popupMessageUtils';
import { newThreadAtom } from '../atoms/threads';
import { threadNavigationSeqAtom } from '../atoms/threadNavigation';
import type { ViewAttachment } from '@beaver/agent-core/types/attachments/apiTypes';
import { collectionToReference, viewToAttachment } from '../utils/zoteroReferences';
import { actionsAtom, stageActionPillAtom } from '../atoms/actions';
import { allowActionStartAtom } from '../atoms/plusToolsGate';
import type { TargetTypeContext } from '../utils/promptVariables';
import { store } from '../store';
import { eventManager } from '../events/eventManager';
import { useEventSubscription } from './useEventSubscription';
import { logger } from '@beaver/agent-core/platform/logger';

export function useContextMenuActionHandler() {
    const user = useAtomValue(userAtom);
    const newThread = useSetAtom(newThreadAtom);
    const latestRequest = useRef(0);
    const stageActionPill = useSetAtom(stageActionPillAtom);
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const addPopupMessage = useSetAtom(addPopupMessageAtom);
    const allowActionStart = useSetAtom(allowActionStartAtom);

    useEventSubscription('contextMenuAction', async (detail) => {
        const { actionId, actionTitle, targetType, itemIds, collections } = detail;
        const views = detail.views ?? [];

        // Library exclusion is a read boundary: drop excluded collections using
        // the library ID the event carries, before any Zotero lookup, and never
        // stage them into the composer. Saved searches and views likewise.
        const allowedCollections = collections.filter(c => searchableLibraryIds.includes(c.libraryId));
        const allowedViews = views.filter(v => searchableLibraryIds.includes(v.libraryId));
        if (
            targetType === 'collection'
            && collections.length + views.length > 0
            && allowedCollections.length + allowedViews.length === 0
        ) {
            addPopupMessage({
                type: 'error',
                title: 'Action skipped',
                text: 'This action targets a collection in a library you excluded from Beaver. You can change excluded libraries in Beaver Preferences.',
                expire: true,
                duration: 5000,
            });
            return;
        }

        logger(`useContextMenuActionHandler: Received action ${actionId} (${targetType}), ${itemIds.length} items`);
        // A later right-click, or any chat navigation, supersedes this one
        // while its items load.
        const request = ++latestRequest.current;
        const navigation = store.get(threadNavigationSeqAtom);
        const isLatest = () => request === latestRequest.current && navigation === store.get(threadNavigationSeqAtom);

        // An action built on Plus Tools the next message would not get starts
        // nothing. Open the sidebar for the popup that says why, leaving the
        // draft in the message box as it is.
        const action = store.get(actionsAtom).find(a => a.id === actionId);
        if (action && !allowActionStart(action)) {
            eventManager.dispatch('toggleChat', { forceOpen: true, keepDraft: true });
            return;
        }

        // 1. Open sidebar (skip auto-populate — we manage items ourselves)
        eventManager.dispatch('toggleChat', { forceOpen: true, skipAutoPopulate: true });

        try {
            // 2. Resolve what the action acts on before starting the thread,
            //    so the new thread starts with it: the composer then never
            //    renders without attachments in between. These are the rows
            //    the user right-clicked, which are not always what the live
            //    Zotero selection resolves to (e.g. with a reader tab open).
            let items: Zotero.Item[] = [];
            if (itemIds.length > 0) {
                items = await Zotero.Items.getAsync(itemIds);
                if (!isLatest()) return;
                if (items.length > 0) {
                    // Multi-target actions can dispatch mixed selections,
                    // so check the items themselves for notes
                    const dataTypes = items.some(i => i.isNote())
                        ? ['itemData', 'note']
                        : ['itemData'];
                    await Zotero.Items.loadDataTypes(items, dataTypes);
                }
            }

            // For collection actions: attach every right-clicked collection
            // and view the user can use, so the model receives the whole
            // allowed selection. Collection and global actions start without
            // items, dropping any the Zotero selection would have added.
            const context: TargetTypeContext = {
                items,
                collections: targetType === 'collection'
                    ? allowedCollections
                        .map(c => Zotero.Collections.get(c.collectionId))
                        .filter((col): col is Zotero.Collection => !!col)
                        .map(collectionToReference)
                    : [],
                views: targetType === 'collection'
                    ? allowedViews
                        .map(viewToAttachment)
                        .filter((view): view is ViewAttachment => view !== null)
                    : [],
            };
            if (!isLatest()) return;

            // 3. Start a new thread with these attachments
            const isCurrent = await beginReaderActionThread(
                options => newThread({ ...options, attachments: context }),
            );
            if (!isCurrent) return;

            // 4. Stage the action as a /command pill in the input, bound to
            //    the right-clicked rows. The context menu / reader toolbar
            //    live in the main window and step 1 force-opened its
            //    sidebar, so target that editor (not the separate Beaver
            //    window, if one is open).
            stageActionPill({
                actionId,
                targetType,
                fallbackTitle: actionTitle,
                contextOverride: context,
                targetWindow: getContextWindow(),
            });
        } catch (error) {
            logger(`useContextMenuActionHandler: Error executing action: ${error}`, 1);
        }
    }, [user, newThread, stageActionPill, searchableLibraryIds, addPopupMessage, allowActionStart]);
}
