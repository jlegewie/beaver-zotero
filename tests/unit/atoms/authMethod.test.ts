import { createStore } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prefs = vi.hoisted(() => ({ authMethod: undefined as unknown }));
vi.mock('../../../src/utils/prefs', () => ({ getPref: (key: string) => prefs[key as 'authMethod'], setPref: vi.fn() }));

const initialMethod = async (stored: unknown) => {
    prefs.authMethod = stored;
    vi.resetModules();
    const { authMethodAtom } = await import('../../../react/atoms/auth');
    return createStore().get(authMethodAtom);
};

describe('the sign-in method offered first', () => {
    beforeEach(() => { prefs.authMethod = undefined; });

    it('restores a saved password preference', async () => { expect(await initialMethod('password')).toBe('password'); });
    // The code step needs a code that was just sent; restoring it after a restart strands the user on it.
    it.each(['code', 'otp', undefined])('starts from the beginning when %s was saved', async (stored) => {
        expect(await initialMethod(stored)).toBe('initial');
    });
});
