/**
 * Diff Preview Coordinator
 *
 * Bridges the approval system (Jotai atoms) and the editor preview module.
 * Called imperatively when the run session's approvals change (through the
 * window's run host) — no React effects needed.
 *
 * Import graph (no cycles):
 *   windowRunHost.ts ──→ diffPreviewCoordinator.ts ──→ noteEditorDiffPreview.ts
 *   agentRunAtoms.ts ─→ (not imported directly)        ↓
 *                                                   noteHtmlSimplifier.ts
 *
 * store.ts is imported eagerly but is safe in tests (it guards on
 * `typeof Zotero`).
 */

import { atom } from 'jotai';
import {
    showDiffPreview,
    dismissDiffPreview,
    isDiffPreviewActive,
    isDiffPreviewPending,
    isDiffPreviewPendingFor,
    isDiffPreviewSupported,
    isNoteInSelectedTab,
    getPreviewNoteKey,
    getRenderedPreviewEdits,
    takePreviewRefusedDuringWrite,
    setOnBannerAction,
    setOnDismiss,
    type EditOperation,
} from './noteEditorDiffPreview';
import { logger } from '@beaver/agent-core/platform/logger';
import { getPref } from '../../src/utils/prefs';
import { store } from '../store';
import { pendingApprovalsAtom } from '../agents/agentActions';
import { runSessionStore } from '../runtime/runSessionStore';
import { getSessionPort } from '../../src/services/agentRuns/runSession';
import type { SessionPort } from '../../src/services/agentRuns/sessionPort';
import type { PendingApproval } from '../../src/services/agentRuns/pendingApprovals';
import { sendApprovalResponseAtom } from '../atoms/agentRunAtoms';
import { buildPreviewableEditOperations } from './editNotePreviewOperations';
import { resolveLibraryRef } from '../../src/utils/libraryIdentity';
import type { WindowRuntime } from '../../src/runtime/instance';

/**
 * Convenience gate that combines the user preference and the runtime
 * capability check. Use this from UI components to decide whether to render
 * preview-related controls.
 *
 * The `showDiffPreviewInNoteEditor` pref defaults to `true` (see
 * `addon/prefs.js`); the `!== false` form preserves the default-on intent
 * even if the pref service returns `undefined` for any reason. If a Zotero
 * release breaks the preview, users can flip this pref off in Beaver
 * preferences without waiting for a plugin update.
 *
 * For runtime feature detection (e.g. Zotero 7 vs 8) see
 * `isDiffPreviewSupported()` in `noteEditorDiffPreview.ts`.
 */
export function isDiffPreviewLive(): boolean {
    return getPref('showDiffPreviewInNoteEditor') !== false && isDiffPreviewSupported();
}

// Accessor for the Jotai store. The store is imported eagerly above
// (store.ts is safe in tests because it guards on `typeof Zotero`).
// This wrapper keeps call-sites consistent and easy to grep.
function getStore(): any {
    return store;
}

// =============================================================================
// React-readable atom
// =============================================================================

/**
 * Holds the note key (e.g. "1-ABCDE") of the note currently previewed in the
 * editor, or null. React components read this for the "Previewing in note
 * editor" indicator.
 */
export const diffPreviewNoteKeyAtom = atom<string | null>(null);

function makeNoteKey(libraryId: number, zoteroKey: string): string {
    return `${libraryId}-${zoteroKey}`;
}

/**
 * The device-local library id an edit_note approval targets, or null when it
 * names no library this device has.
 *
 * The portable `library_ref` is the identity and wins; the numeric `library_id`
 * is a same-device cache of it that may be absent or the unresolved sentinel.
 * Everything below this point (note keys, `isNoteInSelectedTab`, the editor
 * preview itself) works in rowids, so resolve once here rather than threading
 * the pair through.
 */
export function noteLibraryIdFromActionData(actionData: any): number | null {
    if (!actionData) return null;
    const libraryId = resolveLibraryRef({
        library_ref: actionData.library_ref,
        library_id: actionData.library_id,
    });
    return libraryId && libraryId > 0 ? libraryId : null;
}

// =============================================================================
// Coordinator
// =============================================================================

/**
 * What the coordinator's preview shows: the chat (its run session), the note,
 * and the approvals it was asked to show, each with the positions of its
 * edits among those the preview got. The banner answers an approval only when
 * the preview shows all of its edits, and only while the window shows that
 * chat. Kept through a dismissal, so a preview re-rendered in place (the note
 * changed under it) still answers them.
 */
