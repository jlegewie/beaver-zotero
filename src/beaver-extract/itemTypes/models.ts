/** The item-type models by the name presets select them under (`PdfExtractionPreset.itemTypeModel`). */

import type { PdfExtractionPreset } from "../schema/presets";
import type { ItemTypeModel } from "./model";
import { ITEM_TYPE_MODEL } from "./weights";
import { ITEM_TYPE_MODEL_V6 } from "./weightsV6";

export const ITEM_TYPE_MODELS: Record<PdfExtractionPreset["itemTypeModel"], ItemTypeModel> = {
    m3: ITEM_TYPE_MODEL,
    m6: ITEM_TYPE_MODEL_V6,
};
