import React, { useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import {
    LIBRARY_SERVICE_NAMES,
    libraryLinkPlace,
    parseLibraryLink,
    type ParsedLibraryLink,
} from '../../../../src/services/pdfRecovery/library/link';

/** What a link that can't be used is missing. */
function linkProblem(parsed: ParsedLibraryLink): string | null {
    if (parsed.ok || parsed.reason === 'empty') return null;
    return 'Paste an OpenAthens link (https://go.openathens.net/redirector/…) or an EZproxy link (…/login?url=…).';
}

interface ManualLinkSetupProps {
    disabled?: boolean;
    onConnect(prefix: string, name: string): void;
    /** Offer the VPN: false while a lookup runs or once it found a library link, which is the better way. */
    offerVpn: boolean;
    /** The user reaches their library through their university's VPN: save it under `name`. */
    onUseVpn(name: string): void;
}

/**
 * Connect with a library link the user pastes, for an institution the lookup
 * doesn't find; or, without a link, save that the user reaches their library
 * through their university's VPN.
 */
const ManualLinkSetup: React.FC<ManualLinkSetupProps> = ({ disabled = false, onConnect, offerVpn, onUseVpn }) => {
    const [link, setLink] = useState('');
    // Null until the user names it: the library is named from its link.
    const [nameOverride, setNameOverride] = useState<string | null>(null);
    const parsed = parseLibraryLink(link);
    const problem = linkProblem(parsed);
    const name = nameOverride ?? (parsed.ok ? parsed.name : '');
    // Only without a link (none found, none pasted), under a name the user typed.
    const vpnName = (nameOverride ?? '').trim();

    return (
        <div className="display-flex flex-col gap-2">
            <div className="font-color-secondary text-sm">
                Paste your library's OpenAthens or EZproxy link. Your library's website lists it under off-campus
                access, or as a link generator or bookmarklet.
            </div>
            <input
                type="text"
                value={link}
                onChange={(event) => setLink(event.target.value)}
                placeholder="https://go.openathens.net/redirector/… or https://ezproxy…/login?url="
                disabled={disabled}
                aria-label="Library link"
                aria-invalid={!!problem}
                spellCheck={false}
                className="library-access-input preference-input text-base"
            />
            {problem && <div className="font-color-red text-sm" role="alert">{problem}</div>}
            {parsed.ok && (
                <div className="font-color-secondary text-sm" role="status">
                    {LIBRARY_SERVICE_NAMES[parsed.kind]} · signs in at {libraryLinkPlace(parsed.prefix)}
                </div>
            )}
            <input
                type="text"
                value={name}
                onChange={(event) => setNameOverride(event.target.value)}
                placeholder="Library or university name"
                aria-label="Library name"
                disabled={disabled}
                className="library-access-input preference-input text-base"
            />
            <div>
                <Button
                    variant="outline"
                    disabled={disabled || !parsed.ok}
                    onClick={() => { if (parsed.ok) onConnect(parsed.prefix, name.trim() || parsed.name); }}
                >
                    Connect
                </Button>
            </div>
            {offerVpn && !parsed.ok && (
                <>
                    <div className="font-color-secondary text-sm">
                        No library link? If you reach journals off campus through your university's VPN, enter its
                        name above and Beaver will remind you to connect the VPN when a PDF is missing.
                    </div>
                    <div>
                        <Button
                            variant="outline"
                            disabled={disabled || !vpnName}
                            title={vpnName ? undefined : 'Enter your library or university name first'}
                            onClick={() => { if (vpnName) onUseVpn(vpnName); }}
                        >
                            My university uses a VPN
                        </Button>
                    </div>
                </>
            )}
        </div>
    );
};

export default ManualLinkSetup;