let shownFor: {
    sessionId: string;
    noteKey: string;
    approvals: Array<{ actionId: string; edits: number[] }>;
} | null = null;

/** The coordinator's previews being set up, each with its chat (run session), while it is. */
const setups = new Set<{ sessionId: string }>();

/**
 * Gather all pending edit_note approvals for a note and show/update/dismiss
 * the in-editor diff preview accordingly. Fire-and-forget (async).
 *
 * Called when an approval is added or removed (the window run host), and for
 * the chat a window opens (`showDiffPreviewsOfShownChat`). The approvals are
 * those of the chat the window shows.
 */
export function updateDiffPreviewForNote(libraryId: number, zoteroKey: string): void {
    if (!isDiffPreviewLive()) return;
    const store = getStore();
    const noteKey = makeNoteKey(libraryId, zoteroKey);
    const sessionId = getSessionPort().sessionId;
    // The session's, not the window's copy: this runs while an approval is
    // being added or removed, before the window has the change.
    const allApprovals: Map<string, any> = runSessionStore().get(pendingApprovalsAtom);

    const edits: EditOperation[] = [];
    const approvals: Array<{ actionId: string; edits: number[] }> = [];
    for (const [, pa] of allApprovals) {
        if (pa.actionType !== 'edit_note' && pa.actionType !== 'edit_note_batch') continue;
        const paLib = noteLibraryIdFromActionData(pa.actionData);
        const paKey = pa.actionData?.zotero_key;
        if (paLib == null || !paKey || makeNoteKey(paLib, paKey) !== noteKey) continue;

        const own = buildPreviewableEditOperations([pa.actionData]);
        approvals.push({ actionId: pa.actionId, edits: own.map((_, index) => edits.length + index) });
        edits.push(...own);
    }

    if (edits.length === 0) {
        // Also dismiss when a show for this note is still in its async setup
        // phase (e.g. the approval was answered before the preview applied):
        // dismissDiffPreview()'s generation bump aborts the pending show.
        if (isDiffPreviewActive(libraryId, zoteroKey) || isDiffPreviewPendingFor(libraryId, zoteroKey)) {
            dismissDiffPreview();
            store.set(diffPreviewNoteKeyAtom, null);
        }
        return;
    }

    if (!isNoteInSelectedTab(libraryId, zoteroKey)) return;

    const setup = { sessionId };
    setups.add(setup);
    showDiffPreview(libraryId, zoteroKey, edits)
        .finally(() => setups.delete(setup))
        .then((shown) => {
            if (shown && getSessionPort().sessionId !== sessionId) {
                // The window opened another chat while the preview was set up.
                dismissDiffPreview();
                shown = false;
            }
            if (shown) shownFor = { sessionId, noteKey, approvals };
            getStore().set(diffPreviewNoteKeyAtom, shown ? noteKey : null);
        })
        .catch(() => {
            getStore().set(diffPreviewNoteKeyAtom, null);
        });
}

// =============================================================================
// Banner action handler
// =============================================================================

/**
 * The banner's Approve all / Reject all: answers the approvals whose edits the
 * preview shows, in the chat they belong to. Nothing is answered when the
 * window no longer shows that chat, so a preview can never answer another
 * chat's edits of the same note.
 */
