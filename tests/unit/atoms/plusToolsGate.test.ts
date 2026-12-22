import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';

const mocks = vi.hoisted(() => ({ popups: [] as any[], setPref: vi.fn(), openPreferences: vi.fn() }));

vi.mock('../../../react/atoms/chatAccess', async () => {
    const { atom } = await import('jotai');
    return { plusToolsAccessAtom: atom<any>({ status: 'ready', model: 'beaver' }) };
});
vi.mock('../../../react/atoms/ui', async () => {
    const { atom } = await import('jotai');
    return { requestPlusToolsAtom: atom(false) };
});
vi.mock('../../../react/utils/popupMessageUtils', async () => {
    const { atom } = await import('jotai');
    return { addPopupMessageAtom: atom(null, (_get, _set, message: any) => { mocks.popups.push(message); }) };
});
vi.mock('../../../src/utils/prefs', () => ({ setPref: mocks.setPref }));
vi.mock('../../../react/ui/openPreferencesWindow', () => ({ openPreferencesWindow: mocks.openPreferences }));

import { allowActionStartAtom } from '../../../react/atoms/plusToolsGate';
import { plusToolsAccessAtom } from '../../../react/atoms/chatAccess';
import { requestPlusToolsAtom } from '../../../react/atoms/ui';

const table = { title: 'Create a research table', shortTitle: 'Compare papers', requiresPlusTools: true };

function storeWith(access: any) {
    const store = createStore();
    store.set(plusToolsAccessAtom as any, access);
    return store;
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.popups = [];
});

describe('allowActionStartAtom', () => {
    it('lets an action start when Plus Tools are ready or it does not need them', () => {
        expect(storeWith({ status: 'ready', model: 'own' }).set(allowActionStartAtom, table)).toBe(true);
        expect(storeWith({ status: 'plus-tools-off', model: 'own' }).set(allowActionStartAtom, { title: 'Summarize' })).toBe(true);
        expect(mocks.popups).toEqual([]);
    });

    it('blocks it with Plus Tools off and offers to turn them on', () => {
        const store = storeWith({ status: 'plus-tools-off', model: 'own' });
        expect(store.set(allowActionStartAtom, table)).toBe(false);
        const [popup] = mocks.popups;
        expect(popup).toMatchObject({ type: 'warning', title: 'Compare papers needs Plus Tools' });
        // The body says what to do, without repeating the title.
        expect(popup.text).toBe('Switch to the Beaver model or turn on Plus Tools in Settings, API Keys.');
        expect(popup.button.text).toBe('Turn on Plus Tools');
        popup.button.onClick();
        expect(mocks.setPref).toHaveBeenCalledWith('requestPlusTools', true);
        expect(store.get(requestPlusToolsAtom)).toBe(true);
    });

    it('blocks it without credits and offers to get some', () => {
        const store = storeWith({ status: 'no-credits', model: 'beaver', plusToolsOn: false });
        expect(store.set(allowActionStartAtom, table)).toBe(false);
        const [popup] = mocks.popups;
        expect(popup.button.text).toBe('Get credits');
        popup.button.onClick();
        expect(mocks.openPreferences).toHaveBeenCalledWith('billing');
    });

    it('asks a signed-out user to sign in', () => {
        expect(storeWith({ status: 'signed-out' }).set(allowActionStartAtom, table)).toBe(false);
        expect(mocks.popups[0]).toMatchObject({ title: 'Compare papers needs Plus Tools', text: 'Sign in to Beaver to use them.' });
        expect(mocks.popups[0].button).toBeUndefined();
    });
});

