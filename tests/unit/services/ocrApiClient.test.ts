import { describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: {} }));

import { OcrApiClient } from '../../../src/services/ocr/ocrApiClient';

describe('OcrApiClient.statusBatch', () => {
    it('builds a repeated job_ids query string', async () => {
        const client = new OcrApiClient('https://api.test');
        const get = vi
            .spyOn(client as any, 'get')
            .mockResolvedValue({ jobs: [] });

        await client.statusBatch(['a1', 'b2', 'c3'], vi.fn());

        expect(get).toHaveBeenCalledOnce();
        expect(get.mock.calls[0][0]).toBe(
            '/api/v1/ocr/status/batch?job_ids=a1&job_ids=b2&job_ids=c3',
        );
    });

    it('percent-encodes each job id', async () => {
        const client = new OcrApiClient('https://api.test');
        const get = vi
            .spyOn(client as any, 'get')
            .mockResolvedValue({ jobs: [] });

        await client.statusBatch(['a/b', 'c&d'], vi.fn());

        expect(get.mock.calls[0][0]).toBe(
            '/api/v1/ocr/status/batch?job_ids=a%2Fb&job_ids=c%26d',
        );
    });
});

describe('OcrApiClient.reportOutcome', () => {
    it('POSTs the outcome to /ocr/outcome', async () => {
        const client = new OcrApiClient('https://api.test');
        const post = vi
            .spyOn(client as any, 'post')
            .mockResolvedValue({ success: true });

        const report = {
            file_hash: 'hash123',
            outcome_code: 'ocr_geometry_mismatch',
            engine_version: 'ocrmypdf-1',
            page_count: 12,
            detail: 'page 0 width',
        };
        await client.reportOutcome(report, vi.fn());

        expect(post).toHaveBeenCalledOnce();
        expect(post.mock.calls[0][0]).toBe('/api/v1/ocr/outcome');
        expect(post.mock.calls[0][1]).toEqual(report);
    });
});


describe('OcrApiClient.requestOcr', () => {
    it.each([undefined, 'backfill', 'interactive'] as const)('sends semantic context %s with the content identity', async (context) => {
        const client = new OcrApiClient('https://api.test');
        const post = vi.spyOn(client as any, 'post').mockResolvedValue({ status: 'queued' });
        const guard = vi.fn();
        await client.requestOcr('original-md5', 2, context, false, guard);
        expect(post).toHaveBeenCalledWith('/api/v1/ocr/request', {
            file_hash: 'original-md5', page_count: 2, request_context: context ?? 'backfill',
        }, { assertDispatch: guard });
    });
});
