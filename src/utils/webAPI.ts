import { logger } from "@beaver/agent-core/platform/logger";
import { safeAttachmentFilename } from "./attachmentFiles";
import { getZoteroConfig } from "./zoteroModules";

/**
 * A download that cannot succeed by trying again: the server answered
 * definitively that the file is not there.
 *
 * The background queue treats `download_failed` as retryable by default, which
 * is right for a flaky network and wrong here: three attempts a minute apart
 * just delay the inevitable and stretch a backlog's tail.
 *
 * Deliberately narrow — **404 only**. Auth failures look permanent but are not
 * safe to treat that way: a WebDAV 401 is also what Nextcloud/ownCloud return
 * for brute-force throttling and what an expired session or a brief auth-backend
 * outage returns, so a single bad moment would retire every attachment in a
 * sweep. Credentials are also user-fixable, so misjudging auth costs far more
 * than the bounded retry it saves.
 *
 * "Permanent" here means *for this attempt*, not forever. A 404 can be a sync
 * race — item metadata reaching this client before the upload that backs it —
 * so the recovery is a slower loop rather than a faster one: `ReconcilerService`
 * re-attempts availability failures on an explicit "Process now" and on the
 * weekly safety diff. Skipping the three one-minute retries costs nothing that
 * loop does not get back.
 */
export class PermanentDownloadError extends Error {
    override readonly name = "PermanentDownloadError";
}

function redactUrlCredentials(message: string): string {
    if (!message) return message;
    // Redact user:pass@ in URLs (e.g. WebDAV URIs can embed credentials)
    return message.replace(/(https?:\/\/)([^/\s@]+)@/g, "$1***@");
}

/**
 * Storage mode for a library - either Zotero File Storage or WebDAV
 */
export type StorageMode = 'zfs' | 'webdav';

/**
 * Gets the storage mode (ZFS or WebDAV) for a library.
 * @param libraryID The library ID
 * @returns The storage mode ('zfs' or 'webdav')
 */
export function getStorageModeForLibrary(libraryID: number): StorageMode {
    const mode = Zotero.Sync.Storage.Local.getModeForLibrary(libraryID);
    return mode === 'webdav' ? 'webdav' : 'zfs';
}

/**
 * Checks if an attachment is on the server with a usable file hash.
 *
 * Strict hash-based check — sync, upload, and backend validation all rely on
 * this predicate implying "we have a hash we can sync/upload". Do NOT broaden
 * it to cover on-demand attachments whose hash hasn't been populated yet.
 * For remote-access decisions that should include pending-download items,
 * use `isAttachmentAvailableRemotely` below.
 */
export function isAttachmentOnServer(item: Zotero.Item): boolean {
	if (!item || !item.isStoredFileAttachment()) return false;
	return Boolean(item.attachmentSyncedHash);
}

/**
 * Checks whether an attachment's file is available on the server for
 * on-demand download — including "as needed" sync items whose hash isn't
 * populated until the first actual download.
 *
 * Zotero sets syncState to TO_DOWNLOAD / FORCE_DOWNLOAD when the server has
 * the file (see zotero/xpcom/sync/syncLocal.js _checkAttachmentForDownload).
 *
 * Intended only for remote-file-access flows (agent data provider). Do not
 * use in sync/upload/validation paths — those require a concrete hash and
 * should keep using `isAttachmentOnServer`.
 */
export function isAttachmentAvailableRemotely(item: Zotero.Item): boolean {
	if (!item || !item.isStoredFileAttachment()) return false;
	if (item.attachmentSyncedHash) return true;
	const L = Zotero.Sync.Storage.Local;
	const s = item.attachmentSyncState;
	return s === L.SYNC_STATE_TO_DOWNLOAD || s === L.SYNC_STATE_FORCE_DOWNLOAD;
}

/**
 * Gets the download URL for an attachment that exists on the server.
 * @param item Zotero item
 * @returns Promise resolving to the download URL or null if the file could not be downloaded.
 */
