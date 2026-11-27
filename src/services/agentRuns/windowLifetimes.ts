/**
 * The chat windows attached to the instance's run sessions, and how the
 * plugin realm waits on what they do.
 *
 * A window's promise never settles once the window has closed: its realm stops
 * running, and with it the rest of any async function it was in. The plugin
 * realm therefore never waits on a window's promise without bound. Every such
 * wait also ends when that window detaches (`race`), and the caller goes on
 * without the window's result.
 */

/** What `WindowLifetimes.race` resolves to once the window detached first. */
export const DETACHED: unique symbol = Symbol('window detached');
export type Detached = typeof DETACHED;

export class WindowLifetimes {
    /** The attached windows, each with the waits on its promises still open. */
    private readonly open = new Map<string, Set<() => void>>();

    attach(windowId: string): void {
        if (!this.open.has(windowId)) this.open.set(windowId, new Set());
    }

    /** The window closed: every wait on one of its promises ends now. */
    detach(windowId: string): void {
        const waits = this.open.get(windowId);
        if (!waits) return;
        this.open.delete(windowId);
        for (const end of waits) end();
    }

    isOpen(windowId: string): boolean {
        return this.open.has(windowId);
    }

    /**
     * `promise`, a promise of window `windowId`, or `DETACHED` once that
     * window detaches; at once for a window that is not attached. A wait
     * holds nothing once it has settled.
     */
    race<T>(windowId: string, promise: Promise<T>): Promise<T | Detached> {
        const waits = this.open.get(windowId);
        if (!waits) {
            // Nobody waits on it any more; its failure is not news.
            promise.then(undefined, () => {});
            return Promise.resolve(DETACHED);
        }
        return new Promise<T | Detached>((resolve, reject) => {
            const end = () => resolve(DETACHED);
            waits.add(end);
            promise.then(
                (value) => { waits.delete(end); resolve(value); },
                (error) => { waits.delete(end); reject(error); },
            );
        });
    }

    clear(): void {
        for (const windowId of [...this.open.keys()]) this.detach(windowId);
    }
}
