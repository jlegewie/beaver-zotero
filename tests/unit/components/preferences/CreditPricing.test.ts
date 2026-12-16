// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPref } from '../../../../src/utils/prefs';
import { activePreferencePageTabAtom, requestPlusToolsAtom } from '../../../../react/atoms/ui';
import { remainingBeaverCreditsAtom } from '../../../../react/atoms/profile';
import { CreditPricing } from '../../../../react/components/preferences/CreditPricing';
import PlusToolsSection from '../../../../react/components/preferences/PlusToolsSection';

vi.mock('../../../../src/utils/prefs', () => ({ setPref: vi.fn() }));
vi.mock('../../../../react/atoms/ui', async () => {
    const { atom } = await import('jotai');
    return { activePreferencePageTabAtom: atom('models'), requestPlusToolsAtom: atom(false) };
});
vi.mock('../../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return { remainingBeaverCreditsAtom: atom(0) };
});

describe('credit pricing in settings', () => {
    let store: ReturnType<typeof createStore>;
    let container: HTMLDivElement;
    let root: ReturnType<typeof createRoot>;
    beforeEach(() => {
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
        vi.clearAllMocks();
        store = createStore();
        container = document.createElement('div');
        root = createRoot(container);
    });
    afterEach(() => {
        act(() => root.unmount());
        vi.unstubAllGlobals();
    });

    it('explains the shared file allowance, batch maximum and separate per-item rates', () => {
        act(() => root.render(React.createElement(CreditPricing)));
        const details = container.querySelector('details')!;
        act(() => details.querySelector('summary')!.click());
        expect(details.open).toBe(true);
        const text = container.textContent!;
        expect(text).toContain('1 credit with the Beaver model');
        expect(text).toContain('0.25 Beaver credits');
        expect(text).toContain('no Beaver credits');
        expect(text).toContain('Reading files costs nothing extra');
        expect(text).toContain('passages to highlight share an allowance of 5 files per question');
        expect(text).toContain('Each file counts once, only if processed successfully');
        expect(text).toContain('additional group of up to 5 files costs 1 credit');
        expect(text).toContain('maximum total');
        expect(text).toContain('earlier batches');
        expect(text).toContain('final charge can be lower');
        expect(text).toContain('0.2 credits for the full document or 0.05 credits for the title and abstract only');
        expect(text).not.toMatch(/\bsearch|tokens?|steps?|context/i);
    });

    it.each([
        [true, 2, 'Disable'],
        [false, 2, 'Enable'],
        [true, 0, 'Get credits'],
        [false, 0, 'Get credits'],
    ] as const)('keeps Plus Tools controls with enabled=%s and balance=%i', (enabled, balance, label) => {
        store.set(requestPlusToolsAtom, enabled);
        store.set(remainingBeaverCreditsAtom as import('jotai').PrimitiveAtom<number>, balance);
        act(() => root.render(React.createElement(Provider, { store }, React.createElement(PlusToolsSection))));
        expect(container.textContent).toContain('0.25 Beaver credits');
        expect(container.textContent).toContain('no Beaver credits');
        expect(container.textContent).not.toMatch(/\bsearch|per message|some actions/i);
        const buttons = container.querySelectorAll('button');
        const primary = buttons[buttons.length - 1];
        expect(primary.textContent).toContain(label);
        act(() => primary.click());
        if (balance === 0) expect(store.get(activePreferencePageTabAtom)).toBe('billing');
        if (enabled && balance === 0) {
            expect(setPref).not.toHaveBeenCalled();
            act(() => container.querySelector('button')!.click());
        }
        expect(setPref).toHaveBeenCalledWith('requestPlusTools', !enabled);
        expect(store.get(requestPlusToolsAtom)).toBe(!enabled);
    });
});
