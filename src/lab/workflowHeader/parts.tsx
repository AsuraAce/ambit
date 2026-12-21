import * as React from 'react';
import { Check, Copy, Download, Filter, Search } from 'lucide-react';
import { TooltipButton } from '../../components/ui/InfoTooltip';
import { WorkflowNodeSection, WorkflowOutputAnchors } from '../../features/viewer/components/WorkflowInspector';
import { groupWorkflowNodes, indexWorkflowConnections } from '../../features/viewer/components/workflowGraphUtils';
import type { LabFile } from './sample';

export interface HeaderProps {
    file: LabFile;
    tab: TabState;
    /** Whether the Workflow tab opens straight in the graph. */
    startsInGraph: boolean;
    onStartsInGraph: (value: boolean) => void;
    onOpenGraph: () => void;
    /** For focus to come back to when the graph closes. */
    graphOpen: boolean;
}

export const useTab = (file: LabFile) => {
    const [query, setQuery] = React.useState('');
    const [branchOnly, setBranchOnly] = React.useState(false);
    const [focus, setFocus] = React.useState<{ id: string; request: number } | null>(null);
    const nodeById = React.useMemo(() => new Map(file.nodes.map((node) => [String(node.id), node])), [file]);
    const index = React.useMemo(() => indexWorkflowConnections(file.nodes, file.edges), [file]);
    const text = query.trim().toLowerCase();
    const shown = file.nodes.filter(
        (node) =>
            (!branchOnly || file.branchIds.has(String(node.id))) &&
            (!text || `${node.title} ${node.type} ${node.id}`.toLowerCase().includes(text))
    );
    const follow = (id: string) => {
        setQuery('');
        setFocus((old) => ({ id, request: (old?.request ?? 0) + 1 }));
    };
    return { query, setQuery, branchOnly, setBranchOnly, focus, follow, nodeById, index, shown };
};
export type TabState = ReturnType<typeof useTab>;

export const Anchors: React.FC<{ file: LabFile; tab: TabState }> = ({ file, tab }) => (
    <WorkflowOutputAnchors
        selectedOutputNodeIds={file.outputIds}
        rootSamplerNodeIds={file.samplerIds}
        outputAmbiguous={false}
        nodeById={tab.nodeById}
        onFocusNode={tab.follow}
    />
);

export const NodeList: React.FC<{ file: LabFile; tab: TabState }> = ({ file, tab }) => {
    const box = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
        if (!tab.focus) return;
        box.current?.querySelector(`[data-workflow-node-id="${tab.focus.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, [tab.focus]);
    return (
        <div ref={box} className="custom-scrollbar min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-1">
            {tab.shown.length > 0 ? (
                groupWorkflowNodes(tab.shown).map((group) => (
                    <WorkflowNodeSection
                        key={group.key}
                        path={group.path}
                        nodes={group.nodes}
                        connectionIndex={tab.index}
                        nodeById={tab.nodeById}
                        selectedOutputNodeIdSet={new Set(file.outputIds)}
                        rootSamplerNodeIdSet={new Set(file.samplerIds)}
                        outputAmbiguous={false}
                        focusedNodeId={tab.focus?.id ?? null}
                        focusRequestId={tab.focus?.request ?? null}
                        onFollowConnection={tab.follow}
                    />
                ))
            ) : (
                <p className="py-12 text-center text-xs text-gray-400">No matching nodes found.</p>
            )}
        </div>
    );
};

export const NO_GRAPH = 'The graph view draws ComfyUI workflows only.';
const RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sage-500/50';
export const QUIET = `inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-800 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-100 ${RING}`;

export const useCopied = () => {
    const [copied, setCopied] = React.useState(false);
    React.useEffect(() => {
        if (!copied) return;
        const timer = window.setTimeout(() => setCopied(false), 1600);
        return () => window.clearTimeout(timer);
    }, [copied]);
    return [copied, () => setCopied(true)] as const;
};

/** Copy and download as plain icons: rare actions, so they stay quiet until pointed at. */
export const FileActions: React.FC = () => {
    const [copied, copy] = useCopied();
    return (
        <div className="flex shrink-0 items-center">
            <TooltipButton label="Copy workflow JSON" content={copied ? 'Copied' : 'Copy workflow JSON'} onClick={copy} className={QUIET}>
                {copied ? <Check aria-hidden="true" className="h-4 w-4 text-sage-500" /> : <Copy aria-hidden="true" className="h-4 w-4" />}
            </TooltipButton>
            <TooltipButton label="Download workflow JSON" content="Download workflow JSON" className={QUIET}>
                <Download aria-hidden="true" className="h-4 w-4" />
            </TooltipButton>
        </div>
    );
};

export const SearchField: React.FC<{ tab: TabState; children?: React.ReactNode }> = ({ tab, children }) => (
    <div className="flex min-w-0 flex-1 items-center rounded-lg border border-gray-200 bg-white pr-1 transition-colors focus-within:border-sage-500 dark:border-white/10 dark:bg-zinc-900">
        <Search aria-hidden="true" className="ml-3 h-3.5 w-3.5 shrink-0 text-gray-400" />
        <input
            type="text"
            value={tab.query}
            onChange={(event) => tab.setQuery(event.target.value)}
            placeholder="Search nodes"
            aria-label="Search nodes"
            className="h-9 min-w-0 flex-1 bg-transparent px-2.5 text-xs text-gray-700 outline-none dark:text-gray-200"
        />
        {children}
    </div>
);

/** All nodes / Selected branch as one toggle inside the search field. */
export const BranchToggle: React.FC<{ file: LabFile; tab: TabState }> = ({ file, tab }) => {
    const off = file.branchIds.size === 0;
    return (
        <TooltipButton
            label="Selected branch only"
            content={
                off
                    ? 'Ambit does not know which nodes made this image.'
                    : tab.branchOnly
                      ? 'Showing only the nodes that made this image. Click for all nodes.'
                      : 'Show only the nodes that made this image (selected branch).'
            }
            aria-pressed={tab.branchOnly}
            aria-disabled={off || undefined}
            onClick={() => !off && tab.setBranchOnly(!tab.branchOnly)}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11px] font-semibold transition-colors ${RING} ${
                tab.branchOnly
                    ? 'bg-sage-100 text-sage-600 dark:bg-sage-900/50 dark:text-sage-300'
                    : off
                      ? 'cursor-not-allowed text-gray-300 dark:text-zinc-600'
                      : 'text-gray-500 hover:bg-gray-100 dark:text-zinc-400 dark:hover:bg-white/10'
            }`}
        >
            <Filter aria-hidden="true" className="h-3.5 w-3.5" />
            Branch
        </TooltipButton>
    );
};

/** A count never stands without what it counts (#630). */
export const CountLine: React.FC<{ file: LabFile; tab: TabState; className?: string }> = ({ file, tab, className = '' }) => {
    const ran = file.nodes.length;
    const filtered = tab.shown.length !== ran;
    const api = file.report?.source === 'api_prompt';
    return (
        <p className={`truncate text-[11px] tabular-nums text-gray-500 dark:text-zinc-400 ${className}`}>
            {filtered ? (
                <>
                    <b className="font-semibold text-gray-800 dark:text-zinc-100">{tab.shown.length}</b> of {ran} nodes
                </>
            ) : (
                <>
                    <b className="font-semibold text-gray-800 dark:text-zinc-100">{ran} nodes</b>
                    {file.report && !api && file.savedCount !== ran
                        ? ` ran · ${file.savedCount} in the workflow`
                        : api
                          ? ' · API prompt'
                          : ''}
                </>
            )}
        </p>
    );
};
