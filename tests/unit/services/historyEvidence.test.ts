import { expect, it } from 'vitest';
import { pdfHistoryEvidence } from '../../../src/services/pdfRecovery/historyEvidence';

const current = { id: 'a', ref: 'g23', item: 'ITEM2222', key: null, libraryConfigId: 'new', canRetry: true };
const empty = { action_id: 'a', library_ref: 'g23', zotero_key: 'ITEM2222', saved_attachments: [] };
const failed = { ...empty, last_failure: { reason: 'no_pdf_found' } };
const attempt = { library_config_id: 'new', outcome: 'no_pdf', detail: 'timed_out' };
const history = { ...failed, last_library_attempt: attempt };

it('separates an empty read from unknown evidence, including old parents and libraries', () => {
    expect(pdfHistoryEvidence(current, empty)).toMatchObject({ known: true, tried: undefined, retry: 'manual' });
    for (const other of [undefined, { action_id: 'b' }, { library_ref: 'g24' }, { zotero_key: 'ITEM3333' }]) {
        expect(pdfHistoryEvidence(current, other && { ...history, ...other }))
            .toMatchObject({ known: false, tried: undefined, retry: 'manual' });
    }
});

it('suggests new routes and temporary failures while leaving exhausted routes available', () => {
    expect(pdfHistoryEvidence(current, failed).retry).toBe('suggest');
    expect(pdfHistoryEvidence(current, history)).toMatchObject({ tried: true, retry: 'suggest', previous: attempt });
    expect(pdfHistoryEvidence({ ...current, libraryConfigId: 'other' }, history))
        .toMatchObject({ tried: undefined, retry: 'suggest', previous: undefined });
    for (const change of [{ skipped: true }, { outcome: 'cancelled' }, { library_config_id: null }]) {
        const result = pdfHistoryEvidence(current, { ...failed, last_library_attempt: { ...attempt, ...change } });
        expect(result.tried).toBeFalsy();
        expect(result.previous).toBeUndefined();
        expect(result.retry).toBe('manual');
    }
    expect(pdfHistoryEvidence(current, { ...failed, last_library_attempt: { ...attempt, detail: 'no_pdf_link' } }).retry).toBe('manual');
});

it('suggests a retry after a successful library download failed to attach', () => {
    const unsaved = {
        ...empty, last_failure: { reason: 'not_saved' },
        last_library_attempt: { library_config_id: 'new', outcome: 'ok' },
    };
    expect(pdfHistoryEvidence(current, unsaved)).toMatchObject({ tried: true, retry: 'suggest' });
    expect(pdfHistoryEvidence({ ...current, session: { outcome: 'no_pdf' } }, unsaved).retry).toBe('manual');
});

it('defers to the local check, current session, running job and access limits', () => {
    for (const local of [{ key: undefined }, { key: 'FILE2222' }, { active: true }, { canRetry: false }]) {
        expect(pdfHistoryEvidence({ ...current, ...local }, history).retry).toBeUndefined();
    }
    expect(pdfHistoryEvidence({ ...current, session: { outcome: 'no_pdf' } }, history))
        .toMatchObject({ previous: undefined, retry: 'manual' });
});

it('uses retained attempts solely to suppress route suggestions on the card', () => {
    const changed = { ...current, libraryConfigId: 'other' };
    for (const localAttempt of [true, null]) {
        expect(pdfHistoryEvidence({ ...changed, localAttempt }, history)).toMatchObject({
            newRoute: false, retry: 'manual', previous: undefined, retrievedThrough: undefined,
        });
    }
    expect(pdfHistoryEvidence({ ...changed, localAttempt: false }, history).newRoute).toBe(true);
});
