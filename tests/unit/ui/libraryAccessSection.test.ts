// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { getDefaultStore } from 'jotai';
import { preferencesRevisionAtom } from '../../../react/atoms/preferences';
import { profileProjectionAtom } from '../../../react/atoms/profile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    snapshot: { connected: false, name: null as string | null, activity: null as { step: string } | null, connectOutcome: null as string | null } as {
        connected: boolean; name: string | null; activity: { step: string } | null; connectOutcome?: string | null; state?: string; kind?: string;
    },
    editor: {} as Record<string, unknown>,
    lookupLibrary: vi.fn(),
    getInstitutions: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    saveVpn: vi.fn(),
    takeFocus: vi.fn((): { fromChat: boolean } | null => null),
    findMissing: vi.fn(),
    testLibraryAccess: vi.fn(),
    preference: vi.fn(() => false),
}));

vi.mock('../../../src/utils/prefs', () => ({ getPref: mocks.preference }));
vi.mock('../../../react/host/zotero/components/pdfRecovery/useLibraryAccess', () => ({
    useLibraryAccess: () => mocks.snapshot,
}));
vi.mock('../../../react/host/zotero/components/pdfRecovery/libraryPrompt', () => ({
    takeLibrarySettingsFocus: mocks.takeFocus,
}));
vi.mock('../../../src/services/pdfRecovery/checkWindow', () => ({ canOpenCheckWindow: () => true }));
vi.mock('../../../src/services/pdfRecovery/library/lookup', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../src/services/pdfRecovery/library/lookup')>()),
    lookupLibrary: mocks.lookupLibrary,
    getInstitutions: mocks.getInstitutions,
}));

import { ApiError } from '@beaver/agent-core/types/apiErrors';
import LibraryAccessSection from '../../../react/components/preferences/libraryAccess/LibraryAccessSection';
import LookupResult, { type LookupState } from '../../../react/components/preferences/libraryAccess/LookupResult';
import { lookupView } from '../../../react/components/preferences/libraryAccess/lookupView';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const LIST = {
    version: 'v1',
    sources: [
        { name: 'Hipo university-domains-list', url: 'https://example.org/hipo', license: 'MIT', license_url: 'https://example.org/mit' },
        { name: 'libproxy-db', url: 'https://example.org/libproxy', license: 'CC BY-SA 4.0', license_url: 'https://example.org/by-sa' },
    ],
    institutions: [
        { name: 'Harvard University', country: 'United States' },
        { name: 'Harvard Medical School', country: 'United States' },
        { name: 'Trinity College', country: 'United States' },
    ],
};
const FOUND = {
    status: 'found',
    institution_name: 'Harvard University',
    country: 'United States',
    candidates: [{ kind: 'openathens', prefix: 'https://go.openathens.net/redirector/harvard.edu?url=', verified: true, confirmed: true }],
    options: [],
};

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
    vi.clearAllMocks();
    getDefaultStore().set(profileProjectionAtom, null);
    mocks.preference.mockReturnValue(false);
    mocks.snapshot = { connected: false, name: null, activity: null };
    mocks.getInstitutions.mockResolvedValue(LIST);
    mocks.connect.mockResolvedValue('signed_in');
    mocks.editor = { prefix: '', revision: 0, generation: 1, connect: mocks.connect, disconnect: mocks.disconnect, saveVpn: mocks.saveVpn };
    (Zotero as any).Beaver = { pdfRecovery: { testLibraryAccess: mocks.testLibraryAccess, findMissing: mocks.findMissing, library: { settings: {
        editor: () => ({ ...mocks.editor }),
    } } } };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(React.createElement(LibraryAccessSection)));
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

const input = () => container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
const options = () => Array.from(container.querySelectorAll('[role="option"]'));
const confirmBox = () => container.querySelector<HTMLInputElement>('.library-access-confirm input[type="checkbox"]');
const button = (label: string) => Array.from(container.querySelectorAll('button')).find((b) => b?.textContent?.trim() === label) as HTMLButtonElement;

async function type(text: string) {
    await act(async () => {
        input().focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input(), text);
        input().dispatchEvent(new Event('input', { bubbles: true }));
    });
}

async function key(name: string, init: KeyboardEventInit = {}) {
    await act(async () => {
        input().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));
    });
}

