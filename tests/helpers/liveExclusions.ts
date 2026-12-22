import { getExcludedLibraries, resetExcludedLibraries } from './cacheInspector';
import { isZoteroAvailable } from './zoteroAvailability';

/** Recover an interrupted fixture without replacing any account preferences. */
export async function ensureSavedScope(): Promise<void> {
    if (!(await isZoteroAvailable())) return;
    const state = await getExcludedLibraries();
    if (!state.ok || !Array.isArray(state.test_excluded_library_ids)) {
        throw new Error('Cannot verify fixture restrictions. Reload the current development build.');
    }
    if (state.test_excluded_library_ids.length) await resetExcludedLibraries();
}
