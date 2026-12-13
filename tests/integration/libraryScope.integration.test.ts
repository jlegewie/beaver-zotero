import { expect, it } from 'vitest';
import { getExcludedLibraries, resetExcludedLibraries, setExcludedLibraries } from '../helpers/cacheInspector';
import { isZoteroAvailable, skipIfNoZotero } from '../helpers/zoteroAvailability';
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
