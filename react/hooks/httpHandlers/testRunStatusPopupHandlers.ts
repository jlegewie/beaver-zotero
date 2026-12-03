/**
 * Dev-only HTTP handler for the closed-sidebar run status popup
 * (`react/components/runStatusPopup`).
 *
 * `/beaver/test/run-status-popup` draws any of the popup's states on demand,
 * without a run in that state: `{ preview: { kind: 'approval', ... } }` sets
 * the preview card, `{ clear: true }` removes it, and `{ forceVisible: true }`
 * keeps the popup on screen while the sidebar is open. The preview's own
 * controls only clear the preview. `{ completion: { runId } }` shows the real
 * completed card for a run of the open thread, so its rows can be exercised
 * without waiting for a run to finish with the sidebar closed. Every field but `kind` is optional and
 * falls back to sample copy — see `RunStatusPopupPreview`. The `batch` preview
 * draws the full approval card; combine a `running` or `approval` preview with
 * `/beaver/test/batch-progress-preview` to see live batch progress on the
 * card. Any preview takes `stack: [{ state, threadName?, label?, awaiting? }]`
 * (states: `responding`, `needs-input`, `finished`, `failed`, `interrupted`)
 * to draw other chats' cards behind it, `stack: [{ card: { kind, ... } }]`
 * to draw any preview card behind it, or `stackDepth: n` for n responding
 * ones; the `background` kind puts another chat's card in front. `{ tip: true }`
 * shows the one-time onboarding tip about the popup (`tipInPanel` overrides
 * where it goes); `{ tip: false }` removes it.
 *
 * Wired to its path in `useHttpEndpoints.ts`.
 */

import { store } from '../../store';
import { dismissFeatureTipAtom, showFeatureTipAtom } from '../../atoms/featureTips';
import {
    runStatusPopupCompletionAtom,
    runStatusPopupForceVisibleAtom,
    runStatusPopupPreviewAtom,
    type RunStatusPopupPreview,
    type RunStatusPopupPreviewCard,
} from '../../atoms/runStatusPopup';

const PREVIEW_KINDS = new Set<RunStatusPopupPreview['kind']>([
    'running', 'table', 'approval', 'credit', 'batch', 'question', 'completed', 'background',
]);

const STACK_STATES = new Set(['responding', 'needs-input', 'finished', 'failed', 'interrupted']);

const OUTCOMES = new Set(['completed', 'error', 'canceled']);

/** Throws on a card the preview cannot draw: an unknown kind, or an unknown state or outcome of its kind. */
function validateCard(card: RunStatusPopupPreviewCard | undefined, where: string): void {
    if (!PREVIEW_KINDS.has(card?.kind as RunStatusPopupPreviewCard['kind'])) {
        throw new Error(`Unknown preview kind${where}: ${String(card?.kind)}`);
    }
    if (card?.kind === 'background' && card.state !== undefined && !STACK_STATES.has(card.state)) {
        throw new Error(`Unknown state${where}: ${String(card.state)}`);
    }
    if (card?.kind === 'completed' && card.outcome !== undefined && !OUTCOMES.has(card.outcome)) {
        throw new Error(`Unknown outcome${where}: ${String(card.outcome)}`);
    }
}

/** Throws on anything the preview cannot draw, front or behind, before it reaches the popup. */
function validatePreview(preview: RunStatusPopupPreview): void {
    validateCard(preview, '');
    if (preview.stack !== undefined && !Array.isArray(preview.stack)) {
        throw new Error('Preview stack must be an array');
    }
    for (const [index, item] of (preview.stack ?? []).entries()) {
        if (item && typeof item === 'object' && 'card' in item) {
            validateCard(item.card, ` in stack[${index}].card`);
        } else if (!STACK_STATES.has((item as { state?: unknown })?.state as string)) {
            throw new Error(`Unknown state in stack[${index}]: ${String((item as { state?: unknown })?.state)}`);
        }
    }
}

export async function handleTestRunStatusPopupHttpRequest(request: any): Promise<any> {
    if (request?.clear) {
        store.set(runStatusPopupPreviewAtom, null);
        store.set(runStatusPopupForceVisibleAtom, false);
    }
    if (typeof request?.forceVisible === 'boolean') {
        store.set(runStatusPopupForceVisibleAtom, request.forceVisible);
    }
    if (request?.tip === true) {
        store.set(showFeatureTipAtom, 'run-status-popup', {
            force: true,
            inPanel: typeof request.tipInPanel === 'boolean' ? request.tipInPanel : undefined,
        });
    } else if (request?.tip === false) {
        store.set(dismissFeatureTipAtom, 'run-status-popup');
    }
    if (request?.clearCompletion) {
        store.set(runStatusPopupCompletionAtom, null);
    }
    // Draw the completed card for a run of the open thread, as if it had just
    // finished while the sidebar was closed; its rows act on the real run.
    if (typeof request?.completion?.runId === 'string') {
        store.set(runStatusPopupCompletionAtom, { runId: request.completion.runId, completedAt: Date.now() });
    }
    if (request?.preview) {
        const preview = request.preview as RunStatusPopupPreview;
        validatePreview(preview);
        store.set(runStatusPopupPreviewAtom, preview);
    }
    return {
        preview: store.get(runStatusPopupPreviewAtom),
        forceVisible: store.get(runStatusPopupForceVisibleAtom),
        completion: store.get(runStatusPopupCompletionAtom),
    };
}
