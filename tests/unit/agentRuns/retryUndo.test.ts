/**
 * "Undo & Retry" undoes every change in the library of the runs it removes:
 * applied actions, and actions in error that kept their result (a write the
 * server did not record, an undo that failed). The confirmation lists the
 * same actions (`retryUndoes`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { retryUndoes, undoAppliedActions } from '../../../src/services/agentRuns/undoAppliedActions';

const run = vi.fn(async () => undefined);

beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).Zotero.Beaver = { ...((globalThis as any).Zotero.Beaver ?? {}), libraryOperations: { run } };
});

const collection = (id: string, status: AgentAction['status'], result_data?: Record<string, unknown>): AgentAction => ({
    id,
    run_id: 'run-1',
    toolcall_id: `call-${id}`,
    action_type: 'create_collection',
    status,
    proposed_data: { name: id },
    ...(result_data ? { result_data } : {}),
} as AgentAction);

const context = { mutation: {}, noteContext: () => ({ threadId: 'thread-1', externalRefs: {}, externalItemMapping: {} }) };

describe('the changes a retry undoes', () => {
    it('include an action in error that kept its change, as well as an applied one', () => {
        expect(retryUndoes(collection('applied', 'applied', { collection_key: 'AAAA1111' }))).toBe(true);
        expect(retryUndoes(collection('kept', 'error', { collection_key: 'BBBB2222' }))).toBe(true);
    });

    it('leave out actions with nothing in the library', () => {
        expect(retryUndoes(collection('failed', 'error'))).toBe(false);
        expect(retryUndoes(collection('pending', 'pending'))).toBe(false);
        expect(retryUndoes(collection('undone', 'undone'))).toBe(false);
        expect(retryUndoes(collection('rejected', 'rejected'))).toBe(false);
    });

    it('leave out an annotation action whose result names nothing it created', () => {
        const annotations = (result_data: Record<string, unknown>): AgentAction => ({
            ...collection('notes', 'error', result_data),
            action_type: 'create_highlight_annotations',
        } as AgentAction);
        expect(retryUndoes(annotations({ created: [{ zotero_key: 'ANNO1111' }] }))).toBe(true);
        expect(retryUndoes(annotations({ created: [] }))).toBe(false);
    });

    it('are all undone by Undo & Retry, newest first, the one in error included', async () => {
        await undoAppliedActions([
            collection('applied', 'applied', { collection_key: 'AAAA1111' }),
            collection('kept', 'error', { collection_key: 'BBBB2222' }),
            collection('failed', 'error'),
        ], context);

        expect(run.mock.calls.map(([name, [action]]: any) => [name, action.id])).toEqual([
            ['undoCreateCollectionAction', 'kept'],
            ['undoCreateCollectionAction', 'applied'],
        ]);
    });

    it('undo a merge after the merges that started from the links it rewrote', async () => {
        const merge = (id: string, created_at: string, before: string[], after: string[]): AgentAction => ({
            ...collection(id, 'applied', {
                changes: [{
                    item_id: 'u-AAAA1111',
                    before: { relations: { 'dc:relation': before } },
                    after: { relations: { 'dc:relation': after } },
                }],
            }),
            action_type: 'merge_items',
            created_at,
        } as AgentAction);
        // Created together and applied first, second, third.
        await undoAppliedActions([
            merge('third', '2027-01-01T00:00:01Z', ['C'], ['D']),
            merge('first', '2027-01-01T00:00:03Z', ['A'], ['B']),
            merge('second', '2027-01-01T00:00:02Z', ['B'], ['C']),
        ], context);

        expect(run.mock.calls.map(([, [action]]: any) => action.id)).toEqual(['third', 'second', 'first']);
    });

    it('hold a merge back without moving its dependent ahead of a later edit', async () => {
        const at = (action: AgentAction, created_at: string) => ({ ...action, created_at }) as AgentAction;
        const merge = (id: string, before: string[], after: string[]) => ({
            ...collection(id, 'applied', {
                changes: [{ item_id: 'u-AAAA1111', before: { relations: { r: before } }, after: { relations: { r: after } } }],
            }),
            action_type: 'merge_items',
        } as AgentAction);
        await undoAppliedActions([
            at(merge('dependent', ['B'], ['C']), '2027-01-01T00:00:01Z'),
            at(collection('edit', 'applied', { collection_key: 'AAAA1111' }), '2027-01-01T00:00:02Z'),
            at(merge('base', ['A'], ['B']), '2027-01-01T00:00:03Z'),
        ], context);

        expect(run.mock.calls.map(([, [action]]: any) => action.id)).toEqual(['edit', 'dependent', 'base']);
    });
});
