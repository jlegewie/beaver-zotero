import { atom } from 'jotai';
import type { ChatAccessGate } from './chatAccess';
import { PopupMessage, PopupMessageType } from '../types/popupMessage';
import { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { getPref } from '../../src/utils/prefs';
import { isUsingBeaverCreditsAtom } from './models';
import { floatingPopupMessagesAtom } from './floatingPopup';
import type { ActionsListFilter } from '@beaver/agent-core/types/actions';

const isSidebarVisibleBaseAtom = atom(false);

/**
 * Whether the main-window sidebar is visible. Hiding it (toolbar toggle,
 * keyboard shortcut, or item-pane collapse) also clears the thread list
 * item filter.
 */
export const isSidebarVisibleAtom = atom(
    (get) => get(isSidebarVisibleBaseAtom),
    (get, set, update: boolean | ((prev: boolean) => boolean)) => {
        const prev = get(isSidebarVisibleBaseAtom);
        const next = typeof update === 'function' ? update(prev) : update;
        set(isSidebarVisibleBaseAtom, next);
        if (prev && !next) set(threadListFilterAtom, null);
    }
);

/**
 * Whether the separate Beaver window is open. Maintained by the window's React
 * root (`useBeaverWindowContext`), which mounts when the window opens and
 * unmounts when it closes.
 */
export const isBeaverWindowOpenAtom = atom(false);

/**
 * Whether Beaver's chat UI is showing anywhere, either the main-window sidebar or the
 * separate window.
 *
 * Context tracking that feeds the chat (current reader attachment, reader text
 * selection) must key off this rather than `isSidebarVisibleAtom`: the separate
 * window shares the same store but has no sidebar, so gating on the sidebar
 * alone leaves those atoms empty for window-only users.
 */
export const isBeaverUIVisibleAtom = atom(
    (get) => get(isSidebarVisibleAtom) || get(isBeaverWindowOpenAtom) || get(isQuickPromptOpenAtom),
);

/**
 * The quick prompt: a composer in the corner of the main window while the
 * sidebar is closed (react/components/quickPrompt). `compose` shows the
 * composer on a fresh thread; `blocked` shows a notice instead.
 *
 * Defined here, beside the other surface flags, because it is one of the
 * surfaces `isBeaverUIVisibleAtom` counts: reader tracking (the open file,
 * its text selection) runs for it the way it runs for the sidebar.
 */
export type QuickPromptMode = 'compose' | 'blocked';

export type QuickPromptState =
    /** The composer, on a fresh thread. */
    | { mode: 'compose' }
    /** A notice: the account cannot start a chat until something is resolved in Beaver. */
    | { mode: 'blocked'; reason: ChatAccessGate };

export const quickPromptStateAtom = atom<QuickPromptState | null>(null);

export const isQuickPromptOpenAtom = atom((get) => get(quickPromptStateAtom) !== null);

export const isLibraryTabAtom = atom(false);
export const selectedZoteroTabIdAtom = atom<string | null>(null);
export const isWebSearchEnabledAtom = atom(false);
export type PreferencePageTab = 'general' | 'sync' | 'permissions' | 'billing' | 'models' | 'actions' | 'advanced' | 'account';
export const activePreferencePageTabAtom = atom<PreferencePageTab>('general');
export const isPreferencePageVisibleAtom = atom(false);

/**
 * A one-shot request to set the Actions preferences list filters. A null
 * filter (or a missing dimension) explicitly clears that filtering. `requestId`
 * makes every request distinct so re-requesting the same filter still
 * re-triggers the consumer's effect. `ActionsPreferenceSection` applies it
 * once, then resets this to null.
 */
export interface ActionsFilterRequest {
    filter: ActionsListFilter | null;
    requestId: number;
}
export const pendingActionsFilterAtom = atom<ActionsFilterRequest | null>(null);

/**
 * A one-shot request to reveal a specific action in the Actions preferences
 * tab and open it in edit mode (e.g. after clicking an action pill in the
 * chat input). `requestId` makes every request distinct so re-requesting the
 * same action re-triggers the consumers' effects. `ActionsPreferenceSection`
 * clears any active filters; the matching ActionCard scrolls itself into
 * view, enters edit mode, and resets this to null.
 */
export interface PendingActionEditRequest {
    actionId: string;
    requestId: number;
}
export const pendingActionEditRequestAtom = atom<PendingActionEditRequest | null>(null);
export const mcpServerEnabledAtom = atom(getPref('mcpServerEnabled'));
/**
 * Gates every mutating MCP tool: note creation and annotation creation. The
 * preference key predates annotation writing and is kept so users who already
 * opted in do not have to opt in again.
 */
export const mcpWriteToolsEnabledAtom = atom(getPref('mcpCreateNoteToolEnabled'));
export const dataProviderEnabledAtom = atom(getPref('dataProviderEnabled'));
export const requestPlusToolsAtom = atom(getPref('requestPlusTools'));
export const isWebSearchAllowedAtom = atom((get) => Boolean(get(isUsingBeaverCreditsAtom) || get(requestPlusToolsAtom)));

/**
 * Serializable descriptor of a Zotero item used to filter the thread list
 * view (`ThreadListView`) to chats related to that item.
 */
import type { ThreadItemFilter } from '../../src/services/threads/types';
export type { ThreadItemFilter } from '../../src/services/threads/types';

/**
 * Active item filter for the thread list view, or null when unfiltered.
 * Set by ThreadFilterMenu selections and RecentChats "View All"; cleared
 * by the chip's remove control and whenever the thread list view closes.
 */
export const threadListFilterAtom = atom<ThreadItemFilter | null>(null);

/**
 * The kind the thread list's first results are narrowed to when it opens, or
 * null for both: the home footer's "View All" for a paper's tables opens on
 * its tables. Cleared whenever the thread list view closes.
 */
export const threadListResultKindAtom = atom<'chats' | 'tables' | null>(null);

/**
 * Whether the thread list shows chats from every Zotero account/profile
 * instead of only those created with the current one. Deliberately global and
 * not reset when the thread list view closes: a user who opted out of instance
 * scoping should stay opted out for the rest of the session rather than having
 * to re-enable it every time they reopen the list.
 */
export const showAllThreadInstancesAtom = atom(false);

const isThreadListViewBaseAtom = atom(false);

/**
 * Whether the thread list view is open. Closing it also clears the item
 * filter
 */
export const isThreadListViewAtom = atom(
    (get) => get(isThreadListViewBaseAtom),
    (get, set, value: boolean) => {
        set(isThreadListViewBaseAtom, value);
        if (!value) {
            set(threadListFilterAtom, null);
            set(threadListResultKindAtom, null);
        }
    }
);

// Error Report Dialog
export const isErrorReportDialogVisibleAtom = atom(false);
export const errorReportTextAtom = atom('');
export const isErrorReportSendingAtom = atom(false);

// External Reference Details Dialog
export const isExternalReferenceDetailsDialogVisibleAtom = atom(false);
export const selectedExternalReferenceAtom = atom<ExternalReference | null>(null);

// Active dialog
export type DialogType = 'errorReport' | 'externalReferenceDetails' | null;

export const activeDialogAtom = atom<DialogType>((get) => {
    if (get(isErrorReportDialogVisibleAtom)) {
        return 'errorReport';
    }
    if (get(isExternalReferenceDetailsDialogVisibleAtom)) {
        return 'externalReferenceDetails';
    }
    return null;
});

// UI behavior and elements
// Shared scroll state for library and reader sidebars
export const userScrolledAtom = atom(false);

// Whether the thread is scrolled to (or within a threshold of) its bottom.
//
// Distinct from `userScrolledAtom`, which records the reader's *intent* to read
// back and is what decides whether auto-scroll follows the stream. This records
// a *measured* fact about the container, so it stays true to the view even when
// the distance changes without a scroll event — content streaming in, a card
// expanding, the pane being resized. Anything that answers "is there more
// below?" — the scroll-down button above all — belongs on this atom.
//
// Published only through `publishScrollPosition` (react/utils/scrollPosition.ts),
// so every writer measures the same way against the same threshold. Starts true:
// a thread with nothing in it yet is at its bottom.
export const isAtBottomAtom = atom(true);

// Popup Messages
export const popupMessagesAtom = atom<PopupMessage[]>([]);
export const OCR_CONSENT_POPUP_ID = 'ocr-upload-consent';

// Both popup queues outlive the page. A release note stays queued while a chat,
// the sign-in page or any other Beaver screen than home is up.
export const homePageMountedAtom = atom(false);

const isReleaseNote = (message: PopupMessage) => message.type === 'version_update';

function holdReleaseNotes(messages: PopupMessage[], hold: boolean) {
    if (!hold || !messages.some(isReleaseNote)) return messages;
    return messages.filter(message => !isReleaseNote(message));
}

/** Whether the home screen is what this window shows. */
export const onHomeAtom = atom(get => get(homePageMountedAtom) && !get(isThreadListViewAtom));

/**
 * Floating messages to draw over the main window. Unlike a panel note, a
 * floating release note also shows while Beaver is closed.
 */
export const visibleFloatingPopupMessagesAtom = atom(get =>
    holdReleaseNotes(get(floatingPopupMessagesAtom), get(isBeaverUIVisibleAtom) && !get(onHomeAtom)),
);

export const releaseNoteShowingAtom = atom(get =>
    (get(onHomeAtom) && get(popupMessagesAtom).some(isReleaseNote)) ||
    get(visibleFloatingPopupMessagesAtom).some(isReleaseNote)
);

const isAlert = (message: PopupMessage) => message.type === 'warning' || message.type === 'error';

// The consent hook can queue OCR before the home screen mounts. Keep the
// original card queued so revealing it doesn't require another session claim.
export const panelPopupMessagesAtom = atom(get => {
    const messages = holdReleaseNotes(get(popupMessagesAtom), !get(onHomeAtom));
    const holdDraftHint = messages.some(isAlert) || get(floatingPopupMessagesAtom).some(isAlert);
    const holdOcr = get(releaseNoteShowingAtom);
    if (!holdDraftHint && !holdOcr) return messages;
    return messages.filter(message =>
        !(holdDraftHint && message.tipId === 'chat-drafts') &&
        !(holdOcr && message.id === OCR_CONSENT_POPUP_ID)
    );
});

export const hasPopupMessagesAtom = atom(get => get(panelPopupMessagesAtom).length > 0);

// Remove popup messages by type
export const removePopupMessagesByTypeAtom = atom(
    null,
    (get, set, types: PopupMessageType[]) => {
        set(popupMessagesAtom, (prevMessages) =>
            prevMessages.filter((msg) => !types.includes(msg.type))
        );   
    }
);
