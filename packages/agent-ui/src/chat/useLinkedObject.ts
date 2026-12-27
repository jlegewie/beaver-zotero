import { useEffect, useState } from 'react';
import { resolveObjectIdReference } from '@beaver/agent-core/identity/libraryRef';
import { getHost } from '../host';
import type { LinkedObject } from '../host/types';

/** Resolved objects, by object id. A miss is retried after a while: the object may not exist yet. */
const resolvedObjects = new Map<string, { value: LinkedObject | null; at: number }>();
const pendingObjects = new Map<string, Promise<LinkedObject | null>>();
const MISS_TTL_MS = 10_000;
const MAX_RESOLVED_OBJECTS = 500;

function cachedObject(objectId: string): LinkedObject | null | undefined {
    const entry = resolvedObjects.get(objectId);
    if (!entry) return undefined;
    if (entry.value === null && Date.now() - entry.at > MISS_TTL_MS) {
        resolvedObjects.delete(objectId);
        return undefined;
    }
    return entry.value;
}

/** Resolve an object id through the host; null at once when the host cannot. */
function lookUpObject(objectId: string): Promise<LinkedObject | null> | null {
    const pending = pendingObjects.get(objectId);
    if (pending) return pending;
    const itemData = getHost().itemData;
    const ref = resolveObjectIdReference(objectId);
    if (!itemData?.resolveLinkedObject || !ref) return null;
    const lookup = itemData
        .resolveLinkedObject(ref)
        .catch(() => null)
        .then((value) => {
            pendingObjects.delete(objectId);
            if (resolvedObjects.size >= MAX_RESOLVED_OBJECTS) resolvedObjects.clear();
            resolvedObjects.set(objectId, { value, at: Date.now() });
            return value;
        });
    pendingObjects.set(objectId, lookup);
    return lookup;
}

/** Look an object up and report it, unless cancelled first. Returns the cancel function. */
function reportObject(objectId: string, report: (value: LinkedObject | null) => void): () => void {
    let cancelled = false;
    const lookup = lookUpObject(objectId);
    if (!lookup) report(null);
    else {
        void lookup.then((value) => {
            if (!cancelled) report(value);
        });
    }
    return () => {
        cancelled = true;
    };
}

/**
 * What an object id's key names, from the host. `undefined` while it is being
 * resolved, null when the host cannot say or there is no id to ask about.
 * Results are kept per object id, so a link or citation the chat re-mounts
 * while a response streams renders at once instead of resolving it again.
 *
 * A collection's name can change, so a kept collection is looked up again on
 * mount, and the host reports changes to it while it is shown.
 */
export function useLinkedObject(objectId: string | null): LinkedObject | null | undefined {
    const [resolved, setResolved] = useState(() => (objectId ? cachedObject(objectId) : undefined));
    useEffect(() => {
        if (!objectId) return undefined;
        const cached = cachedObject(objectId);
        setResolved(cached);
        if (cached !== undefined && cached?.kind !== 'collection') return undefined;
        return reportObject(objectId, setResolved);
    }, [objectId]);

    const isCollection = resolved?.kind === 'collection';
    useEffect(() => {
        const ref = objectId && isCollection ? resolveObjectIdReference(objectId) : null;
        const subscribe = getHost().itemData?.subscribeCollectionChanges;
        if (!objectId || !ref || !subscribe) return undefined;
        let cancel = () => {};
        const unsubscribe = subscribe(ref, () => {
            cancel();
            cancel = reportObject(objectId, setResolved);
        });
        return () => {
            cancel();
            unsubscribe();
        };
    }, [objectId, isCollection]);

    return objectId ? resolved : null;
}