export async function getDownloadUrl(item: Zotero.Item): Promise<string | null> {
    // 1. Validate the input item
	if (!item || !item.isStoredFileAttachment()) {
		logger("getDownloadUrl: Item is not a valid stored file attachment.");
		return null;
	}

	if (!isAttachmentOnServer(item)) {
		logger("getDownloadUrl: File is not on server.");
		return null;
	}

	// 2. Get the necessary API credentials for the download
	const userID = Zotero.Users.getCurrentUserID();
	if (!userID) {
		logger("getDownloadUrl: Cannot download file: Not logged into a Zotero account.");
		return null;
	}

	const apiKey = await Zotero.Sync.Data.Local.getAPIKey();
	if (!apiKey) {
		logger("getDownloadUrl: Cannot download file: Missing Zotero API key.");
		return null;
	}

	// 3. Construct the initial API URL
	const baseApiUrl = getZoteroConfig().API_URL;
	let apiUrl;
	if (item.library.isGroup) {
		apiUrl = `${baseApiUrl}groups/${item.library.id}/items/${item.key}/file`;
	} else {
		apiUrl = `${baseApiUrl}users/${userID}/items/${item.key}/file`;
	}

	try {
		// 4. Make the first request to get the redirect URL
		logger(`getDownloadUrl: Requesting download URL from: ${apiUrl}`);
		const redirectResponse = await Zotero.HTTP.request('GET', apiUrl, {
			headers: { 'Zotero-API-Key': apiKey, 'Zotero-API-Version': String(getZoteroConfig().API_VERSION) }
		});

		const downloadUrl = redirectResponse.responseURL;
		if (!downloadUrl || (redirectResponse.status !== 302 && redirectResponse.status !== 200)) {
			throw new Error(`getDownloadUrl: Failed to get a download redirect. Server responded with status ${redirectResponse.status}`);
		}

		return downloadUrl;

	} catch (e) {
		logger(`getDownloadUrl: Error during download URL retrieval: ${e}`);
		return null;
	}
}

function md5FromBytes(uint8: Uint8Array): string {
	// @ts-ignore Components is available in Zotero
	const ch = Components.classes["@mozilla.org/security/hash;1"]
		.createInstance(Components.interfaces.nsICryptoHash);
	ch.init(ch.MD5);
	ch.update(uint8, uint8.length);
	const bin = ch.finish(false);
	let hex = "";
	for (let i = 0; i < bin.length; i++) {
		const h = bin.charCodeAt(i).toString(16);
		hex += h.length === 1 ? "0" + h : h;
	}
	return hex;
}


/** Options for controlling download retry and timeout behavior. */
export interface DownloadOptions {
    /** Retry delay intervals in ms for 5xx errors. Default: [500, 1500, 3000]. Pass [] to disable retries. */
    errorDelayIntervals?: number[];
    /** Per-request timeout in ms. Default: undefined (Zotero HTTP default ~30s). */
    timeout?: number;
}

/**
 * Downloads the file data of an attachment from the server into memory.
 * Supports both Zotero File Storage (ZFS) and WebDAV storage.
 *
 * @param {Zotero.Item} item - The attachment item to download.
 * @param {DownloadOptions} [options] - Optional retry/timeout configuration.
 * @returns {Promise<Uint8Array>} A promise that resolves with the file data
 * @throws {Error} If the file cannot be downloaded, with a descriptive error message
 */
export async function getAttachmentDataInMemory(item: Zotero.Item, options?: DownloadOptions): Promise<Uint8Array> {
    // Validate the input item
    if (!item || !item.isStoredFileAttachment()) {
        logger("getAttachmentDataInMemory: Item is not a valid stored file attachment.");
        throw new Error("Item is not a valid stored file attachment");
    }

    if (!isAttachmentAvailableRemotely(item)) {
        logger(`getAttachmentDataInMemory: File not on server (sync state: ${item.attachmentSyncState})`);
        throw new Error(`File not on server (sync state: ${item.attachmentSyncState})`);
    }

    // Detect storage mode and route to appropriate download method
    const storageMode = getStorageModeForLibrary(item.libraryID);
    logger(`getAttachmentDataInMemory: Using storage mode '${storageMode}' for library ${item.libraryID}`, 4);

    if (storageMode === 'webdav') {
        return await downloadFromWebDAV(item, options);
    } else {
        return await downloadFromZFS(item, options);
    }
}

/**
 * Downloads file data from Zotero File Storage (ZFS)
 */
