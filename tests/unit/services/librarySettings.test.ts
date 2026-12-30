import { beforeEach, expect, it, vi } from 'vitest';
import type { InstitutionLibrary, LibraryAccessSettings } from '@beaver/agent-core/types/profile';
import { LibraryAccess, type LibraryAccessDeps } from '../../../src/services/pdfRecovery/library/access';
import { LibrarySettings } from '../../../src/services/pdfRecovery/library/settings';
import type { SignInOutcome } from '../../../src/services/pdfRecovery/library/types';

const prefs = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => prefs.get(key),
    setPref: (key: string, value: unknown) => prefs.set(key, value),
}));

const proxy: InstitutionLibrary = { id: 'one', kind: 'ezproxy', prefix: 'https://proxy.example.edu/login?qurl=', name: 'North' };
const saml: InstitutionLibrary = { id: 'two', kind: 'saml', prefix: 'saml:idp.example.edu|urn:example', name: 'East' };
const vpn: InstitutionLibrary = { id: 'three', kind: 'vpn', prefix: '', name: 'West' };
const athens = 'https://go.openathens.net/redirector/campus.edu?url=';

function device() {
    let listener: (snapshot: unknown) => void;
    const receive = (settings: LibraryAccessSettings | null, id: string | null = 'a', generation = 1) =>
        listener({ generation, session: id ? { user: { id } } : null,
            data: id ? { profile: { user_id: id }, library_access: settings } : null });
    const write = vi.fn(async (settings: LibraryAccessSettings) => {
        receive({ libraries: settings.libraries, revision: settings.revision + 1 });
    });
    const unsubscribe = vi.fn();
    const settings = new LibrarySettings({
        subscribe(fn: typeof listener) { listener = fn; return unsubscribe; },
        updateLibraryAccess: write,
    } as any);
    const clear = vi.fn();
    const close = vi.fn();
    const library = new LibraryAccess({
        clearContainer: clear, closeAllWindows: close, readDaily: () => null, publish: vi.fn(),
        config: () => settings.config, saveConfig: value => settings.saveLocal(value),
    } as LibraryAccessDeps, settings);
    const signIn = vi.fn(async (): Promise<SignInOutcome> => 'signed_in');
    vi.spyOn(library, 'signInHere').mockImplementation(async () => ({ outcome: await signIn(), window: null }));
    settings.start(library);
    return { receive, write, settings, library, signIn, clear, close, unsubscribe };
}

beforeEach(() => prefs.clear());

it('edits just the default in place, removes it, and requires local confirmation of its successor', async () => {
    const { settings, library, write, receive, signIn } = device();
    receive({ revision: 4, libraries: [proxy, saml, vpn] });
    expect(library.connected()).toBe(false);
    expect(library.signInLink()).toBeNull();
    expect(signIn).not.toHaveBeenCalled();
    const old = settings.editor();
    await old.connect(athens, 'Campus');
    expect(write).toHaveBeenCalledWith({ revision: 4, libraries: [
        { id: expect.stringMatching(/^[a-f0-9-]{36}$/), name: 'Campus', kind: 'openathens', prefix: athens }, saml, vpn,
    ] }, 1);
    expect(library.connected()).toBe(true);
    await expect(old.disconnect()).rejects.toMatchObject({ status: 409 });
    await settings.editor().saveVpn('New');
    expect(library.snapshot()).toMatchObject({ kind: 'vpn', connected: false });
    expect(write.mock.calls[1][0].libraries[0].id).not.toBe(write.mock.calls[0][0].libraries[0].id);
    expect(write.mock.calls[1][0].libraries).toEqual([{ ...vpn, id: expect.stringMatching(/^[a-f0-9-]{36}$/), name: 'New' }, saml, vpn]);
    await settings.editor().disconnect();
    expect(write.mock.calls[2][0]).toEqual({ revision: 6, libraries: [saml, vpn] });
    expect(library.snapshot()).toMatchObject({ name: 'East', kind: 'saml', connected: false });
    expect(signIn).toHaveBeenCalledOnce();
});