describe('LibraryAccessSection', () => {
    it('offers the test only once a library is connected, and starts it only on a click after disclosure', async () => {
        const test = () => button('Test and send report');
        const card = () => container.querySelector('.library-access-test');
        const show = async (snapshot: typeof mocks.snapshot) => {
            mocks.snapshot = snapshot;
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
        };
        const connected = { connected: true, kind: 'saml', name: 'Test University', activity: null };
        await show(connected);
        expect(card()).toBeNull();
        mocks.preference.mockImplementation((key?: string) => key === 'libraryAccessTest');
        await act(async () => getDefaultStore().set(preferencesRevisionAtom, n => n + 1));
        // An account that isn't set up can't send a report.
        expect(card()).toBeNull();
        await act(async () => getDefaultStore().set(profileProjectionAtom, { has_authorized_free_access: true } as any));
        expect(container.textContent).toContain('report linked to your account');
        expect(container.textContent).toContain('20 papers from 11 publishers');
        expect(container.textContent).toContain('excludes PDFs and sign-in information. The report is deleted after 30 days.');
        // Nothing to test or report before a first try, during it, or with a VPN reminder.
        await show({ connected: false, name: null, activity: null });
        expect(card()).toBeNull();
        await show({ connected: false, kind: 'saml', name: 'Test University', activity: null });
        expect(card()).toBeNull();
        await show({ connected: false, kind: 'saml', name: 'Test University', activity: { step: 'sign_in' } });
        expect(card()).toBeNull();
        await show({ connected: false, kind: 'vpn', name: 'Test University', activity: null });
        expect(card()).toBeNull();
        await show(connected);
        expect(test().disabled).toBe(false);
        expect(mocks.testLibraryAccess).not.toHaveBeenCalled();
        await act(async () => test().click());
        expect(mocks.testLibraryAccess).toHaveBeenCalledOnce();
        mocks.editor.pending = true;
        await show(connected);
        expect(test().disabled).toBe(true);
    });

    it.each([true, false])('points back to the chat only for a user who came from one (%s)', async (fromChat) => {
        // jsdom has none.
        Element.prototype.scrollIntoView = vi.fn();
        mocks.takeFocus.mockReturnValueOnce({ fromChat });
        await act(async () => window.dispatchEvent(new Event('focus')));
        mocks.snapshot = { connected: true, kind: 'saml', name: 'Test University', activity: null, state: 'live' };
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent!.includes('Return to your chat')).toBe(fromChat);
    });

    it.each([['0.35.0-beta.1', true], ['0.35.0', false]])('offers it without the preference in a beta only (%s)', async (version, offered) => {
        (Zotero as any).Beaver.pluginVersion = version;
        mocks.snapshot = { connected: true, kind: 'saml', name: 'Test University', activity: null };
        await act(async () => {
            getDefaultStore().set(profileProjectionAtom, { has_authorized_free_access: true } as any);
            getDefaultStore().set(preferencesRevisionAtom, n => n + 1);
            root.render(React.createElement(LibraryAccessSection));
        });
        expect(!!button('Test and send report')).toBe(offered);
    });

    describe('a failed Connect', () => {
        const report = vi.fn();
        const failed = { connected: false, kind: 'saml', name: 'Test University', activity: null, connectOutcome: 'refused' };
        const show = async (enabled = true) => {
            report.mockReset();
            (Zotero as any).Beaver.pdfRecovery.reportFailedConnect = report;
            mocks.preference.mockImplementation((key?: string) => enabled && key === 'libraryAccessTest');
            mocks.snapshot = failed;
            await act(async () => {
                getDefaultStore().set(profileProjectionAtom, { has_authorized_free_access: true } as any);
                getDefaultStore().set(preferencesRevisionAtom, n => n + 1);
                root.render(React.createElement(LibraryAccessSection));
            });
        };

        it('offers a report only with the test preference, and sends it on a click', async () => {
            await show(false);
            expect(button('Send report')).toBeUndefined();
            await show();
            expect(button('Test and send report')).toBeUndefined();
            expect(container.textContent).toContain('It includes your institution');
            expect(container.textContent).toContain('web addresses. The report is deleted after 30 days.');
            expect(report).not.toHaveBeenCalled();
            report.mockResolvedValue('1a2b3c4d');
            await act(async () => button('Send report').click());
            expect(report).toHaveBeenCalledOnce();
            expect(container.textContent).toContain('Reference 1a2b3c4d');
            expect(button('Send report')).toBeUndefined();
        });

        it('lets the user try again when the report was not received', async () => {
            await show();
            report.mockResolvedValue(null);
            await act(async () => button('Send report').click());
            expect(container.textContent).toContain('Couldn’t send the report');
            expect(button('Send report').disabled).toBe(false);
        });

        it('offers a new report for the next failure, and none while signing in or once connected', async () => {
            await show();
            report.mockResolvedValue('1a2b3c4d');
            await act(async () => button('Send report').click());
            mocks.snapshot = { ...failed, activity: { step: 'sign_in' }, connectOutcome: null };
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
            expect(container.textContent).not.toContain('Reference');
            mocks.snapshot = failed;
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
            expect(button('Send report')).toBeDefined();
            mocks.snapshot = { connected: true, kind: 'saml', name: 'Test University', activity: null };
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
            expect(button('Send report')).toBeUndefined();
            expect(button('Test and send report')).toBeDefined();
        });
    });

    it('disables discovery while the PDF service is unavailable', async () => {
        (Zotero as any).Beaver.pdfRecovery = undefined;
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(button('Find missing PDFs…').disabled).toBe(true);
    });

    it('explains sync and clears a stale save warning when the user edits again', async () => {
        expect(container.textContent).toContain('Your library settings sync across computers. Sign in separately on each computer.');
        mocks.saveVpn.mockRejectedValueOnce({ status: 409 });
        await type('Example University');
        await act(async () => button('My university uses a VPN').click());
        await act(async () => button('Save VPN reminder').click());
        expect(container.textContent).toContain('changed on another computer');
        await type('Other University');
        expect(container.textContent).not.toContain('changed on another computer');
    });

    it('allows removal of an unsupported default without offering Connect', async () => {
        mocks.editor.unsupportedName = 'Example Institute';
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('Update Beaver');
        expect(button('Connect')).toBeUndefined();
        expect(button('Other setup options')).toBeDefined();
        await act(async () => button('Remove library').click());
        await act(async () => button('Remove').click());
        expect(mocks.disconnect).toHaveBeenCalledOnce();
    });

    it('drops unsaved manual links on account replacement, even with identical settings', async () => {
        await act(async () => button('Set up manually with a library link').click());
        const link = container.querySelector<HTMLInputElement>('input[aria-label="Library link"]')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(link, 'private');
            link.dispatchEvent(new Event('input', { bubbles: true }));
        });
        mocks.editor.generation = 2;
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        await act(async () => button('Set up manually with a library link').click());
        expect(container.querySelector<HTMLInputElement>('input[aria-label="Library link"]')!.value).toBe('');
        mocks.editor.revision = undefined;
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(input()).toBeNull();
        expect(button('Retry')).toBeDefined();
    });

    it('suggests institutions with their country as the user types, and credits the list', async () => {
        await type('harv');
        expect(options().map((o) => o.textContent)).toEqual([
            'Harvard UniversityUnited States',
            'Harvard Medical SchoolUnited States',
        ]);
        expect(input().getAttribute('aria-expanded')).toBe('true');
        expect(container.textContent).toContain('Institution suggestions use data from Hipo university-domains-list (MIT) and libproxy-db (CC BY-SA 4.0).');
        expect(mocks.lookupLibrary).not.toHaveBeenCalled();
    });

    it('looks up a picked suggestion with its country and offers to connect', async () => {
        mocks.lookupLibrary.mockResolvedValue(FOUND);
        await type('harv');
        await act(async () => options()[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 })));
        expect(mocks.lookupLibrary).not.toHaveBeenCalled();
        await act(async () => (options()[0] as HTMLElement).click());
        expect(mocks.lookupLibrary).toHaveBeenCalledWith('Harvard University', 'United States');
        expect(input().value).toBe('Harvard University');
        expect(container.textContent).toContain('OpenAthens · harvard.edu · United States');
        expect(container.querySelector('input[type=radio]')).toBeNull();

        await act(async () => button('Connect').click());
        expect(mocks.connect).toHaveBeenCalledWith('https://go.openathens.net/redirector/harvard.edu?url=', 'Harvard University');
    });

    it('moves through suggestions with the arrow keys and picks one with Enter', async () => {
        mocks.lookupLibrary.mockResolvedValue(FOUND);
        await type('harv');
        await key('ArrowDown');
        await key('ArrowDown');
        expect(options()[1].getAttribute('aria-selected')).toBe('true');
        expect(input().getAttribute('aria-activedescendant')).toBe(options()[1].id);
        await key('Enter');
        expect(mocks.lookupLibrary).toHaveBeenCalledWith('Harvard Medical School', 'United States');
    });

    it('looks up typed text without a country when no suggestion is chosen', async () => {
        mocks.lookupLibrary.mockResolvedValue({ status: 'not_found', candidates: [], options: [] });
        await type('Deep Springs College');
        await key('Enter');
        expect(mocks.lookupLibrary).toHaveBeenCalledWith('Deep Springs College', null);
        expect(container.textContent).toContain('No library link found for “Deep Springs College”.');
    });

    it('leaves keys to an input method while it composes', async () => {
        await type('harv');
        await key('ArrowDown', { isComposing: true });
        await key('Enter', { isComposing: true });
        expect(options().some((o) => o.getAttribute('aria-selected') === 'true')).toBe(false);
        expect(mocks.lookupLibrary).not.toHaveBeenCalled();
    });

    it('closes the suggestions with Escape', async () => {
        await type('harv');
        await key('Escape');
        expect(options()).toHaveLength(0);
        expect(input().getAttribute('aria-expanded')).toBe('false');
    });

    it('lets the user pick among the institutions an ambiguous name could mean', async () => {
        mocks.lookupLibrary.mockResolvedValue({
            status: 'ambiguous',
            candidates: [],
            options: [
                { institution_name: 'Trinity College', country: 'United States', candidates: [{ kind: 'openathens', prefix: 'https://go.openathens.net/redirector/trincoll.edu?url=', verified: true, confirmed: true }] },
                { institution_name: 'Trinity College Dublin', country: 'Ireland', candidates: [] },
            ],
        });
        await type('Trinity');
        await act(async () => button('Look up').click());
        expect(container.textContent).toContain('could mean more than one institution');
        const choice = (country: string) => Array.from(container.querySelectorAll('.library-access-choice')).find((b) => b.textContent?.includes(country)) as HTMLButtonElement;
        await act(async () => choice('United States').click());
        expect(container.textContent).toContain('OpenAthens · trincoll.edu');
        expect(mocks.lookupLibrary).toHaveBeenCalledTimes(1);

        // An option the lookup found no link for yet is looked up on its own.
        await act(async () => button('Look up').click());
        mocks.lookupLibrary.mockResolvedValue({ status: 'not_found', institution_name: 'Trinity College Dublin', country: 'Ireland', candidates: [], options: [] });
        mocks.lookupLibrary.mockRejectedValueOnce(new Error('offline'));
        await act(async () => choice('Ireland').click());
        expect(mocks.lookupLibrary).toHaveBeenLastCalledWith('Trinity College Dublin', 'Ireland');
        await act(async () => button('Look up').click());
        expect(mocks.lookupLibrary).toHaveBeenLastCalledWith('Trinity College Dublin', 'Ireland');
        expect(container.textContent).toContain('Trinity College Dublin');
        expect(container.textContent).toContain("Beaver can't connect to this library directly.");
        expect(container.textContent).toContain('My university uses a VPN');
        expect(container.textContent).not.toContain('Check the spelling');
    });

    it('says why a lookup failed', async () => {
        mocks.lookupLibrary.mockRejectedValue(new ApiError(429, 'Too Many Requests'));
        await type('Harvard University');
        await act(async () => button('Look up').click());
        expect(container.textContent).toContain('Too many lookups for now.');
    });

    it('drops an answer once the user edits the name', async () => {
        mocks.lookupLibrary.mockResolvedValue(FOUND);
        await type('Harvard University');
        await act(async () => button('Look up').click());
        expect(container.textContent).toContain('OpenAthens · harvard.edu');
        await type('Harvard Univ');
        expect(container.textContent).not.toContain('OpenAthens · harvard.edu');
    });

    it("shows an EZproxy library's sign-in host before Connect, and connects with it", async () => {
        mocks.lookupLibrary.mockResolvedValue({
            status: 'found',
            institution_name: 'University of Michigan',
            candidates: [{ kind: 'ezproxy', prefix: 'https://proxy.lib.umich.edu/login?url=', verified: true, confirmed: true }],
            options: [],
        });
        await type('Michigan');
        await act(async () => button('Look up').click());
        expect(container.textContent).toContain('EZproxy · proxy.lib.umich.edu');
        expect(container.textContent).toContain('Check the library address');
        expect(container.querySelector('input[type=radio]')).toBeNull();
        // A confirmed link connects in one click.
        expect(container.textContent).not.toContain('Beaver found this EZproxy link for');
        expect(confirmBox()).toBeNull();
        await act(async () => button('Connect')!.click());
        expect(mocks.connect).toHaveBeenCalledWith('https://proxy.lib.umich.edu/login?url=', 'University of Michigan');
    });

    describe('a university sign-in', () => {
        const idp = (entityId: string, host: string, name: string) => ({
            kind: 'saml', prefix: '', verified: true, confirmed: true, entity_id: entityId, sso_hosts: [host], display_name: name,
        });
        const TUEBINGEN = {
            status: 'found',
            institution_name: 'University of Tübingen',
            country: 'Germany',
            candidates: [
                idp('https://idp.uni-tuebingen.de/shibboleth', 'idp.uni-tuebingen.de', 'University of Tübingen'),
                idp('https://auth.medizin.uni-tuebingen.de', 'auth.medizin.uni-tuebingen.de', 'University Hospital Tuebingen'),
            ],
            options: [],
        };

        it('connects with the only sign-in, named after the institution, saying what it works with', async () => {
            mocks.lookupLibrary.mockResolvedValue({ ...TUEBINGEN, candidates: [TUEBINGEN.candidates[0]] });
            await type('Tübingen');
            await act(async () => button('Look up').click());
            expect(container.textContent).toContain('Direct sign-in · idp.uni-tuebingen.de · Germany');
            expect(container.textContent).toContain('Works only with publishers that accept your university’s sign-in');
            expect(container.querySelector('input[type="radio"]')).toBeNull();
            await act(async () => button('Connect').click());
            expect(mocks.connect).toHaveBeenCalledWith('saml:idp.uni-tuebingen.de|https://idp.uni-tuebingen.de/shibboleth', 'University of Tübingen');
        });

        it.each([
            ['University of Tübingen', 'Germany', 'idp.uni-tuebingen.de'],
            ['Universiteit Leiden', 'Netherlands', 'login.example.nl'],
        ])('keeps the chat handoff after Direct sign-in to %s and only reviews on request', async (name, country, host) => {
            container.firstElementChild!.scrollIntoView = vi.fn();
            mocks.takeFocus.mockReturnValueOnce({ fromChat: true });
            await act(async () => window.dispatchEvent(new Event('focus')));
            mocks.lookupLibrary.mockResolvedValue({
                ...TUEBINGEN, institution_name: name, country, candidates: [idp('https://' + host + '/idp', host, name)],
            });
            await type(name);
            await act(async () => button('Look up').click());
            expect(container.textContent).toContain('Direct sign-in · ' + host + ' · ' + country);
            await act(async () => button('Connect').click());
            mocks.editor.prefix = mocks.connect.mock.calls[0][0];
            mocks.snapshot = { name, kind: 'saml', connected: true, activity: null, state: 'live' };
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
            expect(container.textContent).toContain('Return to your chat to get the missing PDFs.');
            expect(mocks.findMissing).not.toHaveBeenCalled();
            await act(async () => button('Find missing PDFs…').click());
            expect(mocks.findMissing).toHaveBeenCalledExactlyOnceWith('library');
        });

        it('lets the user pick among several, the institution\'s own picked first', async () => {
            mocks.lookupLibrary.mockResolvedValue(TUEBINGEN);
            await type('Tübingen');
            await act(async () => button('Look up').click());
            const radios = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
            expect(radios.map((radio) => radio.checked)).toEqual([true, false]);
            await act(async () => radios[1].click());
            expect(radios[1].closest('label')?.textContent).toContain('auth.medizin.uni-tuebingen.de');
            await act(async () => button('Connect').click());
            expect(mocks.connect).toHaveBeenCalledWith(
                'saml:auth.medizin.uni-tuebingen.de|https://auth.medizin.uni-tuebingen.de', 'University Hospital Tuebingen',
            );
        });

        it('keeps Connect available when the publisher could not confirm the return', async () => {
            mocks.editor.prefix = 'saml:idp.example.edu|urn:example:university';
            mocks.snapshot = { connected: false, kind: 'saml', name: 'Example', activity: null, connectOutcome: 'return_failed' };
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
            expect(container.textContent).toContain('Not connected');
            expect(container.textContent).toContain('idp.example.edu');
            expect(container.textContent).toContain("publisher didn’t confirm your direct sign-in");
            expect(container.textContent).not.toContain("didn't open");
            await act(async () => button('Try again').click());
            expect(mocks.connect).toHaveBeenCalledWith(mocks.editor.prefix, 'Example');
        });

        it('blames the publisher\'s outage, not the link, and keeps Try again', async () => {
            mocks.editor.prefix = 'https://go.openathens.net/redirector/library.example.edu?url=';
            mocks.snapshot = { connected: false, kind: 'openathens', name: 'Example', activity: null, connectOutcome: 'publisher_down' };
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
            expect(container.textContent).toContain('Springer Nature’s sign-in isn’t working right now');
            expect(container.textContent).not.toContain('check the link');
            expect(button('Try again').disabled).toBe(false);
        });

        it('explains how to retry or choose another university sign-in with a library saved', async () => {
            mocks.editor.prefix = 'saml:idp.uni-tuebingen.de|https://idp.uni-tuebingen.de/shibboleth';
            mocks.snapshot = { connected: false, kind: 'saml', name: 'University of Tübingen', activity: null, connectOutcome: 'unconfirmed' };
            mocks.connect.mockResolvedValue('unconfirmed');
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
            expect(container.textContent).toContain('Not connected');
            expect(container.textContent).toContain('idp.uni-tuebingen.de');
            await act(async () => button('Try again').click());
            expect(container.textContent).toContain("Direct sign-in didn’t open.");
            expect(button('Remove library').disabled).toBe(false);
        });
    });

    describe('an EZproxy link Beaver could not confirm', () => {
        const SALEM = {
            status: 'found',
            institution_name: 'Salem Public Library',
            country: 'United States',
            candidates: [{
                kind: 'ezproxy',
                prefix: 'https://proxy7.noblenet.org/login?url=',
                verified: true,
                confirmed: false,
                evidence_url: 'https://www.salempl.org/research',
            }],
            options: [],
        };

        it('warns with the site that named it, and connects only once the user confirms that site', async () => {
            mocks.lookupLibrary.mockResolvedValue(SALEM);
            await type('Salem Public Library');
            await act(async () => button('Look up').click());

            const warning = container.querySelector('.library-access-warning')!;
            expect(warning.querySelector('svg')).not.toBeNull();
            expect(warning.textContent).toContain(
                'Beaver found this EZproxy link for proxy7.noblenet.org on salempl.org. Beaver couldn’t verify that this site belongs to Salem Public Library. ' +
                    'If it doesn’t, the sign-in page could be fake and steal your library password.',
            );
            // The site links to the page that named the proxy, for the user to check.
            const page = warning.querySelector<HTMLAnchorElement>('a')!;
            expect(page.textContent).toBe('salempl.org');
            expect(page.getAttribute('href')).toBe('https://www.salempl.org/research');
            expect(page.getAttribute('title')).toBe('https://www.salempl.org/research');
            // The confirmation sits in the warning; the proxy Connect opens is the subtitle.
            expect(warning.contains(confirmBox())).toBe(true);
            expect(warning.textContent).toContain("salempl.org is my library's website");
            expect(container.textContent).toContain('EZproxy · proxy7.noblenet.org');
            expect(container.textContent).not.toContain('Library link found and checked.');
            expect(container.textContent).not.toContain('Connect opens');

            expect(confirmBox()!.checked).toBe(false);
            expect(button('Connect').disabled).toBe(true);
            await act(async () => button('Connect').click());
            expect(mocks.connect).not.toHaveBeenCalled();

            await act(async () => confirmBox()!.click());
            expect(button('Connect').disabled).toBe(false);
            await act(async () => confirmBox()!.click());
            expect(button('Connect').disabled).toBe(true);

            await act(async () => confirmBox()!.click());
            await act(async () => button('Connect').click());
            expect(mocks.connect).toHaveBeenCalledWith('https://proxy7.noblenet.org/login?url=', 'Salem Public Library');
        });

        it('asks again after a new lookup, even with the same answer', async () => {
            mocks.lookupLibrary.mockResolvedValue(SALEM);
            await type('Salem Public Library');
            await act(async () => button('Look up').click());
            await act(async () => confirmBox()!.click());
            expect(button('Connect').disabled).toBe(false);

            await act(async () => button('Look up').click());
            expect(confirmBox()!.checked).toBe(false);
            expect(button('Connect').disabled).toBe(true);
        });

        it('asks for each unconfirmed option of an ambiguous name, and not for a confirmed one', async () => {
            mocks.lookupLibrary.mockResolvedValue({
                status: 'ambiguous',
                candidates: [],
                options: [
                    { institution_name: 'Salem State University', country: 'United States', candidates: [{ kind: 'ezproxy', prefix: 'https://login.salemstate.idm.oclc.org/login?url=', verified: true, confirmed: true }] },
                    { institution_name: 'Salem Public Library', country: 'United States', candidates: SALEM.candidates },
                ],
            });
            await type('Salem');
            await act(async () => button('Look up').click());
            const choice = (name: string) => Array.from(container.querySelectorAll('.library-access-choice')).find((b) => b.textContent?.startsWith(name)) as HTMLButtonElement;

            await act(async () => choice('Salem Public Library').click());
            expect(container.textContent).toContain('link for proxy7.noblenet.org on salempl.org');
            await act(async () => confirmBox()!.click());
            expect(button('Connect').disabled).toBe(false);

            await act(async () => button('Look up').click());
            await act(async () => choice('Salem State University').click());
            expect(container.textContent).not.toContain('Beaver found this EZproxy link for');
            expect(confirmBox()).toBeNull();
            expect(button('Connect').disabled).toBe(false);

            await act(async () => button('Look up').click());
            await act(async () => choice('Salem Public Library').click());
            expect(confirmBox()!.checked).toBe(false);
            expect(button('Connect').disabled).toBe(true);
        });

        it('asks again when the shown result is replaced in place', async () => {
            const onConnect = vi.fn();
            const done = (): LookupState => ({ state: 'done', label: 'Salem', view: lookupView(SALEM as any) });
            const render = (lookup: LookupState) => act(async () => root.render(
                React.createElement(LookupResult, { lookup, disabled: false, onConnect, onChoose: vi.fn() }),
            ));
            await render(done());
            await act(async () => confirmBox()!.click());
            expect(button('Connect').disabled).toBe(false);
            await render(done());
            expect(confirmBox()!.checked).toBe(false);
            expect(button('Connect').disabled).toBe(true);
        });
    });

    it('connects with a pasted EZproxy link, saying where it signs in', async () => {
        await act(async () => button('Set up manually with a library link').click());
        const link = container.querySelector<HTMLInputElement>('input[aria-label="Library link"]')!;
        await act(async () => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
            setter.call(link, 'https://ezproxy.lib.example.edu:2443/login?qurl=https%3A%2F%2Fdoi.org%2F10.1');
            link.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(container.textContent).toContain('Signs in at ezproxy.lib.example.edu:2443');
        const connect = [...container.querySelectorAll('button')].filter((node) => node.textContent === 'Connect').pop()!;
        await act(async () => connect.click());
        expect(mocks.connect).toHaveBeenCalledWith('https://ezproxy.lib.example.edu:2443/login?qurl=', 'Example Library');
    });

    it('connects with a pasted link from manual setup', async () => {
        await act(async () => button('Set up manually with a library link').click());
        const link = container.querySelector<HTMLInputElement>('input[aria-label="Library link"]')!;
        await act(async () => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
            setter.call(link, 'https://go.openathens.net/redirector/ucl.ac.uk?url=https%3A%2F%2Fdoi.org%2F10.1');
            link.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => button('Connect').click());
        expect(mocks.connect).toHaveBeenCalledWith('https://go.openathens.net/redirector/ucl.ac.uk?url=', 'UCL Library');
    });
});

