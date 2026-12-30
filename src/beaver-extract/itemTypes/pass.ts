/**
 * The item-type model as an item pass: classifies every draft item of the
 * document (`classifyItemTypes`) and relabels it with its class's draft kind
 * (`ItemTypeModel.publicKind`): headings become `section_header`, page-bottom
 * notes `footnote`, figure and table captions `caption`, reference-list
 * entries `reference`, page furniture the margin filter let through `margin`
 * (internal, like the margin filter's items), and everything else `text`.
 *
 * It runs first in step 3. The model decides which items are references;
 * the reference pass that follows (`references/pass.ts`) only splits and
 * joins them into one item per entry.
 */

import { DEFAULT_MARGIN_ZONE } from "@beaver/agent-core/extract/types";
import { leadMarkerRun, lineSize } from "../features/style";
import type { DraftItem } from "../pipeline/draftItems";
import type { ItemPass } from "../pipeline/itemPasses";
import { isNonEntryLabel } from "../references/entries";
import { PAGE_NUMBER_RE, usesMarginEvidence } from "./features";
import { buildTypedDocument } from "./input";
import { argmax, classifyItemTypes, type ItemTypeClass, type ItemTypeModel } from "./model";
import { ITEM_TYPE_MODEL } from "./weights";
import { CURRENT_PDF_EXTRACTION_PRESET } from "../schema/presets";

export const ITEM_TYPE_PASS = "itemTypes";

/**
 * Class the pass emits for an item with the text `text` and probabilities
 * `p`: the most probable, except that a caption, table note or appendix
 * label (`isNonEntryLabel`) is never a reference. Such an item gets the most
 * probable of the other classes except furniture: the model read it as
 * content, which a margin item would drop.
 */
export function passClass(model: ItemTypeModel, p: readonly number[], text: string): ItemTypeClass {
    const top = model.classes[argmax(p)];
    if (top !== "reference" || !isNonEntryLabel(text)) return top;
    return model.classes[argmax(p.map((v, k) => (model.classes[k] === "reference" || model.classes[k] === "furniture" ? -Infinity : v)))];
}

/**
 * A footnote's text with its lead marker set off ("1AI is…" → "1 AI is…"):
 * the first line opens with a short run of marker characters set smaller
 * than the line (a superscript note number, symbol or letter) that runs
 * straight into the text. The marker stays: it is how a reader matches the
 * note to the body. The sentences get the same space at sentence mapping
 * (`ParagraphTextOptions.leadMarker`).
 */
function textWithLeadMarkerApart(item: DraftItem): string {
    const line = item.lines[0];
    if (!line) return item.text;
    const marker = leadMarkerRun(line);
    if (!marker || !(marker.size < SUPERSCRIPT_LEAD_RATIO * lineSize(line))) return item.text;
    const text = item.text.trimStart();
    const lead = Array.from(text).slice(0, marker.chars).join("");
    const rest = text.slice(lead.length);
    if (!/^[0-9*†‡§¶#a-z]+$/u.test(lead) || !rest || /^\s/u.test(rest)) return item.text;
    return `${lead} ${rest}`;
}

/** A lead run set below this share of its line's size is a superscript marker. */
const SUPERSCRIPT_LEAD_RATIO = 0.85;

/**
 * Receives each page's items as the model read them, before they are
 * relabeled, with the class probabilities of each (`classes` order). For
 * training exports; it must not modify what it is given.
 */
export interface ItemTypeObserver {
    page(items: readonly DraftItem[], probs: readonly (readonly number[])[], classes: readonly ItemTypeClass[]): void;
}

export interface ItemTypePassOptions {
    model?: ItemTypeModel;
    observer?: ItemTypeObserver;
}

export function itemTypePass({ model = ITEM_TYPE_MODEL, observer }: ItemTypePassOptions = {}): ItemPass {
    return {
        name: ITEM_TYPE_PASS,
        run(doc, ctx) {
            const t0 = performance.now();
            const input = buildTypedDocument(doc, { margin: usesMarginEvidence(model.featureVersion) });
            const inputMs = performance.now() - t0;
            const { probs, timings } = classifyItemTypes(input, model);
            if (observer) doc.pages.forEach((page, k) => observer.page(page.items, probs[k], model.classes));
            // Copies: `items export` keeps the step-2 items as its units.
            const noteMarkers = ctx.paragraphSettings?.noteMarkers ?? CURRENT_PDF_EXTRACTION_PRESET.noteMarkers;
            doc.pages.forEach((page, k) => {
                page.items = page.items.map((item, i) => {
                    const kind = model.publicKind[passClass(model, probs[k][i], item.text)];
                    // Keep a lone vertical body line, but respect page numbers and
                    // labels repeated in the margins of other pages.
                    if (kind === "margin" && page.items.length === 1 && item.lines.length === 1
                        && !PAGE_NUMBER_RE.test(item.text) && input.pages[k].items[i].marginPages === 0
                        && item.bbox.b - item.bbox.t >= 2 * (item.bbox.r - item.bbox.l)
                        && item.bbox.b > DEFAULT_MARGIN_ZONE.top && item.bbox.t < page.height - DEFAULT_MARGIN_ZONE.bottom
                        && item.bbox.l >= DEFAULT_MARGIN_ZONE.left && item.bbox.r <= page.width - DEFAULT_MARGIN_ZONE.right) {
                        return item;
                    }
                    const text = noteMarkers && kind === "footnote" ? textWithLeadMarkerApart(item) : item.text;
                    return { ...item, kind, text };
                });
            });
            const passMs = performance.now() - t0;
            // Shared by item count, like the reference pass's time.
            const itemTotal = probs.reduce((n, page) => n + page.length, 0);
            const parts = {
                itemTypeFeaturesMs: inputMs + timings.featuresMs,
                itemTypeStage1Ms: timings.stage1Ms,
                itemTypeContextMs: timings.contextMs,
                itemTypeStage2Ms: timings.stage2Ms,
            };
            doc.pages.forEach((_, k) => {
                const share = itemTotal > 0 ? probs[k].length / itemTotal : 1 / doc.pages.length;
                ctx.addPageMs(k, passMs * share);
                for (const [part, ms] of Object.entries(parts)) ctx.addPagePartMs(k, part, ms * share);
            });
        },
    };
}
