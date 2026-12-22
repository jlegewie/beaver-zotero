import { expect, it } from 'vitest';
import { getExcludedLibraries, resetExcludedLibraries, setExcludedLibraries } from '../helpers/cacheInspector';
import { isZoteroAvailable, skipIfNoZotero } from '../helpers/zoteroAvailability';
import { createNote, deleteNote } from '../live/helpers/noteTestClient';
import { post } from '../helpers/zoteroHttpClient';

it('restricts a fixture without changing saved exclusions and resets to the current scope', async (ctx) => {
    skipIfNoZotero(ctx, await isZoteroAvailable());
    const before = await getExcludedLibraries();
    expect(before.test_excluded_library_ids).toEqual([]);
    const id = before.local_library_ids[0];
    expect(id).toBeDefined();
    try {
        const restricted = await setExcludedLibraries([id]);
        expect(restricted.ok).toBe(true);
        expect(restricted.excluded_libraries).toEqual(before.excluded_libraries);
        expect(restricted.searchable_library_ids).toEqual(before.searchable_library_ids.filter(other => other !== id));
        for (const invalid of [{ excluded_libraries: [] }, { exclude_library_ids: [] }, { exclude_library_ids: [id, -1] }]) {
            expect(await post('/beaver/test/excluded-libraries', { action: 'set', ...invalid })).toMatchObject({ ok: false });
        }
        expect((await getExcludedLibraries()).test_excluded_library_ids).toEqual([id]);
    } finally {
        await resetExcludedLibraries();
    }
    expect(await getExcludedLibraries()).toEqual(before);
});

it('blocks a previously readable note until the test restriction is reset', async (ctx) => {
    skipIfNoZotero(ctx, await isZoteroAvailable());
    const before = await getExcludedLibraries();
    const id = Number(process.env.ZOTERO_TEST_LIBRARY_ID ?? 1);
    if (!before.searchable_library_ids.includes(id)) ctx.skip('Requires a searchable test library');
    expect(before.test_excluded_library_ids).toEqual([]);
    const note = await createNote({ library_id: id, html: '<p>Scope fixture</p><p>Private text</p>' });
    expect(note.zotero_key, note.error).toBeTruthy();
    const read = () => post<{ success: boolean; content?: string; error?: string }>(
        '/beaver/note/read', { note_id: `${id}-${note.zotero_key}` },
    );
    try {
        expect((await read()).content).toContain('Private text');
        try {
            expect((await setExcludedLibraries([id])).ok).toBe(true);
            const blocked = await read();
            expect(blocked).toMatchObject({ success: false, error: expect.stringContaining('excluded from Beaver') });
            expect(blocked.content).toBeFalsy();
        } finally {
            await resetExcludedLibraries();
        }
        expect((await read()).content).toContain('Private text');
    } finally {
        await deleteNote(id, note.zotero_key);
    }
});
