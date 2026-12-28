import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/zoteroModules', () => ({
    getZoteroConfig: () => ({ API_URL: 'https://api.example.test/', API_VERSION: 3 }),
}));

import { getAttachmentDataInMemory, getDownloadUrl } from '../../../src/utils/webAPI';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HTML = '<html><body><p>Snapshot text</p></body></html>';

/** In-memory files behind the IOUtils stubs. */
let files: Map<string, Uint8Array>;
/** ZIPs parsed when written, read back by the fake nsIZipReader. */
let parsedZips: Map<string, JSZip>;
/** Entry contents loaded alongside each parsed ZIP, since nsIZipReader is synchronous. */
let entryBytes: Map<string, Map<string, Uint8Array>>;

let compressedHeader: string | null;
let responseBody: Uint8Array;
const originalGlobals: Record<string, unknown> = {};

class FakeZipReader {
    private zip: JSZip | null = null;
    private path = '';

    open(file: { path: string }) {
        const zip = parsedZips.get(file.path);
        if (!zip) throw new Error('not a ZIP');
        this.zip = zip;
        this.path = file.path;
    }

    findEntries(_pattern: null) {
        const names = Object.keys(this.zip!.files);
        let index = 0;
        return { hasMore: () => index < names.length, getNext: () => names[index++] };
    }

    getEntry(name: string) {
        return { isDirectory: this.zip!.files[name].dir };
    }

    extract(name: string, file: { path: string }) {
        files.set(file.path, entryBytes.get(this.path)!.get(name)!);
    }

    close() {
        this.zip = null;
    }
}

async function buildZip(entries: Record<string, string | null>): Promise<Uint8Array> {
    const zip = new JSZip();
    for (const [name, content] of Object.entries(entries)) {
        if (content === null) zip.folder(name);
        else zip.file(name, content);
    }
    return zip.generateAsync({ type: 'uint8array' });
}

function makeItem(attachmentFilename: string) {
    return {
        key: 'ABCD1234',
        libraryID: 1,
        library: { id: 1, isGroup: false },
        attachmentFilename,
        attachmentSyncedHash: 'abc',
        isStoredFileAttachment: () => true,
    } as unknown as Zotero.Item;
}

beforeEach(() => {
    files = new Map();
    parsedZips = new Map();
    entryBytes = new Map();
    compressedHeader = 'Yes';

    const io = (globalThis as any).IOUtils;
    vi.mocked(io.write).mockImplementation(async (path: string, data: Uint8Array) => {
        files.set(path, data);
        try {
            const zip = await JSZip.loadAsync(data);
            const contents = new Map<string, Uint8Array>();
            for (const [name, entry] of Object.entries(zip.files)) {
                if (!entry.dir) contents.set(name, await entry.async('uint8array'));
            }
            parsedZips.set(path, zip);
            entryBytes.set(path, contents);
        } catch {
            // Not a ZIP
        }
    });
    vi.mocked(io.read).mockImplementation(async (path: string) => {
        const data = files.get(path);
        if (!data) throw new Error(`missing ${path}`);
        return data;
    });
    vi.mocked(io.remove).mockImplementation(async (path: string) => {
        files.delete(path);
    });

    for (const name of ['Zotero', 'Components', 'Cr']) {
        originalGlobals[name] = (globalThis as any)[name];
    }
    originalGlobals.nsIHttpChannel = (globalThis as any).Ci.nsIHttpChannel;
    (globalThis as any).Ci.nsIHttpChannel = {};
    (globalThis as any).Cr = { NS_OK: 0 };
    (globalThis as any).Components = {
        classes: {
            '@mozilla.org/libjar/zip-reader;1': { createInstance: () => new FakeZipReader() },
        },
        interfaces: { nsIZipReader: {} },
    };
    (globalThis as any).Zotero = {
        ...(originalGlobals.Zotero as object),
        Users: { getCurrentUserID: () => 42 },
        Sync: {
            Data: { Local: { getAPIKey: async () => 'key' } },
            Storage: { Local: { getModeForLibrary: () => 'zfs' } },
        },
        getTempDirectory: () => ({ path: '/tmp' }),
        File: { pathToFile: (path: string) => ({ path }) },
        Utilities: {
            Internal: {
                Base64: { decode: (text: string) => Buffer.from(text, 'base64').toString('utf8') },
            },
        },
        HTTP: {
            BrowserOfflineException: class extends Error {},
            TimeoutException: class extends Error {},
            SecurityException: class extends Error {},
            request: vi.fn(async (_method: string, _url: string, options: any) => {
                // The API answers with a redirect to storage; only that hop
                // carries the compression header.
                const oldChannel = {
                    QueryInterface: () => oldChannel,
                    getResponseHeader: (name: string) => {
                        if (name === 'Zotero-File-Compressed' && compressedHeader !== null) {
                            return compressedHeader;
                        }
                        throw new Error('NS_ERROR_NOT_AVAILABLE');
                    },
                };
                const callback = { onRedirectVerifyCallback: vi.fn() };
                options.notificationCallbacks.asyncOnChannelRedirect(oldChannel, {}, 0, callback);
                expect(callback.onRedirectVerifyCallback).toHaveBeenCalledWith(0);
                return { status: 200, response: responseBody.slice().buffer };
            }),
        },
    };
});

