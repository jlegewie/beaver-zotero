/** Development fixtures can narrow library access without changing the profile. */
export async function handleTestExcludedLibrariesHttpRequest(request: any) {
    const action = request?.action ?? 'get';
    const account = Zotero.Beaver.account;
    const snapshot = account?.getSnapshot();
    const localIds = snapshot?.libraries.map(lib => lib.library_id) ?? [];
    if (action !== 'get') {
        if (!account || !snapshot?.data) return { ok: false, has_profile: false, error: 'No profile loaded' };
        if (action === 'reset') {
            account.setExcludedLibrariesForTesting([]);
        } else if (action === 'set') {
            const ids = request.exclude_library_ids;
            if (!Array.isArray(ids) || !ids.length || !ids.every(id => localIds.includes(id))) {
                return { ok: false, error: 'Provide one or more local fixture library IDs' };
            }
            account.setExcludedLibrariesForTesting(ids);
        } else {
            return { ok: false, error: 'Unknown action' };
        }
    }
    return {
        ok: true,
        has_profile: !!snapshot?.data,
        excluded_libraries: snapshot?.data?.profile.excluded_libraries ?? [],
        test_excluded_library_ids: account?.getSnapshot().testExcludedLibraryIds ?? [],
        searchable_library_ids: Zotero.Beaver.searchableLibraryIds ?? [],
        local_library_ids: localIds,
    };
}

/**
 * Dev-only: invoke `handleGetAnnotationsRequest` (no production HTTP route) so
 * the exclusion gate on annotation listing is live-testable.
 */
export async function handleTestGetAnnotationsHttpRequest(request: any) {
    const { attachment_id, limit, offset } = request || {};
    if (!attachment_id) return { error: 'Provide attachment_id' };

    const { handleGetAnnotationsRequest } = await import(
        '../../agentDataProvider/handleGetAnnotationsRequest'
    );
    return handleGetAnnotationsRequest({
        event: 'get_annotations_request',
        request_id: `test-annos-${attachment_id}`,
        attachment_id,
        limit: limit ?? 50,
        offset: offset ?? 0,
    });
}

/**
 * Dev-only: invoke `handleZoteroViewImagesRequest` for a Zotero attachment
 * reference so the unified view-images exclusion gate is live-testable.
 */
export async function handleTestViewImagesHttpRequest(request: any) {
    const {
        attachment,
        start_page,
        end_page,
        dpi,
        max_width,
        max_height,
        format,
        jpeg_quality,
        timeout_seconds,
    } = request || {};
    if (!attachment) return { error: 'Provide attachment' };

    const { handleZoteroViewImagesRequest } = await import(
        '../../agentDataProvider/handleZoteroViewImagesRequest'
    );
    return handleZoteroViewImagesRequest({
        event: 'zotero_view_images_request',
        request_id: `test-view-${attachment.library_id}-${attachment.zotero_key}`,
        attachment,
        start_page: start_page ?? undefined,
        end_page: end_page ?? undefined,
        dpi: dpi ?? undefined,
        max_width: max_width ?? undefined,
        max_height: max_height ?? undefined,
        format: format ?? undefined,
        jpeg_quality: jpeg_quality ?? undefined,
        timeout_seconds: timeout_seconds ?? undefined,
    });
}

/**
 * Dev-only: invoke `handleZoteroAttachmentImageRequest` for a Zotero attachment
 * reference so its own exclusion gate (defense-in-depth behind view-images) is
 * independently live-testable.
 */
export async function handleTestAttachmentImageHttpRequest(request: any) {
    const { attachment, max_width, max_height, format, jpeg_quality, timeout_seconds } = request || {};
    if (!attachment) return { error: 'Provide attachment' };

    const { handleZoteroAttachmentImageRequest } = await import(
        '../../agentDataProvider/handleZoteroAttachmentImageRequest'
    );
    return handleZoteroAttachmentImageRequest({
        event: 'zotero_attachment_image_request',
        request_id: `test-img-${attachment.library_id}-${attachment.zotero_key}`,
        attachment,
        max_width: max_width ?? undefined,
        max_height: max_height ?? undefined,
        format: format ?? undefined,
        jpeg_quality: jpeg_quality ?? undefined,
        timeout_seconds: timeout_seconds ?? undefined,
    });
}
