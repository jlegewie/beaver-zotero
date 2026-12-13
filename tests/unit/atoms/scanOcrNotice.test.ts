import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';

const prefs = vi.hoisted(() => ({ values: {} as Record<string, unknown> }));

vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => prefs.values[key] ?? '',
    setPref: (key: string, value: unknown) => { prefs.values[key] = value; },
}));
vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return {
        ocrOnReadStateAtom: atom<'on' | 'needs_consent' | 'unavailable'>('needs_consent'),
        hasCreditPlanAtom: atom(true),
        ocrMaxPagesAtom: atom<number | null>(50),
    };
});
vi.mock('../../../react/atoms/messageComposition', async () => {
    const { atom } = await import('jotai');
    return {
        currentMessageItemsAtom: atom<any[]>([]),
        currentReaderAttachmentAtom: atom<any>(null),
        stagedReaderActionContextAtom: atom<any>(null),
        messageItemDataRevisionAtom: atom(0),
    };
});
vi.mock('../../../react/atoms/itemValidation', async () => {
    const { atom } = await import('jotai');
    return { itemValidationResultsAtom: atom(new Map()) };
});
vi.mock('../../../react/atoms/featureCredits', () => ({ filesOf: (item: any) => [item] }));
vi.mock('../../../react/utils/sourceUtils', () => ({ getDisplayNameFromItem: (item: any) => item.name }));

import { threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { scanReadsWithoutOcrAtom } from '../../../react/atoms/runActivity';
import { threadNavigationSeqAtom } from '../../../react/atoms/threadNavigation';
import { preferencesRevisionAtom } from '../../../react/atoms/preferences';
import { hasCreditPlanAtom, ocrOnReadStateAtom } from '../../../react/atoms/profile';
import { currentMessageItemsAtom, currentReaderAttachmentAtom, stagedReaderActionContextAtom } from '../../../react/atoms/messageComposition';
import { itemValidationResultsAtom } from '../../../react/atoms/itemValidation';
import {
    dismissScanOcrNoticeAtom,
    markScanOcrNoticeShownAtom,
    pickScanOcrNotice,
    scanOcrNoticeKind,
    scanOcrNoticeAtom,
    type ScanSighting,
} from '../../../react/atoms/scanOcrNotice';
import { scanOcrNoticeText } from '../../../react/components/input/ScanOcrNotice';

const sighting = (key: string, reason: 'off' | 'not_available', pageCount: number | null = 10): ScanSighting =>
    ({ key, reason, pageCount, name: () => `Paper ${key}` });

describe('scanOcrNoticeKind', () => {
    it('offers to turn OCR on while it is included and off, and the plans while it is offered without a plan', () => {
        expect(scanOcrNoticeKind({ ocrState: 'needs_consent', hasPlan: true, ocrMaxPages: 50 })).toBe('turn_on');
        expect(scanOcrNoticeKind({ ocrState: 'unavailable', hasPlan: false, ocrMaxPages: 50 })).toBe('plans');
        expect(scanOcrNoticeKind({ ocrState: 'on', hasPlan: true, ocrMaxPages: 50 })).toBeNull();
        // A subscriber, or OCR not offered at all (the rollout switch is off).
        expect(scanOcrNoticeKind({ ocrState: 'unavailable', hasPlan: true, ocrMaxPages: 50 })).toBeNull();
        expect(scanOcrNoticeKind({ ocrState: 'unavailable', hasPlan: false, ocrMaxPages: null })).toBeNull();
    });
});

describe('pickScanOcrNotice', () => {
    it('counts each scan OCR is off for once', () => {
        expect(pickScanOcrNotice('turn_on', [sighting('1-A', 'off'), sighting('1-A', 'off'), sighting('1-B', 'off'), sighting('1-C', 'not_available')], 50))
            .toEqual({ kind: 'turn_on', count: 2, name: 'Paper 1-A' });
    });

    it('points to the plans only for scans within the page limit', () => {
        expect(pickScanOcrNotice('plans', [sighting('1-A', 'not_available', 50)], 50))
            .toEqual({ kind: 'plans', count: 1, name: 'Paper 1-A' });
        // Too long for a plan's OCR, or of unknown length: a plan might not help.
        expect(pickScanOcrNotice('plans', [sighting('1-A', 'not_available', 51)], 50)).toBeNull();
        expect(pickScanOcrNotice('plans', [sighting('1-A', 'not_available', null)], 50)).toBeNull();
        expect(pickScanOcrNotice('plans', [sighting('1-A', 'off')], 50)).toBeNull();
        expect(pickScanOcrNotice('plans', [], 50)).toBeNull();
    });
});

describe('scanOcrNoticeText', () => {
    it('names one scan and counts several', () => {
        expect(scanOcrNoticeText({ kind: 'turn_on', count: 1, name: 'Smith 2020' }))
            .toBe('Smith 2020 is a scanned PDF. With OCR, Beaver can read and cite it.');
        expect(scanOcrNoticeText({ kind: 'plans', count: 2, name: 'Smith 2020' }))
            .toBe('2 PDFs in this chat are scans. Beaver plans include OCR, which lets Beaver read and cite them.');
    });
});

describe('the notice in a chat', () => {
    let store: ReturnType<typeof createStore>;
    const DAY = 24 * 60 * 60 * 1000;

    beforeEach(() => {
        prefs.values = {};
        vi.useRealTimers();
        store = createStore();
        (Zotero as any).Items = { getByLibraryAndKey: (lib: number, key: string) => ({ libraryID: lib, key, name: `Paper ${key}` }) };
    });

    /** A read in a chat the user navigated to. */
    const readIn = (runId: string) => {
        store.set(threadRunsAtom, [{ id: runId } as any]);
        store.set(threadNavigationSeqAtom, (n) => n + 1);
        store.set(scanReadsWithoutOcrAtom, [{ runId, libraryId: 1, zoteroKey: 'SCAN', reason: 'off', pageCount: 4 }]);
    };

    it('shows a background read only when the user returns to its chat', () => {
        store.set(threadRunsAtom, [{ id: 'other-run' } as any]);
        store.set(scanReadsWithoutOcrAtom, [{ runId: 'run-1', libraryId: 1, zoteroKey: 'SCAN', reason: 'off', pageCount: 4 }]);
        expect(store.get(scanOcrNoticeAtom)).toBeNull();
        store.set(threadRunsAtom, [{ id: 'run-1' } as any]);
        store.set(threadNavigationSeqAtom, (n) => n + 1);
        expect(store.get(scanOcrNoticeAtom)?.name).toBe('Paper SCAN');
    });

    it("shows for the chat's own reads, and stays in it once shown", () => {
        readIn('run-1');
        expect(store.get(scanOcrNoticeAtom)).toEqual({ kind: 'turn_on', count: 1, name: 'Paper SCAN' });
        store.set(markScanOcrNoticeShownAtom, store.get(scanOcrNoticeAtom)!.kind, store.get(threadNavigationSeqAtom));
        expect(JSON.parse(prefs.values.scanOcrNoticeShownAt as string).turn_on).toBeTruthy();
        // Shown now: it stays in this chat although its interval has started.
        expect(store.get(scanOcrNoticeAtom)?.kind).toBe('turn_on');
        // Turning OCR on ends it.
        store.set(ocrOnReadStateAtom as any, 'on');
        expect(store.get(scanOcrNoticeAtom)).toBeNull();
    });

    it('ignores a shown call from a chat the user has left', () => {
        readIn('run-1');
        const notice = store.get(scanOcrNoticeAtom)!;
        const shownIn = store.get(threadNavigationSeqAtom);
        // The user moves to a chat without scans before the composer reports the notice shown.
        store.set(threadRunsAtom, []);
        store.set(threadNavigationSeqAtom, (n) => n + 1);
        store.set(markScanOcrNoticeShownAtom, notice.kind, shownIn);
        expect(store.get(scanOcrNoticeAtom)).toBeNull();
        expect(prefs.values.scanOcrNoticeShownAt).toBeUndefined();
    });

    it('shows again only once its interval has passed, in another chat, and not after closing', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
        readIn('run-1');
        store.set(markScanOcrNoticeShownAtom, store.get(scanOcrNoticeAtom)!.kind, store.get(threadNavigationSeqAtom));
        store.set(dismissScanOcrNoticeAtom);
        expect(store.get(scanOcrNoticeAtom)).toBeNull();

        readIn('run-2');
        expect(store.get(scanOcrNoticeAtom)).toBeNull();
        vi.setSystemTime(Date.now() + 6 * DAY);
        readIn('run-3');
        expect(store.get(scanOcrNoticeAtom)).toBeNull();
        vi.setSystemTime(Date.now() + 2 * DAY);
        readIn('run-4');
        expect(store.get(scanOcrNoticeAtom)?.kind).toBe('turn_on');
    });

    it('times the plans notice apart, over a month', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
        prefs.values.scanOcrNoticeShownAt = JSON.stringify({ turn_on: new Date().toISOString() });
        store.set(ocrOnReadStateAtom as any, 'unavailable');
        store.set(hasCreditPlanAtom as any, false);
        store.set(threadRunsAtom, [{ id: 'run-1' } as any]);
        store.set(scanReadsWithoutOcrAtom, [{ runId: 'run-1', libraryId: 1, zoteroKey: 'SCAN', reason: 'not_available', pageCount: 4 }]);
        expect(store.get(scanOcrNoticeAtom)?.kind).toBe('plans');
        store.set(markScanOcrNoticeShownAtom, store.get(scanOcrNoticeAtom)!.kind, store.get(threadNavigationSeqAtom));
        store.set(threadNavigationSeqAtom, (n) => n + 1);
        vi.setSystemTime(Date.now() + 29 * DAY);
        expect(store.get(scanOcrNoticeAtom)).toBeNull();
        vi.setSystemTime(Date.now() + 2 * DAY);
        // The atom re-reads the interval when its inputs change, not as time passes.
        store.set(preferencesRevisionAtom, (n) => n + 1);
        expect(store.get(scanOcrNoticeAtom)?.kind).toBe('plans');
    });

    it('shows for an attached scan before the message is sent', () => {
        const file = { libraryID: 1, key: 'ATT', name: 'Attached' };
        store.set(currentMessageItemsAtom as any, [file]);
        store.set(itemValidationResultsAtom as any, new Map([['1-ATT', {
            state: 'unreadable', isValidating: false, statusCode: 'pdf_needs_ocr', pageCount: 3,
            attachmentInfo: { ocr_reason: 'off' },
        }]]));
        expect(store.get(scanOcrNoticeAtom)).toEqual({ kind: 'turn_on', count: 1, name: 'Paper ATT' });

        // Shown, then the scan is sent or removed: the notice goes, and its week has started.
        store.set(markScanOcrNoticeShownAtom, store.get(scanOcrNoticeAtom)!.kind, store.get(threadNavigationSeqAtom));
        store.set(currentMessageItemsAtom as any, []);
        expect(store.get(scanOcrNoticeAtom)).toBeNull();
        expect(JSON.parse(prefs.values.scanOcrNoticeShownAt as string).turn_on).toBeTruthy();
    });

    it("counts the open reader's scan, unless a staged reader action replaces it", () => {
        const scanValidation = {
            state: 'unreadable', isValidating: false, statusCode: 'pdf_needs_ocr', pageCount: 3,
            attachmentInfo: { ocr_reason: 'off' },
        };
        store.set(currentReaderAttachmentAtom as any, { libraryID: 1, key: 'READ', name: 'Reader' });
        store.set(itemValidationResultsAtom as any, new Map([['1-READ', scanValidation], ['1-STAGED', scanValidation]]));
        expect(store.get(scanOcrNoticeAtom)).toEqual({ kind: 'turn_on', count: 1, name: 'Paper READ' });

        // A reader action stages another scan into the draft: it counts, the open reader's file doesn't.
        const staged = { id: 9, libraryID: 1, key: 'STAGED', name: 'Staged' };
        store.set(currentMessageItemsAtom as any, [staged]);
        store.set(stagedReaderActionContextAtom as any, { item: staged, selection: null });
        expect(store.get(scanOcrNoticeAtom)).toEqual({ kind: 'turn_on', count: 1, name: 'Paper STAGED' });
    });

    it('counts a scan sent with an earlier message of the chat, which a run may only have viewed', () => {
        store.set(itemValidationResultsAtom as any, new Map([['1-SENT', {
            state: 'unreadable', isValidating: false, statusCode: 'pdf_needs_ocr', pageCount: 3,
            attachmentInfo: { ocr_reason: 'off' },
        }]]));
        store.set(threadRunsAtom, [{ id: 'run-1', user_prompt: { content: 'hi', attachments: [
            { type: 'source', library_id: 1, zotero_key: 'SENT' },
            { type: 'collection', library_id: 1, zotero_key: 'COLL' },
        ] } } as any]);
        expect(store.get(scanOcrNoticeAtom)).toEqual({ kind: 'turn_on', count: 1, name: 'Paper SENT' });
    });

    it('does not record a notice for a chat it is not due in', () => {
        readIn('run-1');
        store.set(markScanOcrNoticeShownAtom, 'turn_on', store.get(threadNavigationSeqAtom));
        const stamped = prefs.values.scanOcrNoticeShownAt;
        // The notice is still on screen as the user moves on: the new chat reports it.
        readIn('run-2');
        store.set(markScanOcrNoticeShownAtom, 'turn_on', store.get(threadNavigationSeqAtom));
        expect(prefs.values.scanOcrNoticeShownAt).toBe(stamped);
        expect(store.get(scanOcrNoticeAtom)).toBeNull();
    });
});
