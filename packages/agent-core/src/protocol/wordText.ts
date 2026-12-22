import { utf8Length } from '../layouts/table';

/** Check code units directly. Some Word webviews classify paired surrogates as lone ones. */
export function hasLoneSurrogate(text: string): boolean {
    return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

export function citationText(value: unknown, maxBytes: number): value is string {
    return typeof value === 'string' && value.length <= maxBytes && !!value.trim() &&
        !hasLoneSurrogate(value) && !/\p{Cc}/u.test(value) && utf8Length(value) <= maxBytes;
}