it('creates an id and confirms on this device only after a successful sign-in, even after restart', async () => {
    const { settings, library, write, receive, signIn, unsubscribe } = device();
    receive({ revision: 0, libraries: [] });
    signIn.mockResolvedValueOnce('closed');
    await settings.editor().connect(proxy.prefix, proxy.name);
    const [first] = write.mock.calls[0][0].libraries;
    expect(first).toEqual({ ...proxy, id: expect.stringMatching(/^[a-f0-9-]{36}$/) });
    expect(library.connected()).toBe(false);
    await settings.editor().connect(proxy.prefix, proxy.name);
    expect(write).toHaveBeenCalledOnce();
    expect(library.connected()).toBe(true);
    library.dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
    const restarted = device();
    restarted.receive(null, null, 0);
    restarted.receive({ revision: 1, libraries: [first] });
    expect(restarted.library.connected()).toBe(true);
    restarted.receive({ revision: 2, libraries: [first, vpn] });
    expect(restarted.library.connected()).toBe(true);
    restarted.receive({ revision: 3, libraries: [{ ...first, id: 'new' }] });
    expect(restarted.library.connected()).toBe(false);
    expect(restarted.clear).toHaveBeenCalled();
});

it('ends an in-flight sign-in when the profile changes and never copies a confirmation across users', async () => {
    const { settings, library, receive, signIn, clear, close, write } = device();
    receive({ revision: 2, libraries: [saml] });
    const pending = Promise.withResolvers<'signed_in'>();
    signIn.mockReturnValueOnce(pending.promise);
    const signingIn = settings.editor().connect(saml.prefix, saml.name);
    const version = library.connectionVersion;
    receive({ revision: 3, libraries: [proxy] });
    pending.resolve('signed_in');
    await signingIn;
    expect(library.connectionVersion).toBeGreaterThan(version);
    expect(library.connected()).toBe(false);
    const editor = settings.editor();
    await editor.connect(proxy.prefix, proxy.name);
    expect(library.connected()).toBe(true);
    clear.mockClear();
    close.mockClear();
    receive(null, null, 2);
    expect(library.snapshot()).toMatchObject({ name: null, connected: false, outcomes: {} });
    expect(clear).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    receive({ revision: 3, libraries: [proxy] }, 'b', 3);
    expect(library.connected()).toBe(false);
    await expect(editor.saveVpn('Old')).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
});

it('keeps a failed removal disconnected locally and closes the old editor on unavailable profiles', async () => {
    const { settings, library, receive, write } = device();
    receive({ revision: 3, libraries: [proxy] });
    const editor = settings.editor();
    await editor.connect(proxy.prefix, proxy.name);
    write.mockRejectedValueOnce(new Error('offline'));
    await expect(editor.disconnect()).rejects.toThrow('offline');
    expect(library.snapshot()).toMatchObject({ name: proxy.name, connected: false });
    receive(null);
    expect(settings.editor().revision).toBeUndefined();
    await expect(editor.saveVpn('West')).rejects.toThrow();
    receive({ revision: 4, libraries: [{ ...proxy, prefix: 'https://proxy.example.edu/login?url=private' }] });
    expect(settings.editor().revision).toBe(4);
    expect(settings.editor().unsupportedName).toBe(proxy.name);
    expect(library.name()).toBeNull();
});

it('does not sign in or save twice while another window is waiting for a write', async () => {
    const { settings, receive, write, signIn } = device();
    receive({ revision: 3, libraries: [vpn] });
    const pending = Promise.withResolvers<void>();
    write.mockReturnValueOnce(pending.promise);
    const saving = settings.editor().connect(proxy.prefix, proxy.name);
    expect(settings.editor().pending).toBe(true);
    await expect(settings.editor().saveVpn('Other')).rejects.toMatchObject({ status: 423 });
    receive({ revision: 4, libraries: [proxy] }, 'b', 2);
    pending.resolve();
    await saving;
    expect(signIn).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledOnce();
});

