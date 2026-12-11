// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    snapshot: { connected: false, name: null as string | null, activity: null as { step: string } | null, connectOutcome: null as string | null } as {
        connected: boolean; name: string | null; activity: { step: string } | null; connectOutcome?: string | null;
    },
    prefs: {} as Record<string, unknown>,
    lookupLibrary: vi.fn(),
    getInstitutions: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    saveVpn: vi.fn(),
    takeFocus: vi.fn(() => false),
}));

vi.mock('../../../react/host/zotero/components/pdfRecovery/useLibraryAccess', () => ({
    useLibraryAccess: () => mocks.snapshot,
}));
vi.mock('../../../react/host/zotero/components/pdfRecovery/libraryPrompt', () => ({
    takeLibrarySettingsFocus: mocks.takeFocus,
}));
vi.mock('../../../src/services/pdfRecovery/checkWindow', () => ({ canOpenCheckWindow: () => true }));
vi.mock('../../../src/utils/prefs', () => ({ getPref: (key: string) => mocks.prefs[key] }));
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
    mocks.snapshot = { connected: false, name: null, activity: null };
    mocks.prefs = {};
    mocks.getInstitutions.mockResolvedValue(LIST);
    mocks.connect.mockResolvedValue('signed_in');
    (Zotero as any).Beaver = { pdfRecovery: { library: { connect: mocks.connect, disconnect: mocks.disconnect, saveVpn: mocks.saveVpn } } };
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
const button = (label: string) => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)!;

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
        expect(container.textContent).toContain('Library link found and checked.');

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
        await act(async () => choice('Ireland').click());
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
        expect(container.textContent).toContain("Connect opens your library's sign-in at proxy.lib.umich.edu.");
        expect(container.textContent).toContain('Library link found and checked.');
        // A confirmed link connects in one click.
        expect(container.textContent).not.toContain('sign-in link on');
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
            expect(container.textContent).toContain('University sign-in · idp.uni-tuebingen.de · Germany');
            expect(container.textContent).toContain('University sign-in found.');
            expect(container.textContent).toContain('Beaver can use this sign-in at Elsevier, Springer Nature, Wiley');
            expect(container.querySelector('input[type="radio"]')).toBeNull();
            await act(async () => button('Connect').click());
            expect(mocks.connect).toHaveBeenCalledWith('saml:idp.uni-tuebingen.de|https://idp.uni-tuebingen.de/shibboleth', 'University of Tübingen');
        });

        it('lets the user pick among several, the institution\'s own picked first', async () => {
            mocks.lookupLibrary.mockResolvedValue(TUEBINGEN);
            await type('Tübingen');
            await act(async () => button('Look up').click());
            const radios = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
            expect(radios.map((radio) => radio.checked)).toEqual([true, false]);
            await act(async () => radios[1].click());
            expect(container.textContent).toContain('University sign-in · auth.medizin.uni-tuebingen.de');
            await act(async () => button('Connect').click());
            expect(mocks.connect).toHaveBeenCalledWith(
                'saml:auth.medizin.uni-tuebingen.de|https://auth.medizin.uni-tuebingen.de', 'University Hospital Tuebingen',
            );
        });

        it('says when Springer Nature did not send the window on to the university', async () => {
            mocks.prefs.libraryAccessLink = 'saml:idp.uni-tuebingen.de|https://idp.uni-tuebingen.de/shibboleth';
            mocks.snapshot = { connected: false, name: 'University of Tübingen', activity: null, connectOutcome: 'unconfirmed' };
            mocks.connect.mockResolvedValue('unconfirmed');
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
            expect(container.textContent).toContain('Not connected · idp.uni-tuebingen.de');
            await act(async () => button('Connect').click());
            expect(container.textContent).toContain("Springer Nature didn't send Beaver on to this university sign-in.");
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
                "Beaver found this sign-in link on salempl.org but couldn't confirm that the site belongs to Salem Public Library. " +
                    "If it doesn't, the sign-in page could be fake and steal your library password.",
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
            expect(container.textContent).toContain('sign-in link on salempl.org');
            await act(async () => confirmBox()!.click());
            expect(button('Connect').disabled).toBe(false);

            await act(async () => button('Look up').click());
            await act(async () => choice('Salem State University').click());
            expect(container.textContent).not.toContain('sign-in link on');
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
        expect(container.textContent).toContain('EZproxy · signs in at ezproxy.lib.example.edu:2443');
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
        mocks.snapshot = { connected: true, name: 'Harvard University', activity: null };
        mocks.prefs.libraryAccessLink = 'https://go.openathens.net/redirector/harvard.edu?url=';
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('Harvard University');
        expect(container.textContent).toContain('Connected · harvard.edu');
        expect(input()).toBeNull();
        await act(async () => button('Disconnect').click());
        expect(mocks.disconnect).toHaveBeenCalled();
    });

    it('offers to sign in again with a saved library that is not connected', async () => {
        mocks.snapshot = { connected: false, name: 'Harvard University', activity: null };
        mocks.prefs.libraryAccessLink = 'https://go.openathens.net/redirector/harvard.edu?url=';
        // The library publishes how the Connect ended before it resolves.
        mocks.connect.mockImplementation(async () => {
            mocks.snapshot = { ...mocks.snapshot, connectOutcome: 'closed' };
            return 'closed';
        });
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('Not connected · harvard.edu');
        await act(async () => button('Connect').click());
        expect(mocks.connect).toHaveBeenCalledWith('https://go.openathens.net/redirector/harvard.edu?url=', 'Harvard University');
        // The new snapshot reaches the section the way `useLibraryAccess` delivers it: a re-render.
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('the window closed before sign-in finished');
    });

    it('shows how the last Connect ended when Settings open again', async () => {
        mocks.snapshot = { connected: false, name: 'Harvard University', activity: null, connectOutcome: 'timed_out' };
        mocks.prefs.libraryAccessLink = 'https://go.openathens.net/redirector/harvard.edu?url=';
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('Not connected yet: sign-in timed out.');
        expect(button('Connect').disabled).toBe(false);
    });

    it('shows a sign-in already running, and waits for it instead of starting another', async () => {
        mocks.snapshot = { connected: false, name: 'Harvard University', activity: { step: 'sign_in' } };
        mocks.prefs.libraryAccessLink = 'https://go.openathens.net/redirector/harvard.edu?url=';
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('Signing in…');
        expect(container.textContent).toContain('Signing in to your library in its window.');
        expect(container.textContent).not.toContain('It closes when you');
        expect(button('Connect').disabled).toBe(true);
        expect(button('Remove').disabled).toBe(true);
    });

    it('shows the import card signing in again with a connected library, and keeps it from being disconnected', async () => {
        mocks.snapshot = { connected: true, name: 'Harvard University', activity: { step: 'sign_in' } };
        mocks.prefs.libraryAccessLink = 'https://go.openathens.net/redirector/harvard.edu?url=';
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain('Signing in… · harvard.edu');
        expect(container.textContent).not.toContain('Connected');
        expect(container.textContent).toContain('Signing in to your library in its window.');
        expect(button('Disconnect').disabled).toBe(true);
        await act(async () => button('Disconnect').click());
        expect(mocks.disconnect).not.toHaveBeenCalled();
    });

    describe('VPN', () => {
        const NOT_FOUND = { status: 'not_found', institution_name: 'Humboldt-Universität zu Berlin', country: 'Germany', candidates: [], options: [] };

        it('offers the VPN when a recognised institution has no library link, and saves it under its name', async () => {
            mocks.lookupLibrary.mockResolvedValue(NOT_FOUND);
            await type('Humboldt');
            await key('Enter');
            expect(container.textContent).toContain("Beaver can't connect to this library directly.");
            expect(container.textContent).toContain('set it up manually below');
            await act(async () => button('My university uses a VPN').click());
            expect(mocks.saveVpn).toHaveBeenCalledWith('Humboldt-Universität zu Berlin');
        });

        it('does not offer the VPN when a library link is found, or for a name it does not know', async () => {
            mocks.lookupLibrary.mockResolvedValue(FOUND);
            await type('Harvard University');
            await key('Enter');
            expect(container.textContent).toContain('OpenAthens · harvard.edu');
            expect(button('My university uses a VPN')).toBeUndefined();

            mocks.lookupLibrary.mockResolvedValue({ status: 'not_found', candidates: [], options: [] });
            await type('Deep Springs');
            await key('Enter');
            expect(container.textContent).toContain('No library link found');
            expect(button('My university uses a VPN')).toBeUndefined();
        });

        it('saves a VPN from manual setup once a name is entered', async () => {
            await act(async () => button('Set up manually with a library link').click());
            const vpn = button('My university uses a VPN');
            expect(vpn.disabled).toBe(true);
            const name = container.querySelector<HTMLInputElement>('input[aria-label="Library name"]')!;
            await act(async () => {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
                setter.call(name, 'TU Berlin');
                name.dispatchEvent(new Event('input', { bubbles: true }));
            });
            expect(button('My university uses a VPN').disabled).toBe(false);
            await act(async () => button('My university uses a VPN').click());
            expect(mocks.saveVpn).toHaveBeenCalledWith('TU Berlin');
        });

        it('leaves the VPN out of manual setup once a link was found or pasted', async () => {
            await act(async () => button('Set up manually with a library link').click());
            const link = container.querySelector<HTMLInputElement>('input[aria-label="Library link"]')!;
            await act(async () => {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
                setter.call(link, 'https://go.openathens.net/redirector/example.edu?url=');
                link.dispatchEvent(new Event('input', { bubbles: true }));
            });
            expect(button('My university uses a VPN')).toBeUndefined();

            mocks.lookupLibrary.mockResolvedValue(FOUND);
            await type('Harvard University');
            await key('Enter');
            await act(async () => {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
                setter.call(link, '');
                link.dispatchEvent(new Event('input', { bubbles: true }));
            });
            expect(container.textContent).toContain('OpenAthens · harvard.edu');
            expect(button('My university uses a VPN')).toBeUndefined();
        });

        it('shows a saved VPN with Remove and no Connect, and says what Beaver can and cannot do', async () => {
            mocks.snapshot = { connected: false, kind: 'vpn', name: 'Humboldt-Universität zu Berlin', activity: null } as any;
            await act(async () => root.render(React.createElement(LibraryAccessSection)));
            expect(container.textContent).toContain('Humboldt-Universität zu Berlin');
            expect(container.textContent).toContain('VPN');
            expect(container.textContent).toContain("Beaver can't connect the VPN for you or tell whether it's on.");
            expect(container.textContent).toContain('full-tunnel');
            expect(button('Connect')).toBeUndefined();
            expect(input()).toBeNull();
            await act(async () => button('Remove').click());
            expect(mocks.disconnect).toHaveBeenCalled();
        });
    });

    it('says when OpenAthens turned the link away at Connect', async () => {
        mocks.snapshot = { connected: false, name: 'University of Oxford', activity: null, connectOutcome: 'not_enabled' };
        mocks.prefs.libraryAccessLink = 'https://go.openathens.net/redirector/ox.ac.uk?url=';
        await act(async () => root.render(React.createElement(LibraryAccessSection)));
        expect(container.textContent).toContain("Not connected: OpenAthens says this link isn't enabled for your institution.");
        expect(container.textContent).toContain('Not connected · ox.ac.uk');
    });
});
