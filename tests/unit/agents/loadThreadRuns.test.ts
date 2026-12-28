import { beforeEach, describe, expect, it, vi } from 'vitest';

// The loader's only dependency is the runs REST call; stubbing it keeps the
// supabase-backed transport out of the import graph.
const getThreadRunsMock = vi.fn();
vi.mock('@beaver/agent-core/transport/agentService', () => ({
    agentRunService: { getThreadRuns: (...args: unknown[]) => getThreadRunsMock(...args) },
}));

import type { AgentRun, ModelMessage } from '@beaver/agent-core/agents/types';
import { collectCitationKeys, getCitationMarkerBaseKeys } from '@beaver/agent-core/citations/atoms';
import { promptForServer } from '@beaver/agent-core/protocol/promptContext';
import { loadThreadRuns } from '@beaver/agent-core/run-state/loadThreadRuns';
import { getCitationKey, type Citation, type CitationOrigin } from '@beaver/agent-core/types/citations';

function makeRun(id: string, overrides: Partial<AgentRun> = {}): AgentRun {
    return {
        id,
        user_id: 'user-1',
        thread_id: 'thread-1',
        agent_name: 'beaver',
        user_prompt: { content: '', is_resume: false },
        status: 'completed',
        model_messages: [],
        created_at: '2024-01-01T00:00:00Z',
        completed_at: '2024-01-01T00:01:00Z',
        consent_to_share: false,
        model_name: 'gpt-5',
        ...overrides,
    };
}

function toolCallMessage(calls: { id: string; args: any; name?: string }[]): ModelMessage {
    return {
        kind: 'response',
        parts: calls.map(call => ({
            part_kind: 'tool-call' as const,
            tool_name: call.name ?? 'search_library',
            args: call.args,
            tool_call_id: call.id,
        })),
    } as ModelMessage;
}

function toolReturnMessage(returns: { id: string; content?: any; name?: string }[]): ModelMessage {
    return {
        kind: 'request',
        parts: returns.map(ret => ({
            part_kind: 'tool-return' as const,
            tool_name: ret.name ?? 'search_library',
            content: ret.content ?? 'ok',
            tool_call_id: ret.id,
        })),
    } as ModelMessage;
}

