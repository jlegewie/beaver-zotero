import React from "react";
import DocsLink from "@beaver/agent-ui/primitives/DocsLink";
import { getHost } from "@beaver/agent-ui/host";

/**
 * Third-party benchmark cited as the rule of thumb for whether a custom model
 * is capable enough to drive Beaver. Referenced from more than one settings
 * surface, so it lives with the shared settings elements.
 */
export const INTELLIGENCE_INDEX_URL =
    'https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index';


export { PageHeader, SectionLabel, SectionDescription, SettingsGroup, SettingsRow } from '@beaver/agent-ui/primitives/SettingsElements';

/**
 * Link to a documentation page, given a path relative to the docs site root.
 *
 * Delegates to the shared {@link DocsLink}, which resolves the base URL and
 * opens the URL through the host registry: the preferences and every shared
 * surface that links to the docs then behave identically, and there is one
 * implementation to change when either half moves.
 */
export const DocLink: React.FC<{ path: string; children: React.ReactNode }> = ({ path, children }) => (
    <DocsLink path={path}>{children}</DocsLink>
);

/** Marks a section whose feature is still being tried out, beside its title. */
export const ExperimentalBadge: React.FC = () => (
    <span className="text-xs font-color-secondary px-15 py-05 rounded-md bg-quinary border-quinary" style={{ fontWeight: 400 }}>Experimental</span>
);

/**
 * Link to a page outside the Beaver documentation site.
 *
 * A chrome window may not navigate itself, so the click is routed through the
 * host's navigation slice exactly as {@link DocLink} does; only the href is
 * absolute here rather than resolved from a docs base URL.
 */
export const ExternalLink: React.FC<{ href: string; children: React.ReactNode; className?: string; title?: string }> = ({
    href,
    children,
    className,
    title,
}) => (
    <a
        href={href}
        title={title}
        onClick={(event) => {
            const navigation = getHost().navigation;
            if (!navigation) return;
            event.preventDefault();
            navigation.openExternalUrl(href);
        }}
        target="_blank"
        rel="noopener noreferrer"
        className={className ? `text-link ${className}` : 'text-link'}
    >
        {children}
    </a>
);