async function handleBannerAction(action: string): Promise<void> {
    if (action !== 'approveAll' && action !== 'rejectAll') return;

    const approved = action === 'approveAll';
    const store = getStore();

    // Read BEFORE dismissing (dismiss clears the active preview).
    const previewKey = getPreviewNoteKey();
    const rendered = getRenderedPreviewEdits();
    const port = getSessionPort();
    const target = shownFor && previewKey
        && shownFor.sessionId === port.sessionId
        && shownFor.noteKey === makeNoteKey(previewKey.libraryId, previewKey.zoteroKey)
        ? shownFor
        : null;

    // Dismiss the preview immediately
    await dismissDiffPreview();
    store.set(diffPreviewNoteKeyAtom, null);

    if (!target || getSessionPort() !== port) {
        logger(`diffPreviewCoordinator: banner ${action} — the preview is not of the chat shown; nothing answered`, 1);
        // The window left the chat while the preview closed: its edits still
        // wait, and a window that shows the chat may show them.
        if (target) port.notePreviewReleased();
        return;
    }

    // Send the responses, then batch-remove them from the map in one update.
    // Using removePendingApprovalAtom per item would trigger
    // updateDiffPreviewForNote on each removal, which re-shows the preview for
    // the remaining (already-handled) edits.
    const chat = runSessionStore();
    const allApprovals: Map<string, any> = chat.get(pendingApprovalsAtom);
    // An approval whose edits the preview could not all place is not on
    // screen: its card still answers it.
    const editNoteIds = target.approvals
        .filter(({ actionId, edits }) => allApprovals.has(actionId)
            && edits.length > 0 && edits.every((index) => rendered?.has(index)))
        .map(({ actionId }) => actionId);
    for (const actionId of editNoteIds) store.set(sendApprovalResponseAtom, { actionId, approved });
    if (editNoteIds.length > 0) {
        chat.set(pendingApprovalsAtom, (prev: Map<string, any>) => {
            const next = new Map(prev);
            for (const id of editNoteIds) next.delete(id);
            return next;
        });
    }
    logger(`diffPreviewCoordinator: banner ${action} — ${editNoteIds.length} edit(s)`, 1);
}

/**
 * Show a preview a library write refused, once writing stops. Approvals open
 * their preview when they arrive, and nothing else would ask again. Registered
 * per window; it stops with the window.
 */
export function attachDeferredDiffPreview(runtime: WindowRuntime): void {
    const notePreviews = Zotero.Beaver?.notePreviews;
    if (!notePreviews) return;
    const stop = notePreviews.whenWritesSettle(() => {
        const refused = takePreviewRefusedDuringWrite();
        if (refused) updateDiffPreviewForNote(refused.libraryId, refused.zoteroKey);
    });
    Zotero.Beaver.runtime.addWindowCleanup(runtime, stop);
}

/**
 * Show the note previews of `approvals`' edits, once per note. A target may be
 * named portably only, so its library is resolved rather than read off the
 * numeric id.
 */
export function refreshNotePreviews(approvals: Iterable<PendingApproval>): void {
    const notes = new Map<string, { libraryId: number; zoteroKey: string }>();
    for (const approval of approvals) {
        if (approval.actionType !== 'edit_note' && approval.actionType !== 'edit_note_batch') continue;
        const libraryId = noteLibraryIdFromActionData(approval.actionData);
        const zoteroKey = approval.actionData?.zotero_key;
        if (libraryId == null || !zoteroKey) continue;
        notes.set(makeNoteKey(libraryId, zoteroKey), { libraryId, zoteroKey });
    }
    for (const { libraryId, zoteroKey } of notes.values()) updateDiffPreviewForNote(libraryId, zoteroKey);
}

/**
 * The window shows another chat (`left`: the port of the chat it showed). A
 * preview belongs to the chat whose edits it shows, so the one of the chat
 * left closes (its approvals stay pending in their chat), and the edits
 * awaiting approval in the chat now shown get theirs: also when the window
 * returns to a chat, or opens one another window shows. Once the preview of
 * the chat left has closed, another window that shows that chat may show it.
 */
export function showDiffPreviewsOfShownChat(left?: SessionPort | null): void {
    if (isDiffPreviewActive() || isDiffPreviewPending()) {
        // A pending preview with no setup of the coordinator's is its last
        // preview being rendered again (the note changed under it).
        const ofLeft = !!left && (isDiffPreviewActive() || setups.size === 0
            ? shownFor?.sessionId === left.sessionId
            : [...setups].some((setup) => setup.sessionId === left.sessionId));
        const closed = dismissDiffPreview();
        clearDiffPreviewNoteKey();
        if (ofLeft) {
            void closed.then(() => left!.notePreviewReleased())
                .catch((error) => logger(`diffPreviewCoordinator: handing the preview over failed: ${error}`, 1));
        }
    }
    const pending: Map<string, PendingApproval> = runSessionStore().get(pendingApprovalsAtom);
    refreshNotePreviews(pending.values());
}

/** The preview has ended: no note is previewed any more. */
export function clearDiffPreviewNoteKey(): void {
    getStore().set(diffPreviewNoteKeyAtom, null);
}

// Register the banner handler at module load
setOnBannerAction(handleBannerAction);

// Register dismiss handler so the atom is cleared when the preview is
// auto-dismissed (e.g., editor tab closed, sidebar closed).
setOnDismiss(() => {
    getStore().set(diffPreviewNoteKeyAtom, null);
});