describe('loadThreadRuns', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getThreadRunsMock.mockResolvedValue({ runs: [], agent_actions: null });
    });

    it('requests the thread runs with their agent actions and passes them back untouched', async () => {
        const actions = [{ id: 'action-1' }];
        getThreadRunsMock.mockResolvedValue({ runs: [makeRun('run-1')], agent_actions: actions });

        const result = await loadThreadRuns('thread-1');

        expect(getThreadRunsMock).toHaveBeenCalledWith('thread-1', true);
        expect(result.agentActions).toBe(actions);
    });

    it('retries a saved legacy prompt without losing the reader, filters, explicit images or quotes', async () => {
        const reader_state = { library_id: 1, zotero_key: 'SOURCE12', current_page: 5 };
        const source = { type: 'source', library_id: 1, zotero_key: 'SOURCE12' };
        const quote = { type: 'quote', source: reader_state, text: 'A passage', quote_id: 'quote' };
        const image = { type: 'annotation', annotation_type: 'image', image_base64: 'AQID' };
        const filters = { libraries: null, collections: null, tags: [{ name: 'papers' }] };
        const saved = {
            content: 'Explain',
            application_state: {
                current_view: 'file_reader', reader_state,
                libraries: [{ library_id: 1 }], indexing_status: { is_complete: true }, interface_language: 'de', time_zone: 'UTC',
            },
            filters,
            attachments: [{ ...source, include: 'fulltext', chunk_ids: [], custom_content: null }, quote, image],
        };
        getThreadRunsMock.mockResolvedValue({ runs: [makeRun('run-1', { user_prompt: saved as any })] });
        const { runs } = await loadThreadRuns('thread-1');
        const retry = promptForServer(runs[0].user_prompt, true);
        expect(retry).toEqual({
            content: saved.content, filters, attachments: [source, quote, image],
            application_state: { kind: 'zotero', current_view: 'file_reader', reader_state },
            library_context: { libraries: [{ library_id: 1 }], indexing_status: { is_complete: true } },
            client_context: { interface_language: 'de', time_zone: 'UTC' },
        });
        expect(promptForServer(runs[0].user_prompt).application_state).toEqual({ ...saved.application_state, kind: 'zotero' });
        expect(saved.attachments[0]).toHaveProperty('include', 'fulltext');
        expect(saved.application_state).not.toHaveProperty('kind');
    });

    it.each([true, false])('treats an empty legacy list as unknown on retry (split support %s)', supports => {
        const indexing_status = { is_complete: true };
        const application_state = { current_view: 'library', libraries: [], indexing_status };
        const saved = { content: 'Question', application_state };
        const retry = promptForServer(saved as any, supports);
        expect(retry.library_context).toEqual({ indexing_status });
        expect(retry.application_state).toEqual({
            kind: 'zotero', current_view: 'library', ...(!supports && { indexing_status }),
        });
        expect(application_state.libraries).toEqual([]);
        const explicit = { ...saved, library_context: { libraries: [], indexing_status } };
        const known = promptForServer(explicit as any, supports);
        expect(known.library_context).toEqual(explicit.library_context);
        expect(known.application_state).toEqual({
            kind: 'zotero', current_view: 'library', ...(!supports && explicit.library_context),
        });
    });

    it('prefers split context to stale saved mirrors, even for an empty library list', () => {
        const ui = { kind: 'zotero', current_view: 'library' } as const;
        const saved = {
            content: 'Question',
            application_state: { ...ui, libraries: [{ library_id: 9 }], indexing_status: { is_complete: true }, time_zone: 'UTC' },
            library_context: { libraries: [] },
            client_context: { interface_language: 'de' },
        };
        expect(promptForServer(saved, true).application_state).toEqual(ui);
        expect(promptForServer(saved).application_state).toEqual({ ...ui, libraries: [], interface_language: 'de' });

        const incomplete = { ...saved, library_context: { libraries: null, indexing_status: null } };
        const retry = promptForServer(incomplete as any);
        expect(retry.library_context).toEqual({});
        expect(retry.application_state).not.toHaveProperty('libraries');
    });

    it('does not invent context for resumes or an unreported library scope', () => {
        const resume = { content: '', is_resume: true, resumes_run_id: 'run-1' };
        expect(promptForServer(resume)).toEqual(resume);
        for (const libraries of [null, []]) {
            const unknown = { content: 'Question', application_state: { current_view: 'library', libraries } };
            expect(promptForServer(unknown as any, true)).toEqual({
                content: 'Question', application_state: { kind: 'zotero', current_view: 'library' },
            });
        }
    });

    it('normalizes missing admission metadata to an unknown state', async () => {
        const result = await loadThreadRuns('thread-1');
        expect(result.tailRunId).toBeNull();
        expect(result.activity).toEqual({ state: 'unknown', run_id: null });
    });

    it('hydrates a supplied settlement snapshot without fetching it again', async () => {
        const onToolReturn = vi.fn();
        const history = {
            runs: [makeRun('run-1', { model_messages: [
                toolCallMessage([{ id: 'call', args: { query: 'rain' } }]),
                toolReturnMessage([{ id: 'call' }]),
            ] })],
            agent_actions: null,
            tail_run_id: 'run-1',
            activity: { state: 'idle' as const, run_id: null },
        };
        const result = await loadThreadRuns('thread-1', { history, onToolReturn });
        expect(getThreadRunsMock).not.toHaveBeenCalled();
        expect(result.tailRunId).toBe('run-1');
        expect(onToolReturn).toHaveBeenCalledWith(expect.objectContaining({ tool_call_id: 'call' }), { query: 'rain' });
    });

    it('marks a stale in_progress run canceled and stamps a completion time', async () => {
        getThreadRunsMock.mockResolvedValue({
            runs: [
                makeRun('run-1', { status: 'in_progress', completed_at: undefined }),
                makeRun('run-2', { status: 'in_progress', completed_at: '2024-02-02T00:00:00Z' }),
                makeRun('run-3', { status: 'error' }),
            ],
            agent_actions: null,
        });

        const { runs } = await loadThreadRuns('thread-1');

        expect(runs.map(run => run.status)).toEqual(['canceled', 'canceled', 'error']);
        expect(runs[0].completed_at).toBeTruthy();
        // An in_progress run that already carries a completion time keeps it
        expect(runs[1].completed_at).toBe('2024-02-02T00:00:00Z');
    });

    it('collects every run\'s citations in order, each stamped with its run id', async () => {
        getThreadRunsMock.mockResolvedValue({
            runs: [
                makeRun('run-1', { metadata: { citations: [{ citation_id: 'c1' }, { citation_id: 'c2' }] } as any }),
                makeRun('run-2', { metadata: undefined }),
                makeRun('run-3', { metadata: { citations: [{ citation_id: 'c3' }] } as any }),
            ],
            agent_actions: null,
        });

        const { citations } = await loadThreadRuns('thread-1');

        expect(citations).toEqual([
            { citation_id: 'c1', run_id: 'run-1' },
            { citation_id: 'c2', run_id: 'run-1' },
            { citation_id: 'c3', run_id: 'run-3' },
        ]);
    });

    it('keeps provenance scoped to each saved citation without changing lookup or marker keys', async () => {
        const unbound: Citation = {
            citation_id: 'c1',
            resolved_ref: { kind: 'zotero', library_id: 1, library_ref: 'u', zotero_key: 'ITEM0001' },
        };
        const origin: CitationOrigin = { local_user_key: 'profile-a' };
        const bound = { ...unbound, origin };
        const passage = { ...bound, origin: { ...origin, zotero_user_id: '42', extract_schema_version: '4' } };
        const otherInstall = { ...bound, origin: { local_user_key: 'profile-b', zotero_user_id: '42' } };
        const { citations, runs } = await loadThreadRuns('thread-1', {
            history: {
                runs: [
                    makeRun('run-1', { metadata: { citations: [unbound] } }),
                    makeRun('run-2', { metadata: { citations: [bound] } }),
                    makeRun('run-3', { user_id: 'saved-owner', metadata: { citations: [passage] } }),
                    makeRun('run-4', { metadata: { citations: [otherInstall] } }),
                ],
                agent_actions: null,
            },
        });

        expect(runs.map(run => run.user_id)).toEqual(['user-1', 'user-1', 'saved-owner', 'user-1']);
        expect(citations).toStrictEqual([
            { ...unbound, run_id: 'run-1' },
            { ...bound, run_id: 'run-2' },
            { ...passage, run_id: 'run-3' },
            { ...otherInstall, run_id: 'run-4' },
        ]);
        for (const citation of citations.slice(1)) {
            expect(getCitationKey(citation)).toBe(getCitationKey(unbound));
            expect(collectCitationKeys(citation)).toEqual(collectCitationKeys(unbound));
            expect(getCitationMarkerBaseKeys(citation)).toEqual(getCitationMarkerBaseKeys(unbound));
        }
    });

    it('does not infer provenance from legacy fields, raw tags or run metadata', async () => {
        const legacy = {
            citation_id: 'old',
            resolved_ref: { kind: 'zotero', library_id: 1, zotero_key: 'ITEM0001' },
            word_origin: { account_id: 'user-1', local_user_key: 'profile-a' },
            raw_tag: '<citation id="1-ITEM0001" local_user_key="profile-b"/>',
        } as const;
        const metadata = {
            origin: legacy.word_origin,
            citations: [
                legacy,
                { citation_id: 'invalid', invalid: true },
                { citation_id: 'external', resolved_ref: { kind: 'external' as const, external_id: 'W1' } },
            ],
        };
        // An older response missing the run owner must remain unbound even if
        // an account ID is present on a legacy citation.
        const saved = makeRun('run-1', { metadata });
        Reflect.deleteProperty(saved, 'user_id');
        const { citations, runs } = await loadThreadRuns('thread-1', {
            history: { runs: [saved], agent_actions: null },
        });

        expect(runs[0]).not.toHaveProperty('user_id');
        expect(citations.map(citation => citation.citation_id)).toEqual(['old', 'invalid', 'external']);
        for (const citation of citations) expect(citation).not.toHaveProperty('origin');
    });

    it('invokes the handler once per tool-return part, in run and message order', async () => {
        getThreadRunsMock.mockResolvedValue({
            runs: [
                makeRun('run-1', {
                    model_messages: [
                        toolCallMessage([{ id: 'call-1', args: null }]),
                        toolReturnMessage([{ id: 'call-1' }]),
                        // A retry-prompt part shares the shape of a tool return
                        // but must not be visited.
                        { kind: 'request', parts: [{ part_kind: 'retry-prompt', tool_name: 'x', content: 'retry', tool_call_id: 'call-1' }] } as ModelMessage,
                    ],
                }),
                makeRun('run-2', {
                    model_messages: [
                        toolReturnMessage([{ id: 'call-2' }, { id: 'call-3' }]),
                    ],
                }),
            ],
            agent_actions: null,
        });

        const seen: string[] = [];
        await loadThreadRuns('thread-1', {
            onToolReturn: (part) => {
                seen.push(part.tool_call_id);
            },
        });

        expect(seen).toEqual(['call-1', 'call-2', 'call-3']);
    });

    it('hands each tool return the args of its originating tool call', async () => {
        getThreadRunsMock.mockResolvedValue({
            runs: [
                makeRun('run-1', {
                    model_messages: [
                        toolCallMessage([
                            { id: 'call-1', args: { query: 'first' } },
                            { id: 'call-2', args: '{"raw":"string args"}' },
                        ]),
                        toolReturnMessage([{ id: 'call-1' }, { id: 'call-2' }]),
                    ],
                }),
                // A return whose call lives in an earlier run still resolves:
                // the args map spans the whole thread.
                makeRun('run-2', { model_messages: [toolReturnMessage([{ id: 'call-1' }, { id: 'orphan' }])] }),
            ],
            agent_actions: null,
        });

        const seen: [string, unknown][] = [];
        await loadThreadRuns('thread-1', {
            onToolReturn: (part, toolCallArgs) => {
                seen.push([part.tool_call_id, toolCallArgs]);
            },
        });

        expect(seen).toEqual([
            ['call-1', { query: 'first' }],
            ['call-2', '{"raw":"string args"}'],
            ['call-1', { query: 'first' }],
            ['orphan', undefined],
        ]);
    });

    it('awaits each handler before visiting the next part', async () => {
        getThreadRunsMock.mockResolvedValue({
            runs: [makeRun('run-1', { model_messages: [toolReturnMessage([{ id: 'a' }, { id: 'b' }])] })],
            agent_actions: null,
        });

        const events: string[] = [];
        await loadThreadRuns('thread-1', {
            onToolReturn: async (part) => {
                events.push(`start:${part.tool_call_id}`);
                await Promise.resolve();
                events.push(`end:${part.tool_call_id}`);
            },
        });

        expect(events).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
    });

    it('puts a part the handler replaces in place, copying only what contains it', async () => {
        const untouched = makeRun('run-1', { model_messages: [toolReturnMessage([{ id: 'a' }])] });
        const upgraded = makeRun('run-2', {
            model_messages: [toolCallMessage([{ id: 'b', args: {} }]), toolReturnMessage([{ id: 'b' }, { id: 'c' }])],
        });
        getThreadRunsMock.mockResolvedValue({ runs: [untouched, upgraded], agent_actions: null });
        const original = upgraded.model_messages[1];

        const result = await loadThreadRuns('thread-1', {
            onToolReturn: (part) => part.tool_call_id === 'b' ? { ...part, content: 'upgraded' } : undefined,
        });

        expect(result.runs[0]).toBe(untouched);
        const [call, returns] = result.runs[1].model_messages;
        expect(call).toBe(upgraded.model_messages[0]);
        expect(returns.parts.map(part => (part as { content: unknown }).content)).toEqual(['upgraded', 'ok']);
        expect(returns.parts[1]).toBe(original.parts[1]);
        // The loaded history is left as the server sent it.
        expect((original.parts[0] as { content: unknown }).content).toBe('ok');
        expect(upgraded.model_messages[1]).toBe(original);
    });

    it('returns empty state for a thread with no runs and never calls the handler', async () => {
        const onToolReturn = vi.fn();

        const result = await loadThreadRuns('thread-1', { onToolReturn });

        expect(result.runs).toEqual([]);
        expect(result.citations).toEqual([]);
        expect(result.agentActions).toBeNull();
        expect(onToolReturn).not.toHaveBeenCalled();
    });
});

it.each(["active", "expired", "idle"])(
    "preserves the server tail and %s activity independently of rendered runs",
    async (state) => {
        getThreadRunsMock.mockResolvedValue({
            runs: [],
            agent_actions: null,
            tail_run_id: "hidden-tail",
            activity: { state, run_id: state === "idle" ? null : "reserved" },
        });
        const loaded = await loadThreadRuns("thread");
        expect(loaded.tailRunId).toBe("hidden-tail");
        expect(loaded.activity).toEqual({
            state,
            run_id: state === "idle" ? null : "reserved",
        });
    },
);

it('hydrates collection attachments at the history boundary without mutating the transport data', async () => {
    const attachment = { type: 'collection', collection_id: 'g12345-SAMEKEY1', name: 'Inbox' };
    const source = makeRun('run-1', { user_prompt: { content: '', attachments: [attachment] } as any });
    const { runs } = await loadThreadRuns('thread-1', { history: { runs: [source], agent_actions: null } as any });
    expect(runs[0].user_prompt.attachments?.[0]).toMatchObject({ library_ref: 'g12345', zotero_key: 'SAMEKEY1' });
    expect(source.user_prompt.attachments?.[0]).toBe(attachment);
    expect(attachment).not.toHaveProperty('zotero_key');
});
