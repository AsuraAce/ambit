import * as React from 'react';
import { CircleHelp, FileCheck2, FileCode2, Workflow } from 'lucide-react';
import { TooltipButton } from '../../../../components/ui/InfoTooltip';

interface MetadataSourceBadgeProps {
    source?: string;
}

const SOURCE_DETAILS = {
    trusted_sidecar: { label: 'trusted sidecar', icon: FileCheck2 },
    embedded: { label: 'embedded metadata', icon: FileCode2 },
    workflow_default: { label: 'workflow default', icon: Workflow },
    unknown: { label: 'unknown', icon: CircleHelp },
} as const;

/** Says where a value came from. A value the user changed carries an EditedLabel instead. */
export const MetadataSourceBadge: React.FC<MetadataSourceBadgeProps> = ({ source }) => {
    if (!source || source === 'user_override') return null;

    const details = SOURCE_DETAILS[source as keyof typeof SOURCE_DETAILS] ?? {
        label: source.replaceAll('_', ' '),
        icon: CircleHelp,
    };
    const Icon = details.icon;
    const tooltip = `Source: ${details.label}`;

    return (
        <TooltipButton
            label={tooltip}
            content={tooltip}
            persistOnClick
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sage-500/50 dark:text-zinc-600 dark:hover:bg-white/5 dark:hover:text-zinc-400"
        >
            <Icon aria-hidden="true" className="h-3.5 w-3.5" />
        </TooltipButton>
    );
};
