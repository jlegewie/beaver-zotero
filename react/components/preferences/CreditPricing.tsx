import React from 'react';
import { DocLink } from './components/SettingsElements';

export const API_KEY_PRICING = 'With your own API key, each question uses 0.25 Beaver credits when Plus Tools are on and no Beaver credits when they’re off.';

export const CreditPricing: React.FC = () => (
    <div className="font-color-secondary text-base mb-2 ml-1">
        Each question costs 1 credit with the Beaver model. {API_KEY_PRICING}
        <details className="mt-1">
            <summary className="text-link cursor-pointer">When do I use more credits?</summary>
            <div className="display-flex flex-col gap-2 mt-2">
                <div>
                    <strong>Files.</strong> Reading files costs nothing extra. Extracting information and finding
                    passages to highlight share an allowance of 5 files per question. Each file counts once,
                    only if processed successfully. Each additional group of up to 5 files costs 1 credit.
                </div>
                <div>
                    <strong>Batch jobs.</strong> Before you approve a batch, Beaver shows the maximum total.
                    It includes the question, this batch and any earlier batches you approved for the same question.
                    The final charge can be lower.
                </div>
                <div>
                    <strong>Table fills.</strong> Filling a table is separate from chat. Each item costs 0.2 credits
                    for the full document or 0.05 credits for the title and abstract only. Failed items are free.
                    {' '}<DocLink path="credits">Learn more</DocLink>
                </div>
            </div>
        </details>
    </div>
);
