import { libraryRefForLibraryID, resolveLibraryRef } from '../utils/libraryIdentity';
import type { PdfRetrieval } from './pdfFetchHistory';

export const PDF_HISTORY_CHANGED = 'pdf-fetch:local';

export interface PdfParent {
    libraryId: number;
    itemKey: string;
}

interface Owner {
    account: string;
    profile: string;
    generation: number;
}

export interface PdfTarget extends Owner, PdfParent {
    ref: string;
    itemId: number;
}

function owner(): Owner | undefined {
    try {
        const instance = Zotero.Beaver?.account;
        const account = instance?.userId;
        const local = Zotero.Users.getLocalUserKey();
        if (instance && account && local) {
            return { account, profile: JSON.stringify([local, Zotero.Users.getCurrentUserID()]), generation: instance.getGeneration() };
        }
    } catch { /* Account or Zotero user unavailable. */ }
}

function current(scope: Owner): boolean {
    const now = owner();
    return !!now && now.generation === scope.generation && now.account === scope.account && now.profile === scope.profile;
}

function libraryOwner(libraryId: number, generation?: number) {
    const scope = owner();
    if (!scope || scope.generation !== generation || !Zotero.Beaver?.libraryScopeInitialized
        || !Zotero.Beaver?.searchableLibraryIds?.includes(libraryId)) return;
    const ref = libraryRefForLibraryID(libraryId);
    if (ref) return { ...scope, ref, libraryId };
}

export function pdfTarget({ libraryId, itemKey }: PdfParent, generation?: number): PdfTarget | undefined {
    try {
        const scope = libraryOwner(libraryId, generation);
        if (!scope) return;
        const itemId = Zotero.Items.getIDFromLibraryAndKey(libraryId, itemKey);
        if (itemId) return { ...scope, itemKey, itemId };
    } catch { /* Ignore a disappearing library. */ }
}

/** Retrieval and batched reads load the parent before publishing any result. */
export function currentPdfTarget(target: PdfTarget): boolean {
    try {
        const live = pdfTarget(target, target.generation);
        if (!live || live.account !== target.account || live.profile !== target.profile
            || live.ref !== target.ref || live.itemId !== target.itemId) return false;
        // eslint-disable-next-line beaver/sync-item-lookup -- revalidate the preloaded parent synchronously and reject a cache miss
        const item = Zotero.Items.get(target.itemId);
        return !!item && !item.deleted && item.isRegularItem();
    } catch {
        return false;
    }
}

type Query = (sql: string, params?: readonly unknown[], options?: { onRow: (row: any) => void }) => Promise<unknown>;

/** One device's retrievals. The record contains no chat or action identity. */
export class PdfHistoryStore {
    constructor(private query: Query, private transaction: (work: () => Promise<void>) => Promise<void>) {}

    async init() {
        await this.query(`CREATE TABLE IF NOT EXISTS pdf_retrievals (
            account TEXT NOT NULL, profile TEXT NOT NULL, library_ref TEXT NOT NULL,
            item_key TEXT NOT NULL, item_id INTEGER NOT NULL, id TEXT NOT NULL,
            finished TEXT NOT NULL, result TEXT NOT NULL,
            PRIMARY KEY(account, profile, id)
        )`);
        await this.query(`CREATE INDEX IF NOT EXISTS pdf_retrievals_parent ON pdf_retrievals
            (account, profile, library_ref, item_key, finished DESC, id DESC)`);
        await this.query('CREATE INDEX IF NOT EXISTS pdf_retrievals_item ON pdf_retrievals(account, profile, item_id)');
    }