async function downloadFromZFS(item: Zotero.Item, options?: DownloadOptions): Promise<Uint8Array> {
    // Get the necessary API credentials for the download
    const userID = Zotero.Users.getCurrentUserID();
    if (!userID) {
        logger("downloadFromZFS: Not logged into a Zotero account");
        throw new Error("Not logged into a Zotero account");
    }

    const apiKey = await Zotero.Sync.Data.Local.getAPIKey();
    if (!apiKey) {
        logger("downloadFromZFS: Missing Zotero API key");
        throw new Error("Missing Zotero API key");
    }

    // Construct the API URL (this endpoint will 302 to a signed URL)
    const baseApiUrl = getZoteroConfig().API_URL;
    const apiUrl = item.library.isGroup
        ? `${baseApiUrl}groups/${item.library.id}/items/${item.key}/file`
        : `${baseApiUrl}users/${userID}/items/${item.key}/file`;
    
    // ZFS stores some files as a ZIP of the attachment directory (every
    // imported `text/*` attachment, i.e. all snapshots, single-file or not).
    // The API says so in `Zotero-File-Compressed` on its redirect to storage;
    // the storage response itself does not carry it. Magic bytes cannot tell
    // either, since an EPUB is a ZIP stored as is.
    let compressed = false;
    const notificationCallbacks = {
        asyncOnChannelRedirect(oldChannel: any, _newChannel: any, _flags: number, callback: any) {
            try {
                oldChannel.QueryInterface(Ci.nsIHttpChannel);
                // Throws when the header is absent, as on a redirect within storage
                compressed = oldChannel.getResponseHeader('Zotero-File-Compressed') === 'Yes';
            } catch {
                // Not the API's redirect: keep what it said.
            }
            callback.onRedirectVerifyCallback(Cr.NS_OK);
        },
    };

    const httpOptions: Record<string, any> = {
        errorDelayIntervals: options?.errorDelayIntervals ?? [500, 1500, 3000],
        notificationCallbacks,
    };
    if (options?.timeout != null) httpOptions.timeout = options.timeout;

    try {
        logger(`downloadFromZFS: Requesting download URL from: ${apiUrl}`);
        const resp = await Zotero.HTTP.request('GET', apiUrl, {
            headers: { 'Zotero-API-Key': apiKey, 'Zotero-API-Version': String(getZoteroConfig().API_VERSION) },
            responseType: 'arraybuffer',
            ...httpOptions
        });
        
        if (resp.status !== 200) {
            logger(`downloadFromZFS: Zotero API returned status ${resp.status}: ${resp.statusText || 'Unknown error'}`);
            throw new Error(`Zotero API returned status ${resp.status}: ${resp.statusText || 'Unknown error'}`);
        }

        const data = new Uint8Array(resp.response);
        
        if (!data || data.length === 0) {
            logger("downloadFromZFS: Downloaded file is empty");
            throw new Error("Downloaded file is empty");
        }

        return compressed ? await extractFileFromZip(data, item) : data;
    } catch (e: any) {
        handleDownloadError(e, 'ZFS');
    }
}

/**
 * Downloads file data from WebDAV storage
 * WebDAV files are always stored as ZIP archives, so we need to extract the file
 */
async function downloadFromWebDAV(item: Zotero.Item, options?: DownloadOptions): Promise<Uint8Array> {
    // WebDAV is only available for personal libraries, not group libraries
    if (item.library.isGroup) {
        throw new Error("WebDAV storage is not available for group libraries");
    }

    try {
        // Get WebDAV controller and initialize it (loads credentials and builds URI)
        const controller = Zotero.Sync.Runner.getStorageController('webdav');
        await controller._init();

        // Build the file URI (credentials are embedded by the controller)
        // Returns URI for {item.key}.zip
        const uri = controller._getItemURI(item);
        
        const httpOptions: Record<string, any> = {
            errorDelayIntervals: options?.errorDelayIntervals ?? [500, 1500, 3000],
        };
        if (options?.timeout != null) httpOptions.timeout = options.timeout;

        logger(`downloadFromWebDAV: Downloading from WebDAV: ${item.key}`);

        const resp = await Zotero.HTTP.request('GET', uri.spec, {
            responseType: 'arraybuffer',
            ...httpOptions
        });

        if (resp.status !== 200) {
            logger(`downloadFromWebDAV: WebDAV returned status ${resp.status}: ${resp.statusText || 'Unknown error'}`);
            throw new Error(`WebDAV returned status ${resp.status}: ${resp.statusText || 'Unknown error'}`);
        }

        const zipData = new Uint8Array(resp.response);

        if (!zipData || zipData.length === 0) {
            logger("downloadFromWebDAV: Downloaded file is empty");
            throw new Error("Downloaded file is empty");
        }

        // WebDAV files are always zipped - extract the file
        return await extractFileFromZip(zipData, item);

    } catch (e: any) {
        handleDownloadError(e, 'WebDAV');
    }
}

