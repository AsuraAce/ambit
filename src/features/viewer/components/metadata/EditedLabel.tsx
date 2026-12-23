import * as React from 'react';
import { TooltipButton } from '../../../../components/ui/InfoTooltip';

interface EditedLabelProps {
    /** The field's name, so a screen reader can tell one label from another. */
    field: string;
}

/** Marks a value the user changed. Plain text, so it does not read as an action; it is focusable only for its tooltip. */
export const EditedLabel: React.FC<EditedLabelProps> = ({ field }) => (
    <TooltipButton
        label={`${field}: Edited`}
        content="You changed this in Ambit. The original is kept, and reverting brings it back."
        persistOnClick
        className="shrink-0 cursor-help rounded text-[11px] font-medium leading-4 text-ember-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sage-500/50 dark:text-ember-300"
    >
        Edited
    </TooltipButton>
);
