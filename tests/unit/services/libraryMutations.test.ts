import { describe, expect, it, vi } from 'vitest';
import { LibraryMutations } from '../../../src/services/libraryMutations';

const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    return { promise, resolve };
};

describe('instance library mutations', () => {
    it('holds an executing write through window closure and cancels its queued work', async () => {
        const gate = deferred();
        const queue = new LibraryMutations();
        const order: string[] = [];
        const first = queue.run(async () => { order.push('start'); await gate.promise; order.push('commit'); }, { owner: 'A' });
        await Promise.resolve();
        const cancelled = queue.run(async () => { order.push('cancelled'); }, { owner: 'A' });
        const rejected = expect(cancelled).rejects.toMatchObject({ code: 'operation_cancelled' });
        const second = queue.run(async () => { order.push('B'); }, { owner: 'B' });
        queue.cancelOwner('A');
        await Promise.resolve();
        expect(order).toEqual(['start']);
        gate.resolve();
        await Promise.all([first, rejected, second]);
        expect(order).toEqual(['start', 'commit', 'B']);
    });

    it('rechecks request identity after queueing and recovers from rejection', async () => {
        const queue = new LibraryMutations();
        const gate = deferred();
        const first = queue.run(() => gate.promise);
        let current = true;
        const work = vi.fn(async () => {});
        const second = queue.run(work, { assertCurrent: () => { if (!current) throw new Error('revoked'); } });
        const rejected = expect(second).rejects.toThrow('revoked');
        current = false;
        gate.resolve();
        await Promise.all([first, rejected]);
        await queue.run(work);
        expect(work).toHaveBeenCalledTimes(1);
    });

    it('disposal waits for active saves and refuses queued and new work', async () => {
        const gate = deferred();
        const release = vi.fn();
        const queue = new LibraryMutations(vi.fn(), release);
        const first = queue.run(() => gate.promise);
        await Promise.resolve();
        const queued = queue.run(async () => {});
        const rejected = expect(queued).rejects.toMatchObject({ code: 'operation_cancelled' });
        const disposal = queue.dispose();
        expect(release).not.toHaveBeenCalled();
        gate.resolve();
        await Promise.all([first, rejected, disposal]);
        expect(release).toHaveBeenCalledTimes(1);
        await expect(queue.run(async () => {})).rejects.toMatchObject({ code: 'operation_cancelled' });
    });

    it('reports when the active write started and calls onStart as it leaves the queue', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(10_000);
            const queue = new LibraryMutations();
            const gate = deferred();
            const first = queue.run(() => gate.promise);
            const onStart = vi.fn();
            const second = queue.run(async () => {}, { onStart });

            expect(queue.getSnapshot()).toMatchObject({ activeStartedAt: 10_000, pending: 1 });
            expect(onStart).not.toHaveBeenCalled();

            gate.resolve();
            await Promise.all([first, second]);
            expect(onStart).toHaveBeenCalledOnce();
            expect(queue.getSnapshot()).toMatchObject({ active: null, activeStartedAt: null, pending: 0 });
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps no record of an owner whose end its creator knows, and still refuses its late work', async () => {
        const ended = new Set<string>();
        const queue = new LibraryMutations(undefined, undefined, (owner) => ended.has(owner));
        for (let i = 0; i < 200; i++) {
            ended.add(`run:s${i}`);
            queue.cancelOwner(`run:s${i}`);
        }
        queue.cancelOwner('window-1');
        expect((queue as any).closedOwners.size).toBe(1);
        const work = vi.fn(async () => {});
        await expect(queue.run(work, { owner: 'run:s7' })).rejects.toMatchObject({ code: 'operation_cancelled' });
        await expect(queue.run(work, { owner: 'window-1' })).rejects.toMatchObject({ code: 'operation_cancelled' });
        await queue.run(work, { owner: 'run:s999' });
        expect(work).toHaveBeenCalledOnce();
    });
});
