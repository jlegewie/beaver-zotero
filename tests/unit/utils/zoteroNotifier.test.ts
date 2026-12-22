import { beforeEach, describe, expect, it, vi } from 'vitest';

import { withNotifierBatch } from '../../../src/utils/zoteroNotifier';

describe('withNotifierBatch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('delivers the notifications of every write together, once, after the batch', async () => {
        const queues: unknown[] = [];
        const result = await withNotifierBatch(async (batch) => {
            await batch.write(async (queue) => { queues.push(queue); });
            await batch.write(async (queue) => { queues.push(queue); });
            expect(Zotero.Notifier.commit).not.toHaveBeenCalled();
            return 'done';
        });

        expect(result).toBe('done');
        expect(queues[0]).toBeInstanceOf(Zotero.Notifier.Queue);
        expect(queues[1]).not.toBe(queues[0]);
        expect(Zotero.Notifier.commit).toHaveBeenCalledOnce();
        expect(Zotero.Notifier.commit).toHaveBeenCalledWith(queues);
    });

    it('drops the notifications of a write that failed, since its transaction rolled back', async () => {
        const queues: unknown[] = [];
        await withNotifierBatch(async (batch) => {
            await batch.write(async (queue) => { queues.push(queue); });
            await expect(batch.write(async (queue) => {
                queues.push(queue);
                throw new Error('rolled back');
            })).rejects.toThrow('rolled back');
        });

        expect(Zotero.Notifier.commit).toHaveBeenCalledWith([queues[0]]);
    });

    it('still delivers earlier writes when the batch throws', async () => {
        let first: unknown;
        await expect(withNotifierBatch(async (batch) => {
            await batch.write(async (queue) => { first = queue; });
            throw new Error('stopped');
        })).rejects.toThrow('stopped');

        expect(Zotero.Notifier.commit).toHaveBeenCalledWith([first]);
    });

    it('commits nothing when no write ran', async () => {
        await withNotifierBatch(async () => undefined);

        expect(Zotero.Notifier.commit).not.toHaveBeenCalled();
    });
});
