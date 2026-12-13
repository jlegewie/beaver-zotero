import { loadFullItemDataWithAllTypes } from "../../src/utils/zoteroUtils";
import { resolveItemReference } from "../../src/utils/libraryIdentity";
import { ToolReturnPart, isUnsuccessfulToolReturn } from "@beaver/agent-core/agents/types";
import { extractZoteroReferences } from "@beaver/agent-core/run-state/toolResultTypes";
import { logger } from "@beaver/agent-core/platform/logger";

/** Preload the Zotero items a tool result displays. */
export async function processToolReturnResults(part: ToolReturnPart): Promise<void> {
    if (part.part_kind !== "tool-return") return;
    // A non-success return carries an explanatory message where the result
    // payload would be, so there are no references to cache or items to preload.
    if (isUnsuccessfulToolReturn(part)) return;

    const itemReferences = extractZoteroReferences(part);
    if (itemReferences) {
        logger(`processToolReturnResults: Loading ${itemReferences.length} item data`, 1);
        // Resolve through the tri-state helper: refs whose library isn't
        // available on this device (or whose key is gone) are skipped
        // instead of hitting Zotero with an unresolvable library id.
        const resolutions = await Promise.all(itemReferences.map(ref => resolveItemReference(ref)));
        const items = resolutions
            .filter((res): res is Extract<typeof res, { status: 'found' }> => res.status === 'found')
            .map(res => res.item);
        await loadFullItemDataWithAllTypes(items);
    }
}
