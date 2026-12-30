import type { LabelSegment } from '@beaver/agent-core/protocol/prepareCitation';
import { parseCslHtml } from '@beaver/agent-export/citations/inlineHtml';

type Format = LabelSegment['formats'][number];

/** Verify the processor's inline RTF against the visible runs, including nesting and resets.
 * For instance, citeproc's HTML mode replaces consecutive spaces with nonbreaking spaces. */
function matchesRtf(rtf: string, segments: LabelSegment[]): boolean {
    let active = new Set<Format>();
    const stack: Set<Format>[] = [];
    let run = 0;
    let offset = 0;
    const tokens = /\\uc0\\u(\d{1,5})\{\}|\\([ib]0?)\{\}|\\scaps |\\scaps0\{\}|\\(super|sub) |\\nosupersub\{\}|\\([{}\\])|[\s\S]/g;
    for (const [token, unicode, font, vertical, escaped] of rtf.matchAll(tokens)) {
        if (token === '{') stack.push(new Set(active));
        else if (token === '}') {
            const previous = stack.pop();
            if (!previous) return false;
            active = previous;
        } else if (font) {
            const key = font[0] as Format;
            if (font.endsWith('0')) active.delete(key);
            else active.add(key);
        } else if (token === '\\scaps ') {
            active.add('smallCaps');
        } else if (token === '\\scaps0{}') {
            active.delete('smallCaps');
        } else if (vertical || token === '\\nosupersub{}') {
            active.delete('sup');
            active.delete('sub');
            if (vertical) active.add(vertical === 'super' ? 'sup' : 'sub');
        } else {
            if (token === '\\' || Number(unicode) > 65535) return false;
            const char = unicode ? String.fromCharCode(Number(unicode)) : escaped ?? token;
            const segment = segments[run];
            if (!segment || segment.text[offset] !== char || segment.formats.length !== active.size
                || !segment.formats.every(format => active.has(format))) return false;
            if (++offset === segment.text.length) {
                run++;
                offset = 0;
            }
        }
    }
    return !stack.length && run === segments.length;
}

/** Require the same text and styles in both outputs. Never flatten unknown markup. */
export function labelSegments(html: string, rtf: string): LabelSegment[] | undefined {
    const unsupported = /<(?!\/?(?:b|i|em|strong|sup|sub)>|span style="(?:font-(?:style|weight|variant):normal|font-variant:small-caps);">|\/span>)/i;
    if (rtf.length > 32_000 || unsupported.test(html)) return;
    const segments: LabelSegment[] = [];
    for (const { text, bold, italic, superscript, subscript, smallCaps, ...other } of parseCslHtml(html)) {
        if (Object.keys(other).length) return;
        const formats: Format[] = [];
        if (bold) formats.push('b');
        if (italic) formats.push('i');
        if (superscript) formats.push('sup');
        if (subscript) formats.push('sub');
        if (smallCaps) formats.push('smallCaps');
        segments.push({ text, formats });
    }
    return matchesRtf(rtf, segments) ? segments : undefined;
}