/** A file entry of a synced attachment ZIP, with its path as Zotero would extract it. */
interface AttachmentZipEntry {
    /** Entry name inside the ZIP. */
    name: string;
    /** Path relative to the attachment directory. */
    path: string;
}

/**
 * Picks the attachment's own file from a synced attachment ZIP, by the rules
 * Zotero applies when it unpacks one into storage: `.zotero*` entries are
 * skipped, the entry whose path equals the attachment filename is the file,
 * and a ZIP with a single remaining file holds the attachment whatever its
 * name. Returns null when none of these identifies the file.
 */
function selectAttachmentZipEntry(
    entries: AttachmentZipEntry[],
    attachmentFilename: string | null,
): string | null {
    const files = entries.filter(entry => !entry.path.startsWith('.zotero'));
    const match = attachmentFilename
        ? files.find(entry => entry.path === attachmentFilename)
        : undefined;
    if (match) return match.name;
    return files.length === 1 ? files[0].name : null;
}

/**
 * Extracts the attachment's file from a synced attachment ZIP (WebDAV, or a
 * compressed ZFS file) into memory. Other entries, such as the resource files
 * of a multi-file snapshot, are not read.
 * @param zipData The ZIP file data
 * @param item The Zotero item (used to get the expected filename)
 * @returns The extracted file data
 */
