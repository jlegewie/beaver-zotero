// @vitest-environment jsdom

/**
 * What the sidebar shows while a signed-in user's profile cannot be loaded.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../react/hooks/useProfileSync', () => ({ triggerProfileRefresh: vi.fn() }));

import ProfileLoadingPage from '../../../../react/components/pages/ProfileLoadingPage';
import { profileSyncStatusAtom, type ProfileSyncStatus } from '../../../../react/atoms/profile';
import { triggerProfileRefresh } from '../../../../react/hooks/useProfileSync';
import { CONNECTION_TROUBLESHOOTING_URL } from '@beaver/agent-core/transport/connectionFailure';
import { setHost } from '@beaver/agent-ui/host';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const NETWORK_ERROR = 'NetworkError when attempting to fetch resource.';

describe('ProfileLoadingPage', () => {
    let container: HTMLDivElement;
    let root: Root;
    let openExternalUrl: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.clearAllMocks();
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        openExternalUrl = vi.fn();
        setHost({ navigation: { openExternalUrl } as any });
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        setHost({});
    });

    const render = (status: ProfileSyncStatus) => {
        const store = createStore();
        store.set(profileSyncStatusAtom, status);
        act(() => {
            root.render(React.createElement(Provider, { store }, React.createElement(ProfileLoadingPage)));
        });
    };
    const text = () => container.textContent ?? '';
    const notice = () => container.querySelector('[role="alert"]');
    const control = (label: string) =>
        Array.from(container.querySelectorAll('button, a')).find((el) => el.textContent?.includes(label)) as HTMLElement | undefined;

    it('retries behind a spinner through the first failed attempts', () => {
        render({ kind: 'transient', message: NETWORK_ERROR, attempt: 3, offline: false });
        expect(text()).toContain('Reconnecting…');
        expect(text()).toContain('attempt 3');
        expect(notice()).toBeNull();
        act(() => control('Try again')!.click());
        expect(triggerProfileRefresh).toHaveBeenCalledOnce();
    });

    it('replaces the spinner with a connection notice once retries keep failing online', () => {
        render({ kind: 'transient', message: NETWORK_ERROR, attempt: 4, offline: false });
        expect(notice()).not.toBeNull();
        expect(text()).toContain("Beaver can't reach its server.");
        expect(text()).toContain('may be blocking the connection');
        expect(text()).not.toContain(NETWORK_ERROR);

        act(() => control('Details')!.click());
        expect(text()).toContain(NETWORK_ERROR);

        act(() => control('Help')!.click());
        expect(openExternalUrl).toHaveBeenCalledWith(CONNECTION_TROUBLESHOOTING_URL);

        act(() => control('Try again')!.click());
        expect(triggerProfileRefresh).toHaveBeenCalledOnce();
    });

    it('keeps waiting quietly while offline, however many attempts failed', () => {
        render({ kind: 'transient', message: 'Offline', attempt: 6, offline: true });
        expect(text()).toContain("You're offline");
        expect(notice()).toBeNull();
    });

    it('shows a fatal error on its own page, without the connection notice', () => {
        render({ kind: 'fatal', message: 'Profile identity mismatch' });
        expect(text()).toContain('Profile identity mismatch');
        expect(notice()).toBeNull();
        expect(control('Troubleshooting guide')).toBeUndefined();
    });
});
