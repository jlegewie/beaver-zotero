import { logger } from '@beaver/agent-core/platform/logger';

/** Local diagnostics only. Keep attachment data, credentials and errors out of these events. */
export function logOcrTiming(
    phase: 'ticket' | 'wake' | 'blocker' | 'admission' | 'attempt' | 'worker' | 'put' | 'poll' | 'batch' | 'settle',
    fields: Record<string, number | boolean | undefined>,
): void {
    logger(`OcrTiming ${phase} ${JSON.stringify(fields)}`, 3);
}
