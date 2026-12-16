import type { UnsentDraft, UnsentItemRef } from '../../src/services/agentRuns/unsentMessages';
import type { ExternalFileRecord } from '../../src/services/database';
import { loadItemDisplayData } from '../../src/utils/zoteroDataLoading';

export async function lookupItem(ref: UnsentItemRef): Promise<Zotero.Item | null> {
    try {
        return (await Zotero.Items.getByLibraryAndKeyAsync(ref.libraryId, ref.key)) || null;
    } catch {
        return null;
    }
}

export async function lookupFile(extKey: string): Promise<ExternalFileRecord | null> {
    try {
        return (await Zotero.Beaver?.db?.getExternalFileByKey(extKey)) ?? null;
    } catch {
        return null;
    }
}

// Resolve only visible attachment-only rows. Titles and file paths stay out of the draft file.
export async function draftSourceName(draft: UnsentDraft): Promise<string> {
    for (const ref of draft.items) {
        const item = await lookupItem(ref);
        if (!item || item.deleted) continue;
        try {
            await loadItemDisplayData([item]);
            const title = item.getDisplayTitle();
            if (title) return title;
        } catch {
            // The item can disappear as its library closes.
        }
    }
    for (const file of draft.fileKeys ?? []) {
        const name = (await lookupFile(file))?.filename;
        if (name) return name;
    }
    return [...draft.collections, ...draft.views].find(source => source.name)?.name || 'Source unavailable';
}
