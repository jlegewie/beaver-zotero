/**
 * The dev endpoint that draws the closed-sidebar status popup's states:
 * it refuses a preview it cannot draw before the popup renders it.
 */
import { createStore } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ store: null as any }));

vi.mock('../../../../react/store', () => ({
    get store() { return mocks.store; },
}));
vi.mock('../../../../react/atoms/featureTips', async () => {
    const { atom } = await import('jotai');
    return { showFeatureTipAtom: atom(null, () => {}), dismissFeatureTipAtom: atom(null, () => {}) };
});

import { runStatusPopupPreviewAtom } from '../../../../react/atoms/runStatusPopup';
import { handleTestRunStatusPopupHttpRequest } from '../../../../react/hooks/httpHandlers/testRunStatusPopupHandlers';

beforeEach(() => {
    mocks.store = createStore();
});

describe('the run status popup preview endpoint', () => {
    it('stores a preview with cards behind it', async () => {
        const preview = { kind: 'approval', stack: [{ card: { kind: 'table' } }, { state: 'finished' }] };
        await handleTestRunStatusPopupHttpRequest({ preview });
        expect(mocks.store.get(runStatusPopupPreviewAtom)).toEqual(preview);
    });

    it('refuses an unknown kind in front or behind, and keeps the preview it had', async () => {
        await expect(handleTestRunStatusPopupHttpRequest({ preview: { kind: 'tabel' } })).rejects.toThrow('Unknown preview kind: tabel');
        await expect(handleTestRunStatusPopupHttpRequest({ preview: { kind: 'running', stack: [{ card: { kind: 'tabel' } }] } }))
            .rejects.toThrow('stack[0].card');
        await expect(handleTestRunStatusPopupHttpRequest({ preview: { kind: 'running', stack: [{ state: 'done' }] } }))
            .rejects.toThrow('Unknown state in stack[0]: done');
        expect(mocks.store.get(runStatusPopupPreviewAtom)).toBeNull();
    });

    it('refuses a card behind with a state or outcome its kind does not have', async () => {
        await expect(handleTestRunStatusPopupHttpRequest({ preview: { kind: 'running', stack: [{ card: { kind: 'background', state: 'done' } }] } }))
            .rejects.toThrow('Unknown state in stack[0].card: done');
        await expect(handleTestRunStatusPopupHttpRequest({ preview: { kind: 'running', stack: [{ card: { kind: 'completed', outcome: 'ok' } }] } }))
            .rejects.toThrow('Unknown outcome in stack[0].card: ok');
        await expect(handleTestRunStatusPopupHttpRequest({ preview: { kind: 'completed', outcome: 'ok' } }))
            .rejects.toThrow('Unknown outcome: ok');
        expect(mocks.store.get(runStatusPopupPreviewAtom)).toBeNull();
    });
});
