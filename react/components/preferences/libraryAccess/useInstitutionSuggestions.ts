import { useCallback, useEffect, useState } from 'react';
import { getInstitutions, type InstitutionEntry, type InstitutionSource } from '../../../../src/services/pdfRecovery/library/lookup';
import { buildInstitutionIndex, suggestInstitutions, type InstitutionIndex } from '../../../../src/services/pdfRecovery/library/institutionMatch';

export interface InstitutionSuggestions {
    /** Institutions the text may mean, best first; empty while the list loads or when it is unavailable. */
    suggest(text: string): InstitutionEntry[];
    /** The list's data sources, to attribute; empty without a list. */
    sources: InstitutionSource[];
}

/** One index per list version, shared by every settings surface that shows suggestions. */
let shared: { version: string; index: InstitutionIndex; sources: InstitutionSource[] } | null = null;

/** Suggestions from the institutions list, loaded when `enabled` (fetched at most weekly). */
export function useInstitutionSuggestions(enabled: boolean): InstitutionSuggestions {
    const [list, setList] = useState(shared);
    useEffect(() => {
        if (!enabled) return;
        let active = true;
        void getInstitutions().then((loaded) => {
            if (!active || !loaded) return;
            if (shared?.version !== loaded.version) {
                shared = { version: loaded.version, index: buildInstitutionIndex(loaded.institutions), sources: loaded.sources };
            }
            setList(shared);
        });
        return () => { active = false; };
    }, [enabled]);

    const suggest = useCallback(
        (text: string) => (list ? suggestInstitutions(list.index, text) : []),
        [list],
    );
    return { suggest, sources: list?.sources ?? [] };
}
