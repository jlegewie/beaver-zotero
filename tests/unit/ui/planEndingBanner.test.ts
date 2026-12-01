// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { creditPlanAtom, planEndingNoticeAtom } from '../../../react/atoms/profile';
import { preferencesRevisionAtom } from '../../../react/atoms/preferences';
import { SurfaceWindowContext } from '../../../react/runtime/SurfaceWindowContext';
import { store as globalStore } from '../../../react/store';
import PlanEndingBanner from '../../../react/components/billing/PlanEndingBanner';

const mocks = vi.hoisted(() => ({
    createPortalSession: vi.fn(),
    refresh: vi.fn(),
    launchURL: vi.fn(),
    rendererClosed: false,
    prefs: {} as Record<string, unknown>,
}));
vi.mock('@beaver/agent-core/transport/clients/accountService', () => ({
    accountService: { createPortalSession: mocks.createPortalSession },
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/runtime/windowRuntime', () => ({
    tryGetWindowRuntime: () => (mocks.rendererClosed ? undefined : {}),
}));
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => mocks.prefs[key],
    setPref: (key: string, value: unknown) => { mocks.prefs[key] = value; },
}));
vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return {
        planEndingNoticeAtom: atom<unknown>(null),
        creditPlanAtom: atom<unknown>({ cancelAtPeriodEnd: true }),
    };
});

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const previousBeaver = Zotero.Beaver;
const previousLaunchURL = (Zotero as any).launchURL;
beforeEach(() => {
    mocks.rendererClosed = false;
    globalStore.set(creditPlanAtom as never, { cancelAtPeriodEnd: true });
    mocks.createPortalSession.mockResolvedValue({ portal_url: 'https://billing.stripe.com/p/1' });
    (Zotero as any).Beaver = { account: { refresh: mocks.refresh } };
    (Zotero as any).launchURL = mocks.launchURL;
    for (const key of Object.keys(mocks.prefs)) delete mocks.prefs[key];
});
afterEach(() => {
    vi.clearAllMocks();
    Zotero.Beaver = previousBeaver;
    (Zotero as any).launchURL = previousLaunchURL;
});

const DAY = 24 * 60 * 60 * 1000;
const endsAt = new Date(Date.now() + 3 * DAY).toISOString();
const notice = { plan: 'plus', endsAt, unusedPlanCredits: 250, dismissKey: `u1:${endsAt}` };

async function render(store: ReturnType<typeof createStore>, run: (container: HTMLElement) => Promise<void>) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(
            React.createElement(Provider, { store },
                React.createElement(SurfaceWindowContext.Provider, { value: window },
                    React.createElement(PlanEndingBanner))),
        ));
        await run(container);
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
}

const storeWith = (value: unknown) => {
    const store = createStore();
    store.set(planEndingNoticeAtom as never, value);
    return store;
};
const button = (container: HTMLElement, label: string) =>
    Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(label) || b.getAttribute('aria-label') === label)!;

it('names the plan, the date and the unused plan credits', async () => {
    const date = new Date(endsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    await render(storeWith(notice), async container => {
        expect(container.querySelector('[role="status"]')?.textContent)
            .toBe(`Your Plus plan ends ${date}. Your 250 unused plan credits expire then.Keep my plan`);
    });
});

it('opens the billing portal and refreshes the profile on return until the plan renews', async () => {
    await render(storeWith(notice), async container => {
        await act(async () => button(container, 'Keep my plan').click());
        expect(mocks.createPortalSession).toHaveBeenCalledTimes(1);
        expect(mocks.launchURL).toHaveBeenCalledWith('https://billing.stripe.com/p/1');

        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(mocks.refresh).toHaveBeenCalledWith(true);

        globalStore.set(creditPlanAtom as never, { cancelAtPeriodEnd: false });
        mocks.refresh.mockClear();
        await act(async () => window.dispatchEvent(new Event('focus')));
        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(mocks.refresh).not.toHaveBeenCalled();
    });
});

it('stops refreshing once the renderer closes', async () => {
    await render(storeWith(notice), async container => {
        await act(async () => button(container, 'Keep my plan').click());
        mocks.rendererClosed = true;
        await act(async () => window.dispatchEvent(new Event('focus')));
        mocks.rendererClosed = false;
        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(mocks.refresh).not.toHaveBeenCalled();
    });
});

it('reports a failure to open the billing portal', async () => {
    mocks.createPortalSession.mockRejectedValue(new Error('down'));
    await render(storeWith(notice), async container => {
        await act(async () => button(container, 'Keep my plan').click());
        expect(mocks.launchURL).not.toHaveBeenCalled();
        expect(container.textContent).toContain("Couldn't open the billing portal");
    });
});

it('stays dismissed for this plan end, and shows again for a later one', async () => {
    const store = storeWith(notice);
    await render(store, async container => {
        await act(async () => button(container, 'Dismiss').click());
        // The native preference observer bumps the revision in every window.
        await act(async () => store.set(preferencesRevisionAtom, 1));
        expect(container.textContent).toBe('');
    });
    expect(mocks.prefs.planEndingNoticeDismissed).toBe(notice.dismissKey);

    await render(storeWith(notice), async container => expect(container.textContent).toBe(''));
    await render(storeWith({ ...notice, dismissKey: 'u1:later' }), async container => {
        expect(container.textContent).toContain('Keep my plan');
    });
});

it('renders nothing without a notice', async () => {
    await render(storeWith(null), async container => expect(container.textContent).toBe(''));
});
