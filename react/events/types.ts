import type { ReaderSelection } from '../../src/runtime/readerSelection';
import type { ReaderActionLocation } from '../../src/runtime/readerActionLocation';
import type { ActionTargetType } from '@beaver/agent-core/types/actions';

export interface BeaverEvents {
    toggleChat: {
        forceOpen?: boolean;
        skipAutoPopulate?: boolean;
        /** Open without resetting the message box: what is attached to the
         *  draft stays, and the selection is not added. */
        keepDraft?: boolean;
    };
    loadThread: {
        threadId: string;
        runId?: string;
    };
    contextMenuAction: {
        actionId: string;
        /** Action title at dispatch time; fallback for the /command token when
         *  the action can't be found in the store (e.g. deleted mid-flight). */
        actionTitle: string;
        targetType: ActionTargetType;
        itemIds: number[];
        /** Every collection the action targets. Empty for non-collection
         *  dispatches and whenever the selection is not purely collections and
         *  collection-like views.
         *  Carries each collection's library so the receiver can apply
         *  library-exclusion filtering before looking the collection up. */
        collections: { libraryId: number; collectionId: number }[];
        /** Every saved search or special view (Unfiled Items, …) the action
         *  targets, with its library for the same exclusion filtering. `type`
         *  is the collections-tree row type; `key` is set for saved searches. */
        views: { libraryId: number; type: string; name: string; key?: string }[];
    };
    readerSelectionAction: ReaderSelection & {
        action: 'explain' | 'ask';
        readerItemID: number;
        readerLocation?: ReaderActionLocation;
    };
    readerAnnotationAction: {
        action: 'explain' | 'ask';
        annotationIds: string[];
        readerItemID: number;
        readerLocation?: ReaderActionLocation;
    };
    readerVisualizerAction: {
        readerInstanceID: string;
        action:
            | 'items'
            | 'sentences'
            | 'clear'
            | 'copy-extract-fixture-command'
            | 'copy-ocr-fixture-command';
    };
    /** Clear the separate window's history search and item filter. */
    showAllChats: Record<string, never>;
    focusInput: Record<string, never>;
    /**
     * Put a request in the chat input, after what the user wrote, and focus
     * it. The input sets `handled`; while a card or question has replaced it,
     * nothing does, and the sender writes the draft itself.
     */
    composeRequest: { text: string; handled?: boolean };
    /** The quick prompt shortcut: open or close the closed-sidebar composer. */
    toggleQuickPrompt: Record<string, never>;
    'background-worker:status': {
        running: boolean;
    };
}

export type BeaverEventName = keyof BeaverEvents;
export type BeaverEventDetail<T extends BeaverEventName> = BeaverEvents[T]; 