describe('LibraryAccessSection with a library set up', () => {
    it('shows the connected library and disconnects it', async () => {
        mocks.snapshot = { connected: true, state: 'live', name: 'Harvard University', activity: null };
        mocks.editor.prefix = 'https://go.openathens.net/redirector/harvard.edu?url=';
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('Harvard University');
        expect(container.textContent).toContain('Connected');
        expect(container.textContent).toContain('harvard.edu');
        expect(container.textContent).toContain('Publishers may restrict access');
        expect(container.textContent).toContain('40 PDF requests a day through Harvard University. Failed attempts count.');
        expect(input()).toBeNull();
        await act(async () => button('Remove library').click());
        expect(container.textContent).toContain('Your Zotero items won’t change.');
        expect(mocks.disconnect).not.toHaveBeenCalled();
        await act(async () => button('Cancel').click());
        expect(mocks.disconnect).not.toHaveBeenCalled();
        await act(async () => button('Remove library').click());
        await act(async () => button('Remove').click());
        expect(mocks.disconnect).toHaveBeenCalledTimes(1);
    });

    it.each(['unknown', 'needs_sign_in'])('distinguishes %s from a live session', async (state) => {
        mocks.snapshot = { connected: true, state, name: 'Northlake', activity: null };
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).not.toContain('Library saved');
        expect(container.textContent).not.toContain('import card');
        expect(container.textContent?.includes('Sign-in required')).toBe(state === 'needs_sign_in');
        expect(!!container.querySelector('.library-access-saved-status')).toBe(state === 'needs_sign_in');
        expect(container.textContent).not.toContain('Connected');
    });

    it('offers to sign in again with a saved library that is not connected', async () => {
        mocks.snapshot = { connected: false, name: 'Harvard University', activity: null };
        mocks.editor.prefix = 'https://go.openathens.net/redirector/harvard.edu?url=';
        // The library publishes how the Connect ended before it resolves.
        mocks.connect.mockImplementation(async () => {
            mocks.snapshot = { ...mocks.snapshot, connectOutcome: 'closed' };
            root.render(React.createElement(LibraryAccessSection));
            return 'closed';
        });
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('Not connected');
        expect(container.textContent).toContain('Sign in on this computer to access your library.');
        expect(container.textContent).toContain('harvard.edu');
        await act(async () => button('Connect').click());
        expect(mocks.connect).toHaveBeenCalledWith('https://go.openathens.net/redirector/harvard.edu?url=', 'Harvard University');
        // The new snapshot reaches the section the way `useLibraryAccess` delivers it: a re-render.
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('The window closed before sign-in finished');
    });

    it('shows how the last Connect ended when Settings open again', async () => {
        mocks.snapshot = { connected: false, name: 'Harvard University', activity: null, connectOutcome: 'timed_out' };
        mocks.editor.prefix = 'https://go.openathens.net/redirector/harvard.edu?url=';
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('Sign-in timed out');
        expect(button('Try again').disabled).toBe(false);
    });

    it('shows a sign-in already running, and waits for it instead of starting another', async () => {
        mocks.snapshot = { connected: false, name: 'Harvard University', activity: { step: 'sign_in' } };
        mocks.editor.prefix = 'https://go.openathens.net/redirector/harvard.edu?url=';
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('Waiting for sign-in');
        expect(container.querySelector('.library-access-status svg')).toBeNull();
        expect(container.textContent).toContain('Continue in the library window.');
        expect(container.textContent).not.toContain('It closes when you');
        expect(button('Connect')).toBeUndefined();
        expect(button('Remove library')).toBeUndefined();
    });

    it('shows the import card signing in again with a connected library, and keeps it from being disconnected', async () => {
        mocks.snapshot = { connected: true, state: 'live', name: 'Harvard University', activity: { step: 'sign_in' } };
        mocks.editor.prefix = 'https://go.openathens.net/redirector/harvard.edu?url=';
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('Waiting for sign-in');
        expect(container.querySelector('.library-access-status svg')).toBeNull();
        expect(container.textContent).toContain('harvard.edu');
        expect(container.textContent).not.toContain('Connected');
        expect(container.textContent).toContain('Continue in the library window.');
        expect(button('Remove library')).toBeUndefined();
        expect(mocks.disconnect).not.toHaveBeenCalled();
    });

    describe('VPN', () => {
        const NOT_FOUND = { status: 'not_found', institution_name: 'Humboldt-Universität zu Berlin', country: 'Germany', candidates: [], options: [] };

        it('offers one VPN setup alongside manual links and suggests the recognised name', async () => {
            mocks.lookupLibrary.mockResolvedValue(NOT_FOUND);
            await type('Humboldt');
            await key('Enter');
            await act(async () => button('Set up manually with a library link').click());
            expect(container.textContent).toContain('40 PDF requests a day through your institution');
            expect(container.textContent?.match(/My university uses a VPN/g)).toHaveLength(1);
            await act(async () => button('My university uses a VPN').click());
            expect(container.textContent).not.toContain('40 PDF requests');
            expect(container.querySelector('input[aria-label="Library link"]')).toBeNull();
            expect(mocks.saveVpn).not.toHaveBeenCalled();
            await act(async () => button('Save VPN reminder').click());
            expect(mocks.saveVpn).toHaveBeenCalledWith('Humboldt-Universität zu Berlin');
        });

        it('can save the VPN without a lookup and follows changes to the search', async () => {
            await act(async () => button('My university uses a VPN').click());
            expect(button('Save VPN reminder').disabled).toBe(true);
            const name = container.querySelector<HTMLInputElement>('input[aria-label="University name for VPN"]')!;
            await type('A'.repeat(201));
            expect(button('Save VPN reminder').disabled).toBe(true);
            expect(container.textContent).toContain('200 characters');
            await type('Northlake');
            expect(name.value).toBe('Northlake');
            await act(async () => {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
                setter.call(name, ' TU Berlin ');
                name.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await act(async () => button('Save VPN reminder').click());
            expect(mocks.saveVpn).toHaveBeenCalledWith('TU Berlin');
        });

        it('shows a saved VPN with Remove and no Connect, and says what Beaver can and cannot do', async () => {
            mocks.snapshot = { connected: false, kind: 'vpn', name: 'Humboldt-Universität zu Berlin', activity: null };
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
            expect(container.textContent).toContain('Humboldt-Universität zu Berlin');
            expect(container.textContent).toContain('VPN');
            expect(container.textContent).toContain("Beaver can’t turn it on or check its status.");
            expect(container.textContent).toContain('before getting PDFs in chat');
            expect(container.textContent).not.toContain('40 PDF requests');
            expect(button('Connect')).toBeUndefined();
            expect(input()).toBeNull();
            await act(async () => button('Remove reminder').click());
            expect(container.textContent).toContain('Remove this VPN reminder from your Beaver account on all computers?');
            await act(async () => button('Remove').click());
            expect(mocks.disconnect).toHaveBeenCalled();
        });
    });

    it('says when OpenAthens turned the link away at Connect', async () => {
        mocks.snapshot = { connected: false, name: 'University of Oxford', activity: null, connectOutcome: 'not_enabled' };
        mocks.editor.prefix = 'https://go.openathens.net/redirector/ox.ac.uk?url=';
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain("OpenAthens disabled this library link.");
        expect(container.textContent).toContain('Not connected');
        expect(container.textContent).toContain('ox.ac.uk');
        expect(button('Connect')).toBeUndefined();
        expect(button('Remove library').disabled).toBe(false);
    });
});

describe('choosing and changing a library sign-in', () => {
    const proxy = (host: string) => ({
        kind: 'ezproxy', prefix: `https://${host}/login?url=`, verified: true, confirmed: true,
    });
    const idp = {
        kind: 'saml', prefix: '', verified: true, confirmed: true,
        display_name: 'University Account', entity_id: 'urn:example:campus', sso_hosts: ['login.example.edu'],
    };
    const mixed = {
        ...FOUND,
        institution_name: 'Example University',
        candidates: [idp, proxy('proxy.example.edu'), ...FOUND.candidates, proxy('med.example.edu')],
    };
    const radios = () => Array.from(container.querySelectorAll<HTMLInputElement>('input[type=radio]'));
    const click = (label: string) => act(async () => button(label).click());
    const pick = (index: number) => act(async () => radios()[index].click());
    const reopen = async () => {
        await act(async () => root.render(null));
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
    };
    async function find(response = mixed) {
        mocks.lookupLibrary.mockResolvedValue(response);
        await type('Example');
        await key('Enter');
    }

    it('shows all methods, recommends the highest ranked and connects to the chosen proxy', async () => {
        await find();
        expect(radios().map((input) => input.checked)).toEqual([true, false, false, false]);
        expect(radios()[0].closest('label')?.textContent).toContain('Recommended');
        expect(radios()[1].closest('label')?.textContent).toContain('proxy.example.edu');
        expect(radios()[2].closest('label')?.textContent).toContain('med.example.edu');
        expect(radios()[3].closest('label')?.textContent).toContain('University Account');
        const help = container.querySelector<HTMLButtonElement>('.library-access-help')!;
        await act(async () => help.focus());
        expect(container.querySelector('[role=tooltip]')?.textContent).toContain('EZproxy opens articles');
        await act(async () => help.blur());
        expect(container.querySelector('[role=tooltip]')).toBeNull();
        await pick(2);
        await click('Connect');
        expect(mocks.connect).toHaveBeenCalledWith(mixed.candidates[3].prefix, mixed.institution_name);
    });

    it('uses the chosen institution’s own options, including the exact SAML provider', async () => {
        mocks.lookupLibrary.mockResolvedValue({
            status: 'ambiguous', candidates: [], options: [FOUND, mixed],
        });
        await type('Example');
        await key('Enter');
        await act(async () => container.querySelectorAll<HTMLButtonElement>('.library-access-choice')[1].click());
        await pick(3);
        expect(container.textContent).toContain('Works only with publishers that accept your university’s sign-in');
        await click('Connect');
        expect(mocks.lookupLibrary).toHaveBeenCalledTimes(1);
        expect(mocks.connect).toHaveBeenCalledWith('saml:login.example.edu|urn:example:campus', mixed.institution_name);
    });

    it('never reuses approval, even between links on the same evidence site or after returning to a choice', async () => {
        const unconfirmed = (host: string) => ({
            ...proxy(host), confirmed: false, evidence_url: `https://example.edu/${host}`,
        });
        await find({ ...mixed, candidates: [
            unconfirmed('a.example.edu'), idp, unconfirmed('b.example.edu'),
            { ...unconfirmed('bad.example.edu'), evidence_url: 'javascript:alert(1)' },
        ] });
        expect(radios()).toHaveLength(3);
        expect(container.textContent).not.toContain('bad.example.edu');
        await pick(1);
        await act(async () => confirmBox()!.click());
        expect(button('Connect').disabled).toBe(false);
        await pick(2);
        expect(confirmBox()?.checked).toBe(false);
        expect(container.querySelector('.library-access-warning a')?.getAttribute('href')).toBe('https://example.edu/b.example.edu');
        await click('Connect');
        expect(mocks.connect).not.toHaveBeenCalled();
        await pick(0);
        expect(confirmBox()).toBeNull();
        await pick(1);
        expect(button('Connect').disabled).toBe(true);
        await act(async () => confirmBox()!.click());
        await click('Connect');
        expect(mocks.connect).toHaveBeenCalledWith(proxy('a.example.edu').prefix, mixed.institution_name);
    });

    it('keeps the synced method selected before any sign-in on this computer', async () => {
        mocks.editor.generation = 93;
        mocks.snapshot = { name: mixed.institution_name, connected: false, kind: 'ezproxy', activity: null };
        mocks.editor.prefix = mixed.candidates[1].prefix;
        mocks.lookupLibrary.mockResolvedValue(mixed);
        await reopen();
        await click('Look up methods');
        expect(radios()[1].checked).toBe(true);
        expect(button('Switch').disabled).toBe(true);
        await pick(0);
        expect(container.textContent).toContain('on all computers even if sign-in fails');
        expect(button('Switch').disabled).toBe(false);
        await click('Set up manually with a library link');
        expect(button('Connect')).toBeUndefined();
    });

    it('filters unsafe provider identifiers and keeps the new save locked through sign-in', async () => {
        const done = Promise.withResolvers<string>();
        mocks.connect.mockImplementationOnce((prefix, name) => {
            mocks.editor.revision = 1;
            mocks.editor.prefix = prefix;
            mocks.snapshot = { name, connected: false, kind: 'ezproxy', activity: null };
            root.render(React.createElement(LibraryAccessSection));
            return done.promise;
        });
        await find({ ...mixed, institution_name: 'X'.repeat(201),
            candidates: [{ ...idp, entity_id: 'urn:example;session=private' }, proxy('proxy.example.edu')] });
        expect(container.textContent).not.toContain('Direct sign-in');
        await click('Connect');
        expect(mocks.connect).toHaveBeenCalledWith(proxy('proxy.example.edu').prefix, 'Example Library');
        expect(container.textContent).toContain('Signing in…');
        expect(container.querySelector('.library-access-status svg')).not.toBeNull();
        expect(button('Remove library')).toBeUndefined();
        await act(async () => done.resolve('closed'));
        expect(button('Remove library')).toBeDefined();
    });

    it('reopens the options, cancels without disconnecting, switches, and retries the failed selection', async () => {
        mocks.connect.mockImplementation(async (prefix, name) => {
            const connected = prefix === mixed.candidates[1].prefix;
            mocks.editor.prefix = prefix;
            mocks.snapshot = { name, connected, kind: 'ezproxy', state: connected ? 'live' : 'unknown',
                activity: null, connectOutcome: connected ? null : 'timed_out' };
            root.render(React.createElement(LibraryAccessSection));
            return connected ? 'signed_in' : 'timed_out';
        });
        await find();
        await pick(1);
        await click('Connect');
        await reopen();
        await click('Change method');
        expect(input()).toBeNull();
        expect(container.textContent?.split(mixed.institution_name)).toHaveLength(2);
        expect(radios()).toHaveLength(4);
        expect(radios()[1].closest('label')?.textContent).toContain('Current');
        expect(radios()[1].checked).toBe(true);
        expect(document.activeElement).toBe(radios()[1]);
        expect(button('Switch').disabled).toBe(true);
        await pick(2);
        expect(button('Switch').disabled).toBe(false);
        expect(container.textContent).toContain('even if sign-in fails');
        await click('Cancel');
        expect(document.activeElement).toBe(button('Change method'));
        expect(container.textContent).toContain('EZproxy · proxy.example.edu');
        expect(mocks.disconnect).not.toHaveBeenCalled();
        expect(mocks.connect).toHaveBeenCalledTimes(1);
        await click('Change method');
        await pick(2);
        await click('Switch');
        expect(container.textContent).toContain('EZproxy · med.example.edu');
        expect(container.textContent).toContain('Sign-in timed out');
        expect(button('Change method')).toBeDefined();
        await click('Try again');
        expect(document.activeElement).toBe(container.querySelector('.library-access-saved-name'));
        expect(mocks.connect).toHaveBeenLastCalledWith(mixed.candidates[3].prefix, mixed.institution_name);
        await click('Change method');
        expect(input()).toBeNull();
        expect(radios()[1].closest('label')?.textContent).toContain('proxy.example.edu');
        expect(mocks.lookupLibrary).toHaveBeenCalledTimes(1);
        expect(radios()[1].checked).toBe(true);
        expect(document.activeElement).toBe(radios()[1]);
        expect(radios()[1].closest('label')?.textContent).toContain('Previously connected');
        await click('Switch');
        expect(container.textContent).toContain('Connected');
    });

    it('keeps safety guidance when replacing a working sign-in', async () => {
        mocks.snapshot = { name: 'Example University', connected: true, kind: 'ezproxy', state: 'live', activity: null };
        mocks.editor.prefix = proxy('before.example.edu').prefix;
        await reopen();
        mocks.lookupLibrary.mockResolvedValue({ ...mixed, candidates: [idp, { ...proxy('new.example.edu'), verified: false }] });
        await click('Look up methods');
        expect(container.querySelector('.library-access-help')?.getAttribute('aria-label')).toContain('some publishers');
        await pick(1);
        expect(container.textContent).toContain("couldn't check this link automatically");
        expect(container.textContent).toContain('even if sign-in fails');
    });

    it('keeps the fallback selected without recommending an unchecked address', async () => {
        await find({ ...mixed, institution_name: ' Example University ', candidates: [
            { ...proxy('one.example.edu'), verified: false },
            { ...proxy('two.example.edu'), verified: false },
        ] });
        expect(radios()[0].checked).toBe(true);
        expect(container.textContent).not.toContain('Recommended');
        expect(container.textContent).toContain("couldn't check this link automatically");
        await click('Connect');
        expect(mocks.connect).toHaveBeenCalledWith(proxy('one.example.edu').prefix, 'Example University');
    });

    it('offers an explicit address update for a saved provider only when new sign-in hosts appear', async () => {
        mocks.snapshot = { name: 'Example University', connected: true, kind: 'saml', state: 'live', activity: null };
        mocks.editor.prefix = 'saml:old.example.edu,login.example.edu|urn:example:campus';
        await reopen();
        mocks.lookupLibrary.mockResolvedValue({ ...mixed, candidates: [
            { ...idp, sso_hosts: ['login.example.edu', 'old.example.edu'] },
        ] });
        await click('Look up methods');
        expect(container.textContent).toContain('No other methods found');
        expect(button('Connect')).toBeUndefined();
        await click('Cancel');
        expect(button('Other setup options')).toBeDefined();
        mocks.editor.prefix = 'saml:old.example.edu|urn:example:campus';
        await reopen();
        mocks.lookupLibrary.mockResolvedValue({ ...mixed, candidates: [{ ...idp, sso_hosts: ['new.example.edu'] }] });
        await click('Look up methods');
        expect(container.textContent).toContain('new.example.edu (updated)');
        expect(mocks.connect).not.toHaveBeenCalled();
        await click('Switch');
        expect(mocks.connect).toHaveBeenCalledWith('saml:new.example.edu|urn:example:campus', mixed.institution_name);
    });

    it('does not describe a new sign-in address as previously connected after a failed switch', async () => {
        mocks.snapshot = { name: 'Former University', connected: true, kind: 'saml', state: 'live', activity: null };
        mocks.editor.prefix = 'saml:former.example.edu|urn:example:campus';
        mocks.lookupLibrary.mockResolvedValue({ ...mixed, institution_name: 'Former University', candidates: [idp, proxy('new.example.edu')] });
        await reopen();
        await click('Look up methods');
        expect(radios()[1].closest('label')?.textContent).toContain('Updated');
        await pick(0);
        await click('Switch');
        mocks.snapshot = { name: 'Former University', connected: false, kind: 'ezproxy', activity: null, connectOutcome: 'closed' };
        mocks.editor.prefix = proxy('new.example.edu').prefix;
        await reopen();
        await click('Change method');
        expect(radios()[1].checked).toBe(true);
        expect(container.textContent).not.toContain('Previously connected');
    });

    it('offers manual setup and VPN without promising another sign-in when the lookup had only one', async () => {
        await find({ ...mixed, candidates: [idp] });
        await click('Connect');
        mocks.snapshot = { name: mixed.institution_name, connected: false, kind: 'saml', activity: null, connectOutcome: 'timed_out' };
        mocks.editor.prefix = 'saml:login.example.edu|urn:example:campus';
        await reopen();
        expect(button('Change method')).toBeUndefined();
        await click('Other setup options');
        expect(button('Set up manually with a library link')).toBeDefined();
        expect(button('My university uses a VPN')).toBeDefined();
        expect(input()).toBeNull();
        expect(mocks.lookupLibrary).toHaveBeenCalledTimes(1);
    });

    it('keeps the chosen sign-in and manual draft while exploring the other setup paths', async () => {
        await find();
        await pick(2);
        const manual = 'Set up manually with a library link';
        await click(manual);
        const link = () => container.querySelector<HTMLInputElement>('input[aria-label="Library link"]')!;
        await act(async () => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
            setter.call(link(), 'https://library.example.edu');
            link().dispatchEvent(new Event('input', { bubbles: true }));
        });
        await click(manual);
        expect(radios()[2].checked).toBe(true);
        await click('My university uses a VPN');
        await click('My university uses a VPN');
        expect(radios()[2].checked).toBe(true);
        await click('Look up');
        await click(manual);
        expect(link().value).toBe('https://library.example.edu');
        expect(mocks.connect).not.toHaveBeenCalled();
    });

    it('reuses matching results after the first explicit lookup of an older library', async () => {
        mocks.snapshot = { name: 'Older Library', connected: true, kind: 'ezproxy', state: 'live', activity: null };
        mocks.editor.prefix = proxy('proxy.example.edu').prefix;
        mocks.lookupLibrary.mockResolvedValue({ ...mixed, institution_name: 'Older Library' });
        await reopen();
        await click('Look up methods');
        await click('Cancel');
        await reopen();
        await click('Change method');
        expect(radios()).toHaveLength(4);
        expect(mocks.lookupLibrary).toHaveBeenCalledTimes(1);
        expect(mocks.disconnect).not.toHaveBeenCalled();
    });

    it('keeps both methods visible after an explicit lookup and retries the picked institution', async () => {
        mocks.snapshot = { name: 'Example College', connected: true, state: 'unknown', kind: 'openathens', activity: null };
        mocks.editor.prefix = FOUND.candidates[0].prefix;
        await reopen();
        mocks.lookupLibrary.mockResolvedValueOnce({ status: 'ambiguous', candidates: [], options: [
            { institution_name: ' Example College ', country: 'Canada', candidates: [] },
            { institution_name: 'Example College', country: 'Australia', candidates: [] },
        ] }).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
            ...FOUND, institution_name: 'Example College', country: 'Canada', candidates: [...FOUND.candidates, idp],
        });
        await click('Look up methods');
        await act(async () => container.querySelector<HTMLButtonElement>('.library-access-choice')!.click());
        await click('Retry lookup');
        expect(mocks.lookupLibrary).toHaveBeenLastCalledWith('Example College', 'Canada');
        expect(radios()).toHaveLength(2);
        expect(document.activeElement).toBe(radios()[0]);
        expect(radios()[0].closest('label')?.textContent).toContain('OpenAthens');
        expect(radios()[1].closest('label')?.textContent).toContain('Direct sign-in');
        expect(button('Switch').disabled).toBe(true);
        await pick(1);
        await click('Switch');
        expect(mocks.connect).toHaveBeenCalledWith('saml:login.example.edu|urn:example:campus', 'Example College');
    });

    it('looks up a saved name only on request and ignores a late response after Cancel', async () => {
        mocks.snapshot = { name: 'My Library', connected: true, kind: 'ezproxy', state: 'live', activity: null };
        mocks.editor.prefix = proxy('old.example.edu').prefix;
        await reopen();
        expect(mocks.lookupLibrary).not.toHaveBeenCalled();
        let finish!: (response: unknown) => void;
        mocks.lookupLibrary.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        await click('Look up methods');
        expect(mocks.lookupLibrary).toHaveBeenCalledWith('My Library', null);
        await click('Cancel');
        mocks.lookupLibrary.mockRejectedValueOnce(new Error('offline'));
        await click('Look up methods');
        await act(async () => finish(mixed));
        expect(radios()).toHaveLength(0);
        mocks.lookupLibrary.mockResolvedValueOnce(mixed);
        const manual = button('Set up manually with a library link');
        manual.focus();
        await click('Retry lookup');
        expect(document.activeElement).toBe(manual);
        expect(radios()).toHaveLength(4);
        expect(container.textContent).toContain(mixed.institution_name);
        expect(input()).toBeNull();
        expect(mocks.connect).not.toHaveBeenCalled();
        expect(mocks.disconnect).not.toHaveBeenCalled();

        const otherField = document.createElement('input');
        document.body.appendChild(otherField);
        otherField.focus();
        for (const activity of [{ step: 'sign_in' }, null]) {
            mocks.snapshot = { ...mocks.snapshot, activity };
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
            expect(document.activeElement).toBe(otherField);
        }
        mocks.snapshot = { ...mocks.snapshot, name: 'New library' };
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(document.activeElement).toBe(otherField);
        expect(radios()).toHaveLength(0);
        otherField.remove();
    });
});
