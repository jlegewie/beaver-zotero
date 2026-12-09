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
}

/** Connect with a library link the user pastes, for an institution the lookup doesn't find. */
const ManualLinkSetup: React.FC<ManualLinkSetupProps> = ({ disabled = false, onConnect }) => {
    const [link, setLink] = useState('');
    // Null until the user names it: the library is named from its link.
    const [nameOverride, setNameOverride] = useState<string | null>(null);
    const parsed = parseLibraryLink(link);
    const problem = linkProblem(parsed);
    const name = nameOverride ?? (parsed.ok ? parsed.name : '');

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
                placeholder="Library name"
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
        </div>
    );
};

export default ManualLinkSetup;
