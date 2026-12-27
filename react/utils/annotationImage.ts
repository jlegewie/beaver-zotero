import type { MessageAttachment } from '@beaver/agent-core/types/attachments/apiTypes';
import { logger } from '@beaver/agent-core/platform/logger';
import { uint8ArrayToBase64 } from './fileUtils';

/** Read an image while the picked annotation still refers to this Zotero profile. */
export async function withAnnotationImage(attachment: MessageAttachment, maxBytes?: number): Promise<MessageAttachment> {
    if (attachment.type !== 'annotation' || attachment.annotation_type !== 'image' || attachment.image_base64) return attachment;
    const item = { libraryID: attachment.library_id, key: attachment.zotero_key };
    try {
        if (await Zotero.Annotations.hasCacheImage(item)) {
            const path = Zotero.Annotations.getCacheImagePath(item);
            const bytes = await IOUtils.read(path, maxBytes ? { maxBytes: maxBytes + 1 } : {});
            if (!maxBytes || bytes.length <= maxBytes) return { ...attachment, image_base64: uint8ArrayToBase64(bytes) };
        }
    } catch (error) {
        logger(`Could not load annotation image: ${error}`, 1);
    }
    return attachment;
}
