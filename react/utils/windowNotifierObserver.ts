import { tryGetWindowRuntime } from '../runtime/windowRuntime';

/**
 * Register a `Zotero.Notifier` observer for this renderer's window, and
 * return how to unregister it (safe to call more than once).
 *
 * The notifier awaits each observer's `notify`. An observer left behind by a
 * closed window returns promises of a dead realm that never settle, so every
 * later `Zotero.Notifier.trigger` of its types stalls, and with it every item
 * save. The observer is therefore also unregistered when the window detaches
 * from the instance, whether or not the code that registered it got to clean
 * up (a React root that was not unmounted, an effect that threw after it
 * registered).
 */
export function registerWindowNotifierObserver(
    observer: { notify: (...args: any[]) => unknown },
    types: string[],
    name: string,
    priority?: number,
): () => void {
    const id = Zotero.Notifier.registerObserver(observer as any, types as any, name, priority);
    let registered = true;
    let dropWindowCleanup: () => void = () => {};
    const unregister = () => {
        if (!registered) return;
        registered = false;
        dropWindowCleanup();
        Zotero.Notifier.unregisterObserver(id);
    };
    const runtime = tryGetWindowRuntime(true);
    if (runtime) dropWindowCleanup = Zotero.Beaver.runtime.addWindowCleanup(runtime, unregister) ?? (() => {});
    return unregister;
}
