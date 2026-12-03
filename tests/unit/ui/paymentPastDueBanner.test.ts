// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { paymentPastDueNoticeAtom } from '../../../react/atoms/profile';
import { SurfaceWindowContext } from '../../../react/runtime/SurfaceWindowContext';
import PaymentPastDueBanner, { PaymentPastDueLine } from '../../../react/components/billing/PaymentPastDueBanner';

const mocks = vi.hoisted(() => ({
    createPaymentRecoverySession: vi.fn(),
    refresh: vi.fn(),
    launchURL: vi.fn(),
    rendererClosed: false,
}));
vi.mock('@beaver/agent-core/transport/clients/accountService', () => ({
    accountService: { createPaymentRecoverySession: mocks.createPaymentRecoverySession },
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/runtime/windowRuntime', () => ({
    tryGetWindowRuntime: () => (mocks.rendererClosed ? undefined : {}),
}));
vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return {
        paymentPastDueNoticeAtom: atom<unknown>({ kind: 'pending' }),
        isPaymentPastDueAtom: atom(true),
    };
});

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const previousBeaver = Zotero.Beaver;
const previousLaunchURL = (Zotero as any).launchURL;
beforeEach(() => {
    mocks.rendererClosed = false;
    mocks.createPaymentRecoverySession.mockResolvedValue({ url: 'https://invoice.stripe.com/i/1' });
    (Zotero as any).Beaver = { account: { refresh: mocks.refresh } };
    (Zotero as any).launchURL = mocks.launchURL;
});
afterEach(() => {
    vi.clearAllMocks();
    Zotero.Beaver = previousBeaver;
    (Zotero as any).launchURL = previousLaunchURL;
});

async function render(
    store: ReturnType<typeof createStore>,
    run: (container: HTMLElement) => Promise<void>,
    element: React.ReactElement = React.createElement(PaymentPastDueBanner),
) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(
            React.createElement(Provider, { store },
                React.createElement(SurfaceWindowContext.Provider, { value: window },
                    element)),
        ));
        await run(container);
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
}

const button = (container: HTMLElement, text: string) =>
    Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(text))!;

const DAY = 24 * 60 * 60 * 1000;
const storeWith = (notice: unknown) => {
    const store = createStore();
    store.set(paymentPastDueNoticeAtom as never, notice);
    return store;
};

it('opens the payment page and refreshes the profile when the user comes back', async () => {
    await render(createStore(), async container => {
        expect(container.textContent).toContain('Payment failed.');
        window.dispatchEvent(new Event('focus'));
        expect(mocks.refresh).not.toHaveBeenCalled();

        await act(async () => button(container, 'Update payment').click());
        expect(mocks.launchURL).toHaveBeenCalledWith('https://invoice.stripe.com/i/1');

        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(mocks.refresh).toHaveBeenCalledWith(true);
    });
});

it('reports a failure to open the payment page', async () => {
    mocks.createPaymentRecoverySession.mockRejectedValue(new Error('down'));
    await render(createStore(), async container => {
        await act(async () => button(container, 'Update payment').click());
        expect(mocks.launchURL).not.toHaveBeenCalled();
        expect(container.textContent).toContain("Couldn't open the payment page");
    });
});

it('cannot be dismissed and is hidden when no payment is past due', async () => {
    await render(createStore(), async container => {
        expect(container.querySelectorAll('button')).toHaveLength(1);
    });
    await render(storeWith(null), async container => expect(container.textContent).toBe(''));
});

it('counts the days of plan credits left, then says they are paused', async () => {
    await render(storeWith({ kind: 'grace', endsAt: new Date(Date.now() + 4.5 * DAY).toISOString() }), async container => {
        expect(container.textContent).toContain('Your plan credits stay available for 5 more days.');
    });
    await render(storeWith({ kind: 'grace', endsAt: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString() }), async container => {
        expect(container.textContent).toContain('for 1 more day.');
    });
    await render(storeWith({ kind: 'paused' }), async container => {
        expect(container.textContent).toContain('Your plan credits are paused until your payment goes through.');
    });
});

it('shows one clickable line under the chat composer', async () => {
    const notice = { kind: 'grace', endsAt: new Date(Date.now() + 2.5 * DAY).toISOString() } as const;
    await render(createStore(), async container => {
        expect(container.textContent).toBe('Your payment failedUpdate payment');
        await act(async () => button(container, 'Update payment').click());
        expect(mocks.launchURL).toHaveBeenCalledWith('https://invoice.stripe.com/i/1');
    }, React.createElement(PaymentPastDueLine, { notice }));
});

it('says the plan is paused on the chat line once the grace is over', async () => {
    await render(createStore(), async container => {
        expect(container.textContent).toBe('Your plan is pausedUpdate payment');
    }, React.createElement(PaymentPastDueLine, { notice: { kind: 'paused' } }));
});