afterEach(() => {
    (globalThis as any).Zotero = originalGlobals.Zotero;
    (globalThis as any).Components = originalGlobals.Components;
    (globalThis as any).Cr = originalGlobals.Cr;
    (globalThis as any).Ci.nsIHttpChannel = originalGlobals.nsIHttpChannel;
});

describe('getAttachmentDataInMemory from Zotero File Storage', () => {
    it('returns the snapshot HTML from a compressed multi-file snapshot, not its first entry', async () => {
        responseBody = await buildZip({
            'image.jpg': 'JPEG',
            'page.css': 'p {}',
            'page.html': HTML,
            '.zotero-ft-cache': 'cache',
        });

        const data = await getAttachmentDataInMemory(makeItem('page.html'));

        expect(decoder.decode(data)).toBe(HTML);
    });

    it('returns an uncompressed file as downloaded, even when it is itself a ZIP', async () => {
        compressedHeader = 'No';
        responseBody = await buildZip({ mimetype: 'application/epub+zip', 'OEBPS/content.opf': '<package/>' });

        const data = await getAttachmentDataInMemory(makeItem('book.epub'));

        expect(data).toEqual(responseBody);
    });

    it('treats a response without the compression header as uncompressed', async () => {
        compressedHeader = null;
        responseBody = encoder.encode(HTML);

        const data = await getAttachmentDataInMemory(makeItem('page.html'));

        expect(decoder.decode(data)).toBe(HTML);
    });

    it('returns the only file of a compressed ZIP whatever its name, ignoring Zotero metadata', async () => {
        responseBody = await buildZip({ '.zotero-ft-cache': 'cache', 'renamed.html': HTML });

        const data = await getAttachmentDataInMemory(makeItem('page.html'));

        expect(decoder.decode(data)).toBe(HTML);
    });

    it('fails when several files remain and none is the attachment file', async () => {
        responseBody = await buildZip({ 'a.html': HTML, 'b.css': 'p {}' });

        await expect(getAttachmentDataInMemory(makeItem('page.html')))
            .rejects.toThrow(/no entry for the attachment file/);
    });

    it('decodes base64-encoded entry names', async () => {
        const encoded = `${Buffer.from('Résumé.html').toString('base64')}%ZB64`;
        responseBody = await buildZip({ [encoded]: HTML, 'other.css': 'p {}' });

        const data = await getAttachmentDataInMemory(makeItem('Résumé.html'));

        expect(decoder.decode(data)).toBe(HTML);
    });

    it('removes its temporary files', async () => {
        responseBody = await buildZip({ 'image.jpg': 'JPEG', 'page.html': HTML });

        await getAttachmentDataInMemory(makeItem('page.html'));

        expect([...files.keys()]).toEqual([]);
    });
});

describe('download requests', () => {
    // A group's local libraryID differs from its online group id; the API knows only the latter.
    it('names a group library by its online group id', async () => {
        const urls: string[] = [];
        (globalThis as any).Zotero.HTTP = {
            ...(globalThis as any).Zotero.HTTP,
            request: vi.fn(async (_method: string, url: string) => { urls.push(url); return { status: 200, responseURL: 'https://files.example.test/x' }; }),
        };
        const item = { ...makeItem('paper.pdf'), libraryID: 7, library: { id: 4815162, isGroup: true } } as unknown as Zotero.Item;
        await getDownloadUrl(item);
        expect(urls).toEqual(['https://api.example.test/groups/4815162/items/ABCD1234/file']);
    });

    // Zotero embeds the WebDAV user and password in the URL its errors quote.
    it('keeps WebDAV credentials out of the error message', async () => {
        const zotero = (globalThis as any).Zotero;
        zotero.Sync.Storage.Local.getModeForLibrary = () => 'webdav';
        zotero.Sync.Runner = { getStorageController: () => ({ _init: async () => undefined, _getItemURI: () => ({ spec: 'https://dav.example.test' }) }) };
        const fail = async () => { throw new zotero.HTTP.TimeoutException('GET https://reader:s3cret@dav.example.test/zotero/ABCD1234.zip timed out'); };
        zotero.HTTP = { ...zotero.HTTP, request: vi.fn(fail), download: vi.fn(fail) };
        const error = await getAttachmentDataInMemory(makeItem('paper.pdf')).then(() => null, (e: Error) => e);
        expect(error?.message).toContain('dav.example.test');
        expect(error?.message).not.toContain('s3cret');
    });
});
