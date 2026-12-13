import { useEffect, useMemo } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { externalReferenceGenerationAtom } from '@beaver/agent-core/citations/externalReferences';
import { isLoadingThreadAtom } from '@beaver/agent-core/run-state/atoms';
import type { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { checkExternalReferencesAtom, citationMatchesAtom } from '../atoms/externalReferences';

/** Supply the original records even if another view already knows the same id.
 * Status changes never initiate a search. */
function useCitationRecords(records: ExternalReference[]) {
    // The old completion popup can still be mounted after the next thread
    // clears the cache and before its history replaces the displayed runs.
    const loading = useAtomValue(isLoadingThreadAtom);
    const generation = useAtomValue(externalReferenceGenerationAtom);
    const check = useSetAtom(checkExternalReferencesAtom);
    useEffect(() => {
        if (!loading && records.length) void check(records, 'observe');
    }, [check, generation, loading, records]);
    return check;
}

export function useCitationMatches(records: ExternalReference[]) {
    const retry = useCitationRecords(records);
    const matches = useAtomValue(citationMatchesAtom);
    return { matches, retry };
}

export function useCitationMatch(record: ExternalReference) {
    const retry = useCitationRecords(useMemo(() => [record], [record]));
    const id = record.source_id;
    const match = useAtomValue(useMemo(() => atom((get) =>
        id ? get(citationMatchesAtom).get(id) : undefined), [id]));
    return { match, retry };
}
