/** The heading-level model's export format. */

import type { ModelInfo, PackedTreeModel } from "../models/runtime";

/** A heading has a level, is the document's title or none. */
export type Kind = "level" | "none" | "title";

export interface SectionLevelModel extends Omit<ModelInfo, "featureVersion"> {
    format: "bxm-section-levels-v1";
    /** Sequences the search keeps. */
    beam: number;
    /** Added to the log probability of `level`: a lost heading costs a reader more than a false one. */
    bias: number;
    /** Weight of the mean over all headings of a look in a heading's kind. */
    smooth: number;
    /** What a heading is. */
    kind: PackedTreeModel<Kind>;
    /** How well a level fits a heading. */
    level: PackedTreeModel<number>;
    /** Chance that the document's levels are poor. */
    sure: PackedTreeModel<number>;
}
