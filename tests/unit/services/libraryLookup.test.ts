import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock('@beaver/agent-core/transport/apiService', () => ({
    ApiService: class {
        get = get;
        post = post;
    },
}));

import { ApiError, RequestTimeoutError, ServerError, SessionRefreshError } from '@beaver/agent-core/types/apiErrors';
import {
    getInstitutions,
    isLookupName,
    lookupFailure,
    lookupLibrary,
    resetInstitutionsCache,
    type InstitutionList,
} from '../../../src/services/pdfRecovery/library/lookup';

const LIST: InstitutionList = {
    version: 'v2',
    sources: [{ name: 'Hipo', url: 'https://example.org/hipo', license: 'MIT', license_url: 'https://example.org/mit' }],
    institutions: [{ name: 'Harvard University', country: 'United States' }],
};
const OLD_LIST: InstitutionList = { ...LIST, version: 'v1' };
const DAY = 24 * 60 * 60 * 1000;

const io = IOUtils as any;

beforeEach(() => {
    vi.clearAllMocks();
    resetInstitutionsCache();
    (Zotero as any).DataDirectory = { dir: '/data' };
    io.readJSON = vi.fn().mockRejectedValue(new Error('missing'));
    io.writeJSON = vi.fn().mockResolvedValue(undefined);
});

afterEach(() => {
    vi.useRealTimers();
});

describe('lookupLibrary', () => {
    it('sends the country only for a picked suggestion', async () => {
        post.mockResolvedValue({ status: 'not_found', candidates: [], options: [] });
        await lookupLibrary('Harvard University', 'United States');
        await lookupLibrary('harvrd', null);
        expect(post.mock.calls[0][1]).toEqual({ institution: 'Harvard University', country: 'United States' });
        expect(post.mock.calls[1][1]).toEqual({ institution: 'harvrd' });
        expect(post.mock.calls[0][0]).toBe('/api/v1/library-access/lookup');
        expect(post.mock.calls[0][2]).toEqual({ timeoutMs: 55_000 });
    });
});

describe('isLookupName', () => {
    it('takes 2 to 200 characters, counted as the backend counts them', () => {
        expect(isLookupName('MIT')).toBe(true);
        expect(isLookupName('  a  ')).toBe(false);
        expect(isLookupName('𠮷')).toBe(false);
        expect(isLookupName('𠮷'.repeat(200))).toBe(true);
        expect(isLookupName('a'.repeat(201))).toBe(false);
    });

    it('sends no lookup for a name the backend would refuse', async () => {
        await expect(lookupLibrary('𠮷', null)).rejects.toThrow();
        expect(post).not.toHaveBeenCalled();
    });
});

describe('lookupFailure', () => {
    it('tells the reasons apart', () => {
        expect(lookupFailure(new ApiError(429, 'Too Many Requests'))).toBe('rate_limited');
        expect(lookupFailure(new ApiError(504, 'Gateway Timeout', 'x', 'lookup_timed_out'))).toBe('timed_out');
        expect(lookupFailure(new RequestTimeoutError())).toBe('timed_out');
        expect(lookupFailure(new SessionRefreshError('Network request failed', 0, 'Network Error'))).toBe('offline');
        expect(lookupFailure(new ApiError(503, 'Service Unavailable', 'x', 'lookup_unavailable'))).toBe('unavailable');
        expect(lookupFailure(new ApiError(404, 'Not Found'))).toBe('unavailable');
        expect(lookupFailure(new ServerError())).toBe('unavailable');
    });
});

describe('getInstitutions', () => {
    it('uses the saved list while it is less than a week old', async () => {
        io.readJSON.mockResolvedValue({ fetchedAt: Date.now() - 2 * DAY, list: OLD_LIST });
        expect(await getInstitutions()).toEqual(OLD_LIST);
        expect(get).not.toHaveBeenCalled();
    });

    it('fetches and saves a fresh list when the saved one is a week old', async () => {
        io.readJSON.mockResolvedValue({ fetchedAt: Date.now() - 8 * DAY, list: OLD_LIST });
        get.mockResolvedValue(LIST);
        expect(await getInstitutions()).toEqual(LIST);
        expect(get).toHaveBeenCalledWith('/api/v1/library-access/institutions', { timeoutMs: 30_000 });
        expect(io.writeJSON).toHaveBeenCalledWith(
            '/data/beaver/library-institutions.json',
            expect.objectContaining({ list: LIST }),
            expect.anything(),
        );
    });

    it('keeps using an old list when the fresh one cannot be fetched', async () => {
        io.readJSON.mockResolvedValue({ fetchedAt: Date.now() - 30 * DAY, list: OLD_LIST });
        get.mockRejectedValue(new ApiError(503, 'Service Unavailable', 'x', 'directory_unavailable'));
        expect(await getInstitutions()).toEqual(OLD_LIST);
    });

    it('has no list without a saved one or the backend, and tries again next time', async () => {
        get.mockRejectedValueOnce(new ServerError());
        expect(await getInstitutions()).toBeNull();
        get.mockResolvedValueOnce(LIST);
        expect(await getInstitutions()).toEqual(LIST);
    });

    it('fetches once for callers that ask at the same time, then serves it from memory', async () => {
        get.mockResolvedValue(LIST);
        const [a, b] = await Promise.all([getInstitutions(), getInstitutions()]);
        expect(a).toBe(b);
        await getInstitutions();
        expect(get).toHaveBeenCalledTimes(1);
        expect(io.readJSON).toHaveBeenCalledTimes(1);
    });

    it('refuses a response that is not a list', async () => {
        get.mockResolvedValue({ detail: 'nope' });
        expect(await getInstitutions()).toBeNull();
    });
});
