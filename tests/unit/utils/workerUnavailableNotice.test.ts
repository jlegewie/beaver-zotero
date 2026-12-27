import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ set: vi.fn() }));
vi.mock('../../../react/store', () => ({ store: { set: mocks.set } }));
vi.mock('../../../react/utils/popupMessageUtils', () => ({ addPopupMessageAtom: {} }));
import { BeaverInstance } from '../../../src/runtime/instance';
import { notifyWorkerStartFailure } from '../../../react/utils/workerUnavailableNotice';

beforeEach(() => {
    mocks.set.mockReset();
    const claims = new Set<string>();
    (Zotero as any).Beaver = { background: { claimNotification: vi.fn((key: string) => {
        if (claims.has(key)) return false;
        claims.add(key);
        return true;
    }) } };
});

it('claims an eligible failure once when multiple renderers receive it', () => {
    notifyWorkerStartFailure({ slotName: 'background', consecutiveFailures: 3, reason: 'failed' });
    notifyWorkerStartFailure({ slotName: 'hot', consecutiveFailures: 2, reason: 'failed' });
    expect(Zotero.Beaver.background!.claimNotification).not.toHaveBeenCalled();
    const failure = { slotName: 'hot' as const, consecutiveFailures: 3, reason: 'failed' };
    const instance = new BeaverInstance();
    const name = 'document-worker:failure';
    expect(instance.publish(name, failure)).toBeUndefined();
    for (let i = 0; i < 2; i++) {
        const runtime = instance.attachWindow({ EventTarget, CustomEvent, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as Window);
        instance.subscribeWindow(runtime, name, notifyWorkerStartFailure);
    }
    expect(instance.publish(name, failure)).toBe(true);
    expect(instance.publish(name, failure)).toBe(false);
    expect(mocks.set).toHaveBeenCalledOnce();
    expect(Zotero.Beaver.background!.claimNotification).toHaveBeenCalledWith('worker-unavailable', 600_000);
});

it('does not acknowledge a failed enqueue', () => {
    mocks.set.mockImplementation(() => { throw new Error('closed'); });
    expect(notifyWorkerStartFailure({ slotName: 'hot', consecutiveFailures: 3, reason: 'failed' })).toBeUndefined();
});
