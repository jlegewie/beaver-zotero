import type { InstitutionLibrary, LibraryAccessSettings } from '@beaver/agent-core/types/profile';
import type { AccountSnapshot, InstanceAccount } from '../../instanceAccount';
import { getPref, setPref } from '../../../utils/prefs';
import type { LibraryAccess, LibraryConfig } from './access';
import { canSyncLink, libraryName, parseSavedLink } from './link';

type Method = Omit<InstitutionLibrary, 'id'>;

function validMethod({ name, kind, prefix }: Method): boolean {
    if (typeof name !== 'string' || !libraryName(name) || typeof prefix !== 'string' || !canSyncLink(prefix)) return false;
    if (kind === 'vpn') return prefix === '';
    const parsed = parseSavedLink(prefix);
    return parsed.ok && parsed.kind === kind && parsed.prefix === prefix;
}

/** The settings editor is bound to the account and list revision displayed when it was rendered. */
export class LibrarySettings {
    private generation = -1;
    private userId?: string;
    private settings?: LibraryAccessSettings;
    private unsubscribe?: () => void;
    private library!: LibraryAccess;
    private pending = false;
    private confirmation = '';
    private routeId?: string;
    get activeId(): string | undefined { return this.routeId; }
    config: LibraryConfig | null = null;

    constructor(private readonly account: InstanceAccount) {}

    start(library: LibraryAccess): void {
        this.library = library;
        this.unsubscribe = this.account.subscribe(snapshot => this.receive(snapshot));
    }

    dispose(): void {
        this.unsubscribe?.();
        this.generation = -1;
        this.settings = undefined;
        this.routeId = undefined;
    }

    /** Bind local confirmation to one exact method on one account, across restarts. */
    saveLocal(config: LibraryConfig | null): void {
        this.config = config;
        setPref('libraryAccessConfirmation', config?.confirmed ? this.confirmation : '');
    }

    private receive({ generation, session, data }: AccountSnapshot): void {
        const userId = session?.user.id;
        const changed = this.userId !== userId || generation !== this.generation;
        const next = userId && userId === data?.profile.user_id ? data?.library_access ?? undefined : undefined;
        if (!changed && next?.revision === this.settings?.revision) return;
        if (changed) this.pending = false;
        const leaving = !!this.userId && changed;
        this.userId = userId;
        this.generation = generation;
        // An unavailable read is not a removal. Block writes until we know the
        // revision again, but keep this account's session and local confirmation.
        if (!next && !leaving) {
            this.settings = undefined;
            this.library.publish();
            return;
        }
        // Only the default is used here. Preserve the other entries even if
        // this version doesn't know how to sign in with one of them.
        this.settings = next && Number.isSafeInteger(next.revision) && next.revision >= 0 &&
            Array.isArray(next.libraries) && next.libraries.every(entry => typeof entry?.id === 'string' &&
                typeof entry.name === 'string' && typeof entry.kind === 'string' && typeof entry.prefix === 'string')
            ? next : undefined;
        // An unsupported default is still removable at the revision we read.
        const saved = this.settings?.libraries[0];
        const first = saved && validMethod(saved) ? saved : undefined;
        this.routeId = first?.id;
        const key = first ? JSON.stringify([userId, first.id, first.kind, first.prefix, first.name]) : '';
        const previous = this.confirmation;
        this.confirmation = key;
        if (!leaving && previous === key && key) {
            // An edit to a different library leaves the current session alone.
            this.library.publish();
        } else if (!first) {
            this.library.disconnect();
        } else if (first.kind === 'vpn') {
            this.library.saveVpn(first.name);
        } else {
            const { kind, prefix, name } = first;
            if (!leaving && key === getPref('libraryAccessConfirmation')) {
                this.config = { kind, prefix, name, confirmed: true };
                this.library.publish();
            } else {
                this.library.replaceConfig({ kind, prefix, name, confirmed: false });
            }
        }
    }

    /** Only Preferences needs the prefix. Keep it out of runtime events and recovery diagnostics. */
    editor() {
        const { generation, settings } = this;
        const save = async (method: Method | null) => {
            if (!settings || generation !== this.generation || settings !== this.settings) {
                throw Object.assign(new Error('Library settings changed'), { status: 409 });
            }
            if (this.pending) throw Object.assign(new Error('Library settings busy'), { status: 423 });
            if (method) {
                if (!validMethod(method)) throw Object.assign(new Error('Invalid library method'), { status: 422 });
                method = { ...method, name: libraryName(method.name)! };
            }
            const [first, ...rest] = settings.libraries;
            const sameRoute = first && method?.kind === first.kind && method.prefix === first.prefix;
            const same = sameRoute && method?.name === first.name;
            if (!same) {
                // Removal immediately revokes this device even when the server cannot be reached.
                if (!method && this.config) this.library.replaceConfig({ ...this.config, confirmed: false });
                const libraries = method ? [{ ...method, id: sameRoute ? first.id : crypto.randomUUID() }, ...rest] : rest;
                this.pending = true;
                this.library.publish();
                try {
                    await this.account.updateLibraryAccess({ revision: settings.revision, libraries }, generation);
                    if (generation !== this.generation || this.settings?.revision !== settings.revision + 1) return;
                } finally {
                    if (generation === this.generation) {
                        this.pending = false;
                        this.library.publish();
                    }
                }
            }
            if (method && method.kind !== 'vpn') return this.library.connect(method.prefix, method.name);
        };
        return {
            generation,
            revision: settings?.revision,
            prefix: this.config?.prefix ?? '',
            pending: this.pending,
            unsupportedName: !this.config && settings?.libraries.length
                ? libraryName(settings.libraries[0].name) ?? 'Saved library' : null,
            connect: (prefix: string, name: string) => {
                const parsed = parseSavedLink(prefix);
                if (!parsed.ok) throw new Error('Invalid library link');
                return save({ kind: parsed.kind, prefix: parsed.prefix, name: name.trim() });
            },
            saveVpn: (name: string) => save({ name: name.trim(), kind: 'vpn', prefix: '' }),
            disconnect: () => save(null),
        };
    }
}
