import React, { useMemo } from 'react';
import { atom, useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { resolveObjectIdReference } from '@beaver/agent-core/identity/libraryRef';
import { parseItemLinkHref } from '@beaver/agent-core/identity/itemLinks';
import { isHttpUrl, parseWebLinkHref } from '@beaver/agent-core/identity/webPages';
import { externalReferenceMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import { parseFigureHref } from '@beaver/agent-core/run-state/figures';
import { getHost } from '../host';
import type { LinkedObject } from '../host/types';
import { useLinkedObject } from './useLinkedObject';
import { AttachmentIcon, FileIcon, FolderIcon, GlobeIcon, HighlighterIcon, NoteIcon, PdfIcon, TableIcon } from '../icons';
import FigureLink from './FigureLink';
import { LinkIcon } from './LinkIcon';

type IconComponent = React.ComponentType<React.SVGProps<SVGSVGElement>>;

/** The type icon of a library object. No icon for a kind it cannot name. */
function objectIcon(object: LinkedObject | null | undefined): IconComponent | null {
    switch (object?.kind) {
        case 'item':
            return FileIcon;
        case 'attachment':
            return object.contentKind === 'pdf' ? PdfIcon : AttachmentIcon;
        case 'note':
            return NoteIcon;
        case 'annotation':
            return HighlighterIcon;
        case 'collection':
            return FolderIcon;
        case 'table':
            return TableIcon;
        default:
            return null;
    }
}

// =============================================================================
// The link
// =============================================================================

/** Links that are not web page ids share this atom instead of a selector each. */
const NO_WEB_URL = atom<string | undefined>(undefined);

export interface MarkdownLinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
    /** The source syntax-tree node the Markdown renderer hands its components; never a DOM attribute. */
    node?: unknown;
}

/**
 * Anchor rendered in chat Markdown, led by a small icon for what it opens.
 *
 * The default click is always suppressed: clients render the chat where a bare
 * `<a href>` either does nothing (a chrome document) or would navigate the UI
 * away (a task pane). Every link opens through the host instead.
 *
 * - An object id (`[Smith 2004](u-KEY)`, see `itemLinks.ts`) reveals the item,
 *   attachment, note, annotation, research table or collection in the host. Its icon says
 *   which, as the host resolves the key (`itemData.resolveLinkedObject`).
 * - A web page id (`[WHO fact sheet](web-KEY)`) opens the page's URL, from the
 *   conversation's record of the page.
 * - A figure id (`[the peak](fig-ID#1)`) shows the figure or a mark on it
 *   (see `FigureLink`).
 * - An http(s) URL opens in the browser. Other links (`zotero://` URIs,
 *   `mailto:`) open through the host with no icon.
 *
 * A link the host cannot follow (an object link without `revealObject`, a web
 * page id the conversation has no record of, any link on a host without
 * navigation) renders as its text alone: a control that does nothing when
 * clicked is worse than none. Fragment links (footnote references) have no
 * target and stay inert anchors.
 */
export function MarkdownLink({ node: _node, ...props }: MarkdownLinkProps) {
    const target = parseFigureHref(props.href);
    if (target) return <FigureLink figureId={target.figureId} mark={target.mark} title={props.title}>{props.children}</FigureLink>;
    return <HostLink {...props} />;
}

/** A link that the host's navigation opens. */
function HostLink({ href, children, title, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
    const navigation = getHost().navigation;
    const itemLink = parseItemLinkHref(href);
    const webId = itemLink ? null : parseWebLinkHref(href);
    const webUrlAtom = useMemo(
        () => (webId ? selectAtom(externalReferenceMappingAtom, (pages) => pages[webId]?.url) : NO_WEB_URL),
        [webId],
    );
    const webUrl = useAtomValue(webUrlAtom);
    const reveal = itemLink?.kind === 'collection' ? navigation?.revealCollection : navigation?.revealObject;
    // Only a link the host can follow asks what its object is; a collection URI
    // already says.
    const resolved = useLinkedObject(reveal && itemLink?.kind === 'object' ? itemLink.objectId : null);
    const object: LinkedObject | null | undefined = itemLink?.kind === 'collection' ? { kind: 'collection' } : resolved;

    // What the link opens, and what its hover and icon say about it.
    let open: (() => void) | null = null;
    let linkTitle: string | undefined;
    let icon: IconComponent | null = null;
    if (itemLink) {
        if (reveal) {
            icon = objectIcon(object);
            linkTitle = 'Show in Zotero';
            // Resolved at click time, so rendering never touches the host's libraries.
            open = () => {
                const ref = resolveObjectIdReference(itemLink.objectId);
                if (ref) void reveal.call(navigation, ref);
            };
        }
    } else {
        const url = webId ? webUrl : href;
        const isHttp = !!url && isHttpUrl(url);
        if (navigation && url && !url.startsWith('#') && (isHttp || !webId)) {
            if (isHttp) icon = GlobeIcon;
            const target = url;
            linkTitle = target;
            open = () => navigation.openExternalUrl(target);
        }
    }

    const isFragment = !itemLink && !webId && !!href?.startsWith('#');
    if (!open && !isFragment) return <span className="markdown-link-text">{children}</span>;
    return (
        <a
            {...props}
            href={href}
            title={title ?? linkTitle}
            onClick={(event) => {
                event.preventDefault();
                open?.();
            }}
        >
            {icon && <LinkIcon icon={icon} />}
            {children}
        </a>
    );
}

export default MarkdownLink;