    async save(target: PdfTarget, result: PdfRetrieval) {
        const { account, profile, ref, itemKey, itemId } = target;
        const parent = [account, profile, ref, itemKey];
        await this.transaction(async () => {
            if (!currentPdfTarget(target)) return;
            await this.query(`INSERT OR IGNORE INTO pdf_retrievals
                (account, profile, library_ref, item_key, item_id, id, finished, result)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [...parent, itemId, result.id, result.finished_at, JSON.stringify(result)]);
            await this.query(`DELETE FROM pdf_retrievals WHERE rowid IN (
                SELECT rowid FROM pdf_retrievals WHERE account=? AND profile=? AND library_ref=? AND item_key=?
                ORDER BY finished DESC, id DESC LIMIT -1 OFFSET 5)`, parent);
            if (!currentPdfTarget(target)) throw new Error('PDF parent changed');
        });
        if (currentPdfTarget(target)) Zotero.Beaver?.runtime.publish(PDF_HISTORY_CHANGED, { libraryId: target.libraryId, itemKey });
    }

    /** A full page can hide older attempts. Check the index without reading other papers' results. */
    async hasHistory(libraryId: number, generation: number): Promise<boolean> {
        const scope = libraryOwner(libraryId, generation);
        if (!scope) return false;
        let found = false;
        await this.query('SELECT 1 FROM pdf_retrievals WHERE account=? AND profile=? AND library_ref=? LIMIT 1',
            [scope.account, scope.profile, scope.ref], { onRow: () => { found = true; } });
        return found && current(scope) && libraryOwner(libraryId, generation)?.ref === scope.ref;
    }

    /** Keyed by libraryId-itemKey. An absent entry means unavailable, [] means no retained results. */
    async read(parents: readonly PdfParent[], generation: number): Promise<Map<string, PdfRetrieval[]>> {
        const entries = new Map<number, { target: PdfTarget; rows: PdfRetrieval[] }>();
        for (const parent of parents) {
            const target = pdfTarget(parent, generation);
            if (target) entries.set(target.itemId, { target, rows: [] });
        }
        const ids = [...entries.keys()];
        for (let i = 0; i < ids.length; i += 100) {
            const batch = ids.slice(i, i + 100);
            const scope = entries.get(batch[0])!.target;
            if (!current(scope)) return new Map();
            await Zotero.Items.getAsync(batch);
            const live = batch.filter(id => currentPdfTarget(entries.get(id)!.target));
            if (!live.length) continue;
            await this.query(`SELECT item_id, library_ref, item_key, result FROM pdf_retrievals
                WHERE account=? AND profile=? AND item_id IN (${live.map(() => '?').join(',')})
                ORDER BY finished DESC, id DESC`, [scope.account, scope.profile, ...live], {
                onRow(row) {
                    const entry = entries.get(row.getResultByIndex(0));
                    if (entry && entry.target.ref === row.getResultByIndex(1) && entry.target.itemKey === row.getResultByIndex(2)) {
                        entry.rows.push(JSON.parse(row.getResultByIndex(3)));
                    }
                },
            });
        }
        const result = new Map<string, PdfRetrieval[]>();
        for (const { target, rows } of entries.values()) {
            if (currentPdfTarget(target)) result.set(`${target.libraryId}-${target.itemKey}`, rows);
        }
        return result;
    }

    /** Sweep missed permanent deletions in bounded batches on sign-in. Trash keeps its item id. */
    private async sweep(scope: Owner) {
        let cursor = '';
        while (current(scope)) {
            const missing: string[] = [];
            let count = 0;
            await this.query(`SELECT id, library_ref, item_key, item_id FROM pdf_retrievals
                WHERE account=? AND profile=? AND id>? ORDER BY id LIMIT 100`,
                [scope.account, scope.profile, cursor], {
                    onRow(row) {
                        count++;
                        cursor = row.getResultByIndex(0);
                        const libraryId = resolveLibraryRef({ library_ref: row.getResultByIndex(1) });
                        if (!libraryId || Zotero.Items.getIDFromLibraryAndKey(libraryId, row.getResultByIndex(2)) !== row.getResultByIndex(3)) {
                            missing.push(cursor);
                        }
                    },
                });
            await this.remove(scope, 'id', missing);
            if (count < 100) return;
        }
    }

    private async remove(scope: Owner, column: 'id' | 'item_id' | 'library_ref', ids: (string | number)[]) {
        for (let i = 0; i < ids.length && current(scope); i += 100) {
            const batch = ids.slice(i, i + 100);
            await this.query(`DELETE FROM pdf_retrievals WHERE account=? AND profile=?
                AND ${column} IN (${batch.map(() => '?').join(',')})`, [scope.account, scope.profile, ...batch]);
        }
    }

    observe(onAccountChange: () => void): () => void {
        let generation = Zotero.Beaver?.account?.getGeneration();
        let swept: number | undefined;
        const unsubscribe = Zotero.Beaver?.account?.subscribe(snapshot => {
            if (generation !== snapshot.generation) {
                generation = snapshot.generation;
                onAccountChange();
            }
            const scope = owner();
            if (!scope || swept === scope.generation || !Zotero.Beaver?.libraryScopeInitialized) return;
            swept = scope.generation;
            void this.sweep(scope).catch(() => {});
        });
        const observer = Zotero.Notifier.registerObserver({
            notify: (event, type, ids) => {
                if (event !== 'delete') return;
                const scope = owner();
                if (!scope) return;
                const group = type === 'group';
                void this.remove(scope, group ? 'library_ref' : 'item_id',
                    ids.map(id => group ? `g${id}` : Number(id))).catch(() => {});
            },
        }, ['item', 'group'], 'beaver-pdf-history');
        return () => {
            unsubscribe?.();
            Zotero.Notifier.unregisterObserver(observer);
        };
    }
}
