import { setHost } from '@beaver/agent-ui/host';
import { zoteroFigures } from './figures';
import { zoteroNavigation } from './navigation';
import { zoteroItemData } from './itemData';
import { zoteroDocumentExport } from './citationExport';
import { zoteroFileExport } from './fileExport';
import { zoteroNoteWriter } from './noteWriter';
import { zoteroConfig } from './config';
import { zoteroComponents } from './components';
import { zoteroDialogs } from './dialogs';

/**
 * Assemble and register the Zotero client host. Call once at webpack bundle
 * init (from `react/index.tsx`) so rendered chat-history components can resolve
 * host-specific navigation, data lookups, document export, display config, and
 * client-specific UI components.
 */
export function registerZoteroHost(): void {
    setHost({
        navigation: zoteroNavigation,
        figures: zoteroFigures,
        itemData: zoteroItemData,
        documentExport: { ...zoteroDocumentExport, ...zoteroFileExport },
        noteWriter: zoteroNoteWriter,
        config: zoteroConfig,
        components: zoteroComponents,
        dialogs: zoteroDialogs,
    });
}