async function extractFileFromZip(zipData: Uint8Array, item: Zotero.Item): Promise<Uint8Array> {
    // nsIZipReader reads from a file. The name is unique so that concurrent
    // reads of the same attachment do not share a temp file.
    const tempBase = PathUtils.join(
        Zotero.getTempDirectory().path,
        `beaver-zip-${item.key}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const tempZipPath = `${tempBase}.zip`;
    const tempEntryPath = `${tempBase}.entry`;

    try {
        await IOUtils.write(tempZipPath, zipData);

        // @ts-ignore - nsIZipReader is available in Zotero/Firefox
        const zipReader = Components.classes["@mozilla.org/libjar/zip-reader;1"]
            .createInstance(Components.interfaces.nsIZipReader);
        zipReader.open(Zotero.File.pathToFile(tempZipPath));

        try {
            const entries: AttachmentZipEntry[] = [];
            const names = zipReader.findEntries(null);
            while (names.hasMore()) {
                const name: string = names.getNext();
                if (zipReader.getEntry(name).isDirectory) continue;
                // Zotero reads a name ending in `%ZB64` as a base64-encoded path
                const path = name.endsWith('%ZB64')
                    ? Zotero.Utilities.Internal.Base64.decode(name.slice(0, -'%ZB64'.length))
                    : name;
                entries.push({ name, path });
            }

            const expectedFilename = safeAttachmentFilename(item);
            const entryName = selectAttachmentZipEntry(entries, expectedFilename);
            if (!entryName) {
                throw new Error(
                    `ZIP archive has no entry for the attachment file (${entries.length} files)`,
                );
            }
            zipReader.extract(entryName, Zotero.File.pathToFile(tempEntryPath));
        } finally {
            zipReader.close();
        }

        const data = await IOUtils.read(tempEntryPath);
        if (data.length === 0) {
            throw new Error("Extracted file is empty");
        }
        return data;

    } finally {
        for (const path of [tempZipPath, tempEntryPath]) {
            try {
                await IOUtils.remove(path, { ignoreAbsent: true });
            } catch (cleanupError) {
                logger(`extractFileFromZip: Failed to clean up temp file: ${cleanupError}`, 3);
            }
        }
    }
}

/**
 * Handles download errors with consistent error messages
 */
function handleDownloadError(e: any, source: 'ZFS' | 'WebDAV'): never {
    const safeMessage = redactUrlCredentials(String(e?.message || ''));

    // Handle specific Zotero exception types
    if (e instanceof Zotero.HTTP.BrowserOfflineException) {
        logger(`download: ${Zotero.appName} is offline`);
        throw new Error(`Cannot download: ${Zotero.appName} is offline`);
    }
    
    if (e instanceof Zotero.HTTP.TimeoutException) {
        logger(`download: Download timeout: ${safeMessage}`);
        throw new Error(`Download timeout: ${safeMessage}`);
    }
    
    if (e instanceof Zotero.HTTP.SecurityException) {
        logger(`download: Security error downloading from ${source}: ${safeMessage}`);
        throw new Error(`Security error downloading from ${source}: ${safeMessage}`);
    }

    // Check if it's a Zotero HTTP exception with status info
    if (e.xmlhttp) {
        const status = e.xmlhttp.status;
        const statusText = redactUrlCredentials(String(e.xmlhttp.statusText || ''));
        
        if (status === 401 || status === 403) {
            const message = source === 'WebDAV' 
                ? `Authentication failed for WebDAV (${status})`
                : `Access forbidden (${status}): Check Zotero API key permissions`;
            // Deliberately retryable — see PermanentDownloadError.
            throw new Error(message);
        } else if (status === 404) {
            const message = source === 'WebDAV'
                ? `File not found on WebDAV server (404)`
                : `File not found on server (404): File may not have been synced to Zotero cloud`;
            throw new PermanentDownloadError(message);
        } else if (status === 429) {
            throw new Error(`Rate limited by ${source} (429): Too many requests`);
        } else if (status >= 500) {
            throw new Error(`${source} server error (${status}): ${statusText || 'Server error after retries'}`);
        } else {
            throw new Error(`${source} error (${status}): ${statusText || safeMessage || 'Unknown error'}`);
        }
    }
    
    // Check for network/connection errors
    if (safeMessage.includes('NS_ERROR') || safeMessage.includes('network')) {
        throw new Error(`Network error downloading from ${source}: ${safeMessage}`);
    }
    
    // Re-throw with original message if it's already descriptive
    if (safeMessage) {
        throw new Error(`Failed to download from ${source}: ${safeMessage}`);
    }
    
    // Fallback
    throw new Error(`Failed to download from ${source}: ${redactUrlCredentials(String(e))}`);
}

interface SignedDownloadInfo {
	downloadUrl: string;
	md5: string | null;
	mtime: number | null;
	compressed: boolean;
}

/**
 * Gets the signed download info for an attachment that exists on the server.
 * @param item Zotero item
 * @returns Promise resolving to the signed download info or null if the info could not be retrieved.
 */
export async function getSignedDownloadInfo(item: Zotero.Item): Promise<SignedDownloadInfo | null> {
	if (!item?.isStoredFileAttachment()) return null;

	const userID = Zotero.Users.getCurrentUserID();
	const apiKey = await Zotero.Sync.Data.Local.getAPIKey();
	if (!userID || !apiKey) return null;

	const base = getZoteroConfig().API_URL;
	const apiUrl = item.library.isGroup
		? `${base}groups/${item.library.id}/items/${item.key}/file`
		: `${base}users/${userID}/items/${item.key}/file`;

	return await new Promise((resolve) => {
		const xhr = new XMLHttpRequest();
		xhr.mozBackgroundRequest = true;
		xhr.open('GET', apiUrl, true);
		xhr.setRequestHeader('Zotero-API-Key', apiKey);

		let info: SignedDownloadInfo | null = null;

		// Capture redirect headers and cancel redirect
		// @ts-ignore notificationCallbacks is available in XMLHttpRequest
		xhr.channel.notificationCallbacks = {
			QueryInterface: ChromeUtils.generateQI([Ci.nsIInterfaceRequestor, Ci.nsIChannelEventSink]),
			getInterface: ChromeUtils.generateQI([Ci.nsIChannelEventSink]),
			asyncOnChannelRedirect(oldChannel: any, newChannel: any, flags: any, callback: any) {
				try {
					oldChannel.QueryInterface(Ci.nsIHttpChannel);
					info = {
						downloadUrl: newChannel.URI.spec,
						md5: oldChannel.getResponseHeader('Zotero-File-MD5') || null,
						mtime: parseInt(oldChannel.getResponseHeader('Zotero-File-Modification-Time')) || null,
						compressed: (oldChannel.getResponseHeader('Zotero-File-Compressed') == 'Yes') || false
					};
				} catch (e) {
					info = { downloadUrl: newChannel.URI.spec, md5: null, mtime: null, compressed: false };
				}
				// Cancel the redirect
				oldChannel.cancel(Cr.NS_BINDING_ABORTED);
				callback.onRedirectVerifyCallback(Cr.NS_BINDING_ABORTED);
			}
		} as nsIInterfaceRequestor & nsIChannelEventSink;

		xhr.onloadend = () => resolve(info);
		xhr.onerror = () => resolve(null);
		xhr.send(null);
	});
}