it('keeps local confirmation through an unavailable read or unknown secondary method, but clears on removal', async () => {
    const { receive, settings, library, clear } = device();
    receive({ revision: 1, libraries: [proxy] });
    await settings.editor().connect(proxy.prefix, proxy.name);
    clear.mockClear();
    receive(null);
    expect(settings.editor().revision).toBeUndefined();
    expect(library.connected()).toBe(true);
    const restarted = device();
    restarted.receive(null);
    restarted.receive({ revision: 1, libraries: [proxy] });
    expect(restarted.library.connected()).toBe(true);
    receive({ revision: 2, libraries: [proxy, { ...saml, kind: 'future' as any }] });
    expect(settings.editor().revision).toBe(2);
    expect(library.connected()).toBe(true);
    expect(clear).not.toHaveBeenCalled();
    receive({ revision: 3, libraries: [] });
    expect(library.connected()).toBe(false);
    expect(clear).toHaveBeenCalledOnce();
    expect(prefs.get('libraryAccessConfirmation')).toBe('');
});

it('distinguishes a failed sign-in window from a failed account save', async () => {
    const { receive, settings, library, signIn, write } = device();
    receive({ revision: 0, libraries: [] });
    signIn.mockRejectedValueOnce(new Error('window unavailable'));
    await settings.editor().connect(proxy.prefix, 'North\u00a0Campus');
    expect(write).toHaveBeenCalledOnce();
    expect(library.snapshot()).toMatchObject({ name: 'North Campus', connected: false, connectOutcome: 'unconfirmed' });
    await expect(settings.editor().saveVpn('a'.repeat(201))).rejects.toMatchObject({ status: 422 });
    expect(write).toHaveBeenCalledOnce();
});

it('retains an unsupported default for removal without activating it or clearing repeatedly', async () => {
    const { settings, library, clear, signIn, receive, write } = device();
    const list = { revision: 3, libraries: [{ ...saml, kind: 'future' as any }, proxy, vpn] };
    receive(list);
    receive(structuredClone(list));
    expect(clear).toHaveBeenCalledOnce();
    expect(library.name()).toBeNull();
    expect(settings.editor().unsupportedName).toBe(saml.name);
    await settings.editor().disconnect();
    expect(write).toHaveBeenCalledWith({ revision: 3, libraries: [proxy, vpn] }, 1);
    expect(library.snapshot()).toMatchObject({ name: proxy.name, connected: false });
    expect(signIn).not.toHaveBeenCalled();
});

it('keeps the synced UUID through a rename, normalization and sign-in, and rotates it for a different prefix', async () => {
    const { receive, settings, write, library } = device();
    receive({ revision: 1, libraries: [proxy, saml] });
    await settings.editor().connect('https://PROXY.example.edu:443/login?qurl=', 'Renamed');
    expect(write.mock.calls[0][0].libraries).toEqual([{ ...proxy, name: 'Renamed' }, saml]);
    expect(library.connected()).toBe(true);
    await settings.editor().connect(proxy.prefix, 'Renamed');
    expect(write).toHaveBeenCalledOnce();
    receive({ revision: 3, libraries: [{ ...proxy, name: 'Renamed' }, vpn] });
    receive(null);
    expect(settings.activeId).toBe(proxy.id);
    receive({ revision: 3, libraries: [{ ...proxy, name: 'Renamed' }, vpn] });
    await settings.editor().connect('https://proxy.other.edu/login?qurl=', 'Renamed');
    expect(settings.activeId).toBe(write.mock.calls[1][0].libraries[0].id);
    expect(settings.activeId).not.toBe(proxy.id);
    expect(write.mock.calls[1][0].libraries[1]).toEqual(vpn);
});
