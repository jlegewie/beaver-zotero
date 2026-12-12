import { store } from "../../store";
import {
    dismissDiffPreview,
    isDiffPreviewActive,
    isDiffPreviewOf,
    isDiffPreviewPending,
} from "../../utils/noteEditorDiffPreview";
import { diffPreviewNoteKeyAtom } from "../../utils/diffPreviewCoordinator";

/**
 * Dismiss the live note-edit preview, including a pending revision-guard
 * re-render, before an action is applied, rejected, or undone from any UI
 * surface.
 */
export async function dismissActiveEditNotePreview(): Promise<void> {
    if (!isDiffPreviewActive() && !isDiffPreviewPending()) return;
    await dismissDiffPreview();
    store.set(diffPreviewNoteKeyAtom, null);
}

/**
 * Dismiss the live note-edit preview if it was opened for one of `actionIds`,
 * e.g. one rejected. Matched against every action the preview was opened for,
 * shown or not: its banner's Approve all applies all of them, so it must not
 * stay open over a rejected one.
 */
export async function dismissEditNotePreviewOf(actionIds: readonly string[]): Promise<void> {
    if (isDiffPreviewOf(actionIds)) await dismissActiveEditNotePreview();
}
