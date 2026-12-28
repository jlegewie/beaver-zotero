import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadRepository } from '../../../src/services/threads/threadRepository';
import { threadService, setThreadAgentName } from '@beaver/agent-core/transport/threadService';
import { assertProjectAccess } from '../../../src/services/threads/projectAccess';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));

const data = { version: 1, name: 'Reading', description: null, attachments: [] } as const;
const project = { id: 'p', data, created_at: '2026-01-01', updated_at: '2026-01-01' };
const chat = { id: 't', user_id: 'me', name: 'Chat', created_at: '2026-01-01', updated_at: '2026-01-01' };
let repo: ThreadRepository;

beforeEach(() => {
    repo = new ThreadRepository();
    vi.stubGlobal('Zotero', { ...Zotero, Libraries: { userLibraryID: 1 }, Groups: { getLibraryIDFromGroupID: () => 7 },
        Beaver: { libraryScopeInitialized: true, searchableLibraryIds: [1] } });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setThreadAgentName(null);
});

describe('project storage and thread membership', () => {
    it('keeps all viewers in sync when creating, filing, unfiling and deleting', async () => {
        const post = vi.spyOn(threadService, 'post').mockResolvedValue(project);
        const patch = vi.spyOn(threadService, 'patch').mockResolvedValueOnce({ ...chat, project_id: 'p' })
            .mockResolvedValueOnce({ ...chat, project_id: null }).mockResolvedValueOnce({ ...chat, project_id: 'p' });
        vi.spyOn(threadService, 'delete').mockResolvedValue(undefined);
        const viewer = vi.fn();
        repo.subscribe(viewer);
        await repo.saveProject(null, { ...data, attachments: [] });
        expect(post).toHaveBeenCalledWith('/api/v1/projects', data, expect.objectContaining({ assertDispatch: expect.any(Function) }));
        expect(repo.getSnapshot().projects).toEqual([{ ...project, data: { version: 1, name: 'Reading' } }]);
        await repo.moveThread('t', 'p');
        expect(repo.getSnapshot().entities.get('t')?.projectId).toBe('p');
        await repo.moveThread('t', null);
        expect(patch).toHaveBeenLastCalledWith('/api/v1/threads/t/project', { project_id: null }, expect.anything());
        expect(repo.getSnapshot().entities.get('t')?.projectId).toBeNull();
        await repo.moveThread('t', 'p');
        await repo.deleteProject('p');
        const snapshot = viewer.mock.lastCall![0];
        expect(snapshot.projects).toEqual([]);
        expect(snapshot.entities.get('t')).toMatchObject({ name: 'Chat', projectId: null });
    });

    it('retries a failed list after creating a project and keeps the warning until recovery', async () => {
        const get = vi.spyOn(threadService, 'get').mockRejectedValue(new Error('offline'));
        vi.spyOn(threadService, 'post').mockResolvedValue(project);
        await repo.loadProjects();
        await repo.saveProject(null, { ...data, attachments: [] });
        expect(get).toHaveBeenCalledTimes(2);
        expect(repo.getSnapshot().projectsFailed).toBe(true);
        expect(repo.getSnapshot().projects.map(p => p.id)).toEqual(['p']);
        get.mockResolvedValueOnce([project, { ...project, id: 'q' }]);
        await repo.loadProjects(true);
        expect(repo.getSnapshot().projectsFailed).toBe(false);
        expect(repo.getSnapshot().projects.map(p => p.id)).toEqual(['p', 'q']);
    });

    it('loads full context on demand without putting it in any list snapshot', async () => {
        const summary = { ...project, data: { version: 1, name: 'Reading' } };
        const get = vi.spyOn(threadService, 'get').mockResolvedValueOnce([summary]).mockResolvedValueOnce(project);
        await repo.loadProjects();
        expect(repo.getSnapshot().projects).toEqual([summary]);
        expect(get).toHaveBeenCalledTimes(1);
        expect(await repo.getProject('p')).toEqual(project);
        expect(get).toHaveBeenLastCalledWith('/api/v1/projects/p', expect.anything());
        expect(repo.getSnapshot().projects).toEqual([summary]);
    });

    it('sends a conditional rename without re-uploading unavailable sources', async () => {
        const patch = vi.spyOn(threadService, 'patch').mockResolvedValue(project);
        const rename = { name: 'New name', updated_at: project.updated_at };
        await repo.saveProject('p', rename);
        expect(patch).toHaveBeenCalledWith('/api/v1/projects/p', rename, expect.anything());
        expect(patch.mock.calls[0][2]!.assertDispatch).not.toThrow();
    });

    it('keeps deleted projects out of late saves, moves and metadata reads', async () => {
        let finish!: () => void;
        const pending = new Promise<void>(resolve => { finish = resolve; });
        vi.spyOn(threadService, 'patch').mockImplementation(async path => {
            await pending;
            return path.includes('/projects/') ? project : { ...chat, project_id: 'p' };
        });
        vi.spyOn(threadService, 'getThread').mockImplementation(async () => {
            await pending;
            return { ...chat, id: 'cold', project_id: 'p' };
        });
        vi.spyOn(threadService, 'delete').mockResolvedValue(undefined);
        const save = repo.saveProject('p', { name: 'Updated', updated_at: project.updated_at });
        const move = repo.moveThread('t', 'p');
        const read = repo.getThread('cold');
        await repo.deleteProject('p');
        finish();
        await expect(save).rejects.toThrow('deleted');
        await move;
        expect((await read).project_id).toBeNull();
        expect(repo.getSnapshot().projects).toEqual([]);
        for (const id of ['cold', 't']) expect(repo.getSnapshot().entities.get(id)?.projectId).toBeNull();
    });

    it('never projects an old account’s project list or a late move after sign-out', async () => {
        vi.spyOn(threadService, 'get').mockResolvedValue([project]);
        vi.spyOn(threadService, 'patch').mockResolvedValue({ ...chat, project_id: 'p' });
        const loading = repo.loadProjects();
        const moving = repo.moveThread('t', 'p');
        repo.resetThreadStore();
        await Promise.all([loading, moving]);
        expect(repo.getSnapshot().projects).toEqual([]);
        expect(repo.getSnapshot().entities.size).toBe(0);
    });

    it('keeps project, profile and agent scope on every page and never mixes in other local chats', async () => {
        setThreadAgentName('beaver');
        const get = vi.spyOn(threadService, 'get').mockResolvedValueOnce({
            data: [{ ...chat, project_id: 'p' }], next_cursor: 't', has_more: true,
        }).mockResolvedValueOnce({ data: [{ ...chat, id: 'old', project_id: 'p' }], has_more: false });
        const request = { key: 'view|project:p', query: '', scope: { zoteroLocalId: 'local' }, projectId: 'p', includeOtherCount: false };
        repo.rememberNewChat('elsewhere', 'Other', 'q');
        await repo.loadThreadPage(request);
        await repo.loadMoreThreads(request);
        expect(repo.getSnapshot().views.get(request.key)?.ids).toEqual(['t', 'old']);
        for (const [url] of get.mock.calls) {
            expect(Object.fromEntries(new URLSearchParams(url.split('?')[1]))).toMatchObject({
                project_id: 'p', zotero_local_id: 'local', agent_name: 'beaver',
            });
        }
        expect(get.mock.calls[1][0]).toContain('after=t');
        repo.rememberNewChat('new', 'New', 'p');
        expect(repo.getSnapshot().views.get(request.key)?.ids).toContain('new');
    });

    it('rechecks portable library access for a retried project save', async () => {
        const post = vi.spyOn(threadService, 'post').mockResolvedValue(project);
        await repo.saveProject(null, { ...data, attachments: [
            { type: 'item', library_id: 7, library_ref: 'u', zotero_key: 'ABCD2345' },
        ] });
        const verify = post.mock.calls[0][2]!.assertDispatch!;
        expect(verify).not.toThrow();
        Zotero.Beaver.searchableLibraryIds = [];
        expect(verify).toThrow();
    });

    it('blocks group items, quotes, searches and tables even when numeric ids look local', () => {
        const ref = { library_id: 1, library_ref: 'g456', zotero_key: 'ABCD2345' };
        for (const attachment of [
            { type: 'item', ...ref }, { type: 'quote', source: ref },
            { type: 'saved_search', ...ref }, { type: 'table', reference: { key: 'g456-ABCD2345' } },
        ]) expect(() => assertProjectAccess([attachment as any])).toThrow();
    });
});
