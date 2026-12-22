import { afterEach, expect, it, vi } from 'vitest';
import { validateItem, validateRegularItem } from '../helpers/cacheInspector';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it.each([validateItem, validateRegularItem])('aborts stalled %s requests at the requested timeout', async (validate) => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', (_: string, { signal }: RequestInit) => new Promise((_, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason));
    }));
    const result = expect(validate(1, 'TESTKEY1', { timeout: 50 })).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(50);
    await result;
});
