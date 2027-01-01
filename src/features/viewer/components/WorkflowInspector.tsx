import * as React from 'react';
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
    Box,
    Filter,
    Workflow,
    Search,
    ChevronDown,
    ChevronRight,
    Copy,
    Check,
    Download,
    Activity,
    AlertTriangle,
    ArrowDownToLine,
    ArrowUpFromLine,
} from 'lucide-react';
import { AIImage, GeneratorTool, isVideoAsset } from '../../../types';
import { scanImageWorkflow } from '../../../services/metadataParser';
import { updateImageWorkflow, updateImageWorkflowHint } from '../../../services/db/imageRepo';
import { commands, type ComfyParserDiagnosticsReport, type ComfyWorkflowGraphReport, type WorkflowCanvasReport } from '../../../bindings';
import { readModelName } from '../../../utils/formatUtils';
import { getThumbnailSrc } from '../../../utils/thumbnailUtils';
import { useSettingsStore } from '../../../stores/settingsStore';
import { ConfirmDialog } from '../../../components/ui/ConfirmDialog';
import { TooltipButton } from '../../../components/ui/InfoTooltip';
import { WorkflowPicture } from '../workflowGraph/WorkflowPicture';
import { useSlowLoading } from '../hooks/useSlowLoading';
import { buildComfySupportBundle, buildDiagnosticsClipboardPayload } from './comfySupportBundle';
import {
    isWorkflowGraph,
    groupWorkflowNodes,
    indexWorkflowConnections,
    selectWorkflowGraphSource,
    selectWorkflowJsonForActions,
    workflowGraphSourceFromBackend,
    type WorkflowDisplayEdge,
    type WorkflowDisplayNode,
    type WorkflowInputs,
    type WorkflowNodeConnections,
} from './workflowGraphUtils';
import { refuseWriteDuringOwnerSwitch } from '../../../services/invoke/ownerSwitchGuard';

// The graph is its own chunk, loaded the first time someone opens it.
const WorkflowGraphView = React.lazy(() => import('../workflowGraph/WorkflowGraphView'));

interface WorkflowInspectorProps {
    image: AIImage;
    /** The full record is still being read, so `image` may be the gallery row, which has no chunks. */
    isImageLoading?: boolean;
    onWorkflowLoaded?: (workflowJson: string) => void;
}

const formatDiagnosticLabel = (value: string) => value.replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());

const formatDiagnosticValue = (value: string | number | null | undefined) =>
    value === null || value === undefined || value === '' ? 'None' : String(value);

const formatResourceFieldLabel = (field: string) => {
    switch (field) {
        case 'loras':
            return 'LoRAs';
        case 'control_nets':
            return 'ControlNets';
        case 'ip_adapters':
            return 'IP-Adapters';
        default:
            return formatDiagnosticLabel(field);
    }
};

const getDiagnosticLayerBadgeClass = (_layer: string | null | undefined) =>
    'border-gray-200 bg-gray-50 text-gray-700 dark:border-white/10 dark:bg-white/5 dark:text-gray-300';

const getDiagnosticLayerTitle = (layer: string | null | undefined) => {
    if (layer === 'sampler_fallback') {
        return 'Sampler fallback: found by scanning samplers, weaker than saved-output traversal.';
    }
    if (layer === 'sampler_traversal') {
        return 'Sampler traversal: found by following the saved image output path.';
    }
    if (layer === 'flat_parameters') {
        return 'Flat parameters: embedded saver metadata, stronger than fallback scans but weaker than saved-output traversal.';
    }
    return formatDiagnosticLabel(layer ?? '');
};

const getTraversalIssueTitle = (reason: string) => {
    switch (reason) {
        case 'unresolved_link':
            return 'The workflow declares a connection that could not be resolved.';
        case 'missing_source_node':
            return 'The connected source node is missing from the embedded graph.';
        case 'unsupported_node':
            return 'The selected output path reaches a node this parser cannot resolve for this field.';
        case 'generated_value_unavailable':
            return 'The value is generated at runtime and no literal result is embedded in the image.';
        case 'cycle_detected':
            return 'Traversal stopped after detecting a cycle.';
        case 'depth_limit':
            return 'Traversal stopped at the diagnostic depth limit.';
        default:
            return formatDiagnosticLabel(reason);
    }
};

/** What kind of error it was, for logs: messages here can name the file, its folder or quote the workflow. */
const errorKind = (error: unknown) => (error instanceof Error ? error.name : typeof error);

/** How long the panel waits for the backend's graph, which normally takes milliseconds, before it settles for the local one. */
const BACKEND_GRAPH_WAIT_MS = 1000;

/** How long an item stays on show before its small picture is read, so stepping through images reads none. */
const PICTURE_REST_MS = 250;

const COUNT_LINE = 'text-[11px] tabular-nums text-gray-500 dark:text-zinc-400';
const QUIET_ACTION =
    'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sage-500/50 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-100';

const workflowNodeElementId = (nodeId: string | number) => `workflow-node-${String(nodeId)}`;

/** Exported for the design lab (`src/lab/workflowHeader`), like WorkflowNodeSection. */
export const WorkflowOutputAnchors: React.FC<{
    selectedOutputNodeIds: string[];
    rootSamplerNodeIds: string[];
    outputAmbiguous: boolean;
    nodeById: Map<string, WorkflowDisplayNode>;
    onFocusNode: (nodeId: string) => void;
}> = ({ selectedOutputNodeIds, rootSamplerNodeIds, outputAmbiguous, nodeById, onFocusNode }) => {
    if (selectedOutputNodeIds.length === 0) return null;

    const renderAnchor = (nodeId: string, kind: 'output' | 'root') => {
        const node = nodeById.get(nodeId);
        if (!node) return null;

        const isRoot = kind === 'root';
        const label = isRoot ? (outputAmbiguous ? 'Root Candidate' : 'Root Sampler') : 'Selected Output';
        const Icon = isRoot ? Activity : ArrowDownToLine;

        return (
            <button
                key={`${kind}:${nodeId}`}
                type="button"
                onClick={() => onFocusNode(nodeId)}
                aria-label={`Open ${label.toLowerCase()} node ${node.title} (${nodeId})`}
                title={`Open ${label.toLowerCase()} node ${nodeId}`}
                className="flex w-full min-w-0 items-center gap-1.5 rounded-md border border-gray-200 bg-white px-2 py-1 text-left text-[10px] transition-colors hover:border-sage-300 hover:bg-sage-50 dark:border-white/10 dark:bg-white/5 dark:hover:border-sage-700 dark:hover:bg-sage-900/20"
            >
                <Icon
                    className={`h-3 w-3 shrink-0 ${isRoot ? 'text-harbor-600 dark:text-harbor-300' : 'text-sage-600 dark:text-sage-300'}`}
                />
                <span className="min-w-0">
                    <span className="block font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">{label}</span>
                    <span
                        className="block max-w-44 truncate font-mono text-gray-700 dark:text-gray-200"
                        title={`${node.title} / #${nodeId}`}
                    >
                        {node.title} / #{nodeId}
                    </span>
                </span>
            </button>
        );
    };

    return (
        <section aria-label="Parser-selected workflow anchors" className="space-y-2 border-y border-gray-200 py-2 dark:border-white/10">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {selectedOutputNodeIds.map((nodeId) => renderAnchor(nodeId, 'output'))}
                {rootSamplerNodeIds.map((nodeId) => renderAnchor(nodeId, 'root'))}
            </div>
            {outputAmbiguous ? (
                <div className="flex items-start gap-1.5 text-[10px] text-ember-600 dark:text-ember-300">
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    Multiple root samplers were found. Ambit does not treat any candidate as authoritative.
                </div>
            ) : rootSamplerNodeIds.length === 0 ? (
                <div className="text-[10px] text-gray-500 dark:text-gray-400">No sampler root was found for the selected output.</div>
            ) : null}
        </section>
    );
};

const ComfyDiagnosticsPanel: React.FC<{
    image: Pick<AIImage, 'id' | 'filename' | 'width' | 'height'>;
    chunks?: Record<string, string>;
    nodeById: Map<string, WorkflowDisplayNode>;
    onFocusNode: (nodeId: string) => void;
}> = ({ image, chunks, nodeById, onFocusNode }) => {
    const [expanded, setExpanded] = useState(false);
    const [diagnosticsResult, setDiagnosticsResult] = useState<{
        chunks: Record<string, string>;
        report: ComfyParserDiagnosticsReport;
    } | null>(null);
    const diagnostics = diagnosticsResult?.chunks === chunks ? (diagnosticsResult?.report ?? null) : null;
    const [error, setError] = useState<string | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const [copiedDiagnostics, setCopiedDiagnostics] = useState(false);
    const [isExportConfirmOpen, setIsExportConfirmOpen] = useState(false);
    const [isExporting, setIsExporting] = useState(false);
    const [exportError, setExportError] = useState<string | null>(null);
    const [showAllTraversalIssues, setShowAllTraversalIssues] = useState(false);
    const chunkCount = chunks ? Object.keys(chunks).length : 0;

    // Reset the panel during render when its inputs change; the effect below fetches the report.
    const [handledRequest, setHandledRequest] = useState({ chunks, chunkCount, expanded, imageId: image.id });
    if (
        handledRequest.chunks !== chunks ||
        handledRequest.chunkCount !== chunkCount ||
        handledRequest.expanded !== expanded ||
        handledRequest.imageId !== image.id
    ) {
        setHandledRequest({ chunks, chunkCount, expanded, imageId: image.id });
        setShowAllTraversalIssues(false);
        if (expanded) {
            if (!chunks || chunkCount === 0) {
                setDiagnosticsResult(null);
                setError(null);
                setIsLoading(false);
            } else {
                setIsLoading(true);
                setError(null);
            }
        }
    }

    React.useEffect(() => {
        if (!expanded || !chunks || chunkCount === 0) return;

        let cancelled = false;

        commands
            .inspectComfyuiMetadataChunks(chunks)
            .then((result) => {
                if (cancelled) return;
                if (result.status === 'ok') {
                    setDiagnosticsResult({ chunks, report: result.data });
                } else {
                    setDiagnosticsResult(null);
                    setError(result.error);
                }
            })
            .catch((err) => {
                if (cancelled) return;
                setDiagnosticsResult(null);
                setError(err instanceof Error ? err.message : String(err));
            })
            .finally(() => {
                if (!cancelled) setIsLoading(false);
            });

        return () => {
            cancelled = true;
        };
    }, [chunks, chunkCount, expanded, image.id]);

    const fieldSources = diagnostics ? Object.entries(diagnostics.fieldSources).sort(([a], [b]) => a.localeCompare(b)) : [];
    const resourceSources = diagnostics?.resourceSources ?? [];
    const traversalIssues = diagnostics?.traversalIssues ?? [];
    const hasHiddenTraversalIssues = traversalIssues.length > 4;
    const visibleTraversalIssues = showAllTraversalIssues ? traversalIssues : traversalIssues.slice(0, 4);

    const handleCopyDiagnostics = async () => {
        const payload = buildDiagnosticsClipboardPayload(image, chunks!, diagnostics!);
        await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
        setCopiedDiagnostics(true);
        setTimeout(() => setCopiedDiagnostics(false), 2000);
    };

    const handleExportDiagnostics = async () => {
        setIsExporting(true);
        setExportError(null);

        try {
            const bundle = buildComfySupportBundle(image, chunks!, diagnostics!, new Date().toISOString());
            const contents = JSON.stringify(bundle, null, 2);
            const [{ save }, { writeTextFile }] = await Promise.all([import('@tauri-apps/plugin-dialog'), import('@tauri-apps/plugin-fs')]);
            const filePath = await save({
                filters: [{ name: 'JSON', extensions: ['json'] }],
                defaultPath: 'ambit-comfyui-support.json',
            });

            if (filePath) {
                await writeTextFile(filePath, contents);
            }
            setIsExportConfirmOpen(false);
        } catch (err) {
            setIsExportConfirmOpen(false);
            setExportError(err instanceof Error ? err.message : String(err));
        } finally {
            setIsExporting(false);
        }
    };

    return (
        <>
            <div className="rounded-xl border border-ember-200 dark:border-ember-500/20 bg-ember-50/70 dark:bg-ember-500/10 p-3 text-xs">
                <div className="flex flex-col items-stretch gap-2">
                    <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => setExpanded((current) => !current)}
                        className="flex min-w-0 items-center gap-2 rounded-md font-bold text-ember-600 outline-none transition-colors hover:text-ember-700 focus-visible:ring-2 focus-visible:ring-ember-500/50 dark:text-ember-300 dark:hover:text-ember-200"
                    >
                        <Activity className="h-3.5 w-3.5 shrink-0" />
                        <span className="whitespace-nowrap">Parser Diagnostics</span>
                        {expanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                    </button>
                    {expanded && diagnostics && (
                        <div role="group" aria-label="Parser diagnostics actions" className="flex flex-wrap items-center justify-end gap-2">
                            <button
                                onClick={handleCopyDiagnostics}
                                title="Copy parser diagnostics summary"
                                className="flex items-center gap-1 whitespace-nowrap rounded-md border border-ember-300/70 dark:border-ember-400/20 bg-white/70 dark:bg-black/20 px-1.5 py-0.5 font-bold uppercase tracking-wide text-[10px] text-ember-600 dark:text-ember-300 hover:bg-white dark:hover:bg-black/30 transition-colors"
                            >
                                {copiedDiagnostics ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                                {copiedDiagnostics ? 'Copied' : 'Copy Diagnostics'}
                            </button>
                            <button
                                onClick={() => {
                                    setExportError(null);
                                    setIsExportConfirmOpen(true);
                                }}
                                title="Export parser support bundle"
                                className="flex items-center gap-1 whitespace-nowrap rounded-md border border-ember-300/70 dark:border-ember-400/20 bg-white/70 dark:bg-black/20 px-1.5 py-0.5 font-bold uppercase tracking-wide text-[10px] text-ember-600 dark:text-ember-300 hover:bg-white dark:hover:bg-black/30 transition-colors"
                            >
                                <Download className="w-3 h-3" />
                                Export Bundle
                            </button>
                            <span className="font-mono text-[10px] text-ember-600/70 dark:text-ember-300/70">
                                {diagnostics.graphNodeCount} nodes
                            </span>
                        </div>
                    )}
                </div>

                {expanded ? (
                    <>
                        {!chunks || chunkCount === 0 ? (
                            <div className="mt-2 text-ember-600/70 dark:text-ember-300/70">Raw chunks unavailable.</div>
                        ) : isLoading ? (
                            <div className="mt-2 text-ember-600/70 dark:text-ember-300/70">Loading diagnostics...</div>
                        ) : error ? (
                            <div className="mt-2 text-red-600 dark:text-red-300">Diagnostics unavailable: {error}</div>
                        ) : diagnostics ? (
                            <div className="mt-3 space-y-3 text-ember-600 dark:text-ember-300">
                                <div className="grid grid-cols-1 gap-3">
                                    <div>
                                        <div className="text-[10px] uppercase font-bold text-ember-600/60 dark:text-ember-300/60">
                                            Chunks
                                        </div>
                                        <div className="font-mono break-words">{diagnostics.chunkKeys.join(', ') || 'None'}</div>
                                    </div>
                                    <div>
                                        <div className="text-[10px] uppercase font-bold text-ember-600/60 dark:text-ember-300/60">
                                            Layers
                                        </div>
                                        <div className="font-mono break-words">{diagnostics.attemptedLayers.join(' -> ') || 'None'}</div>
                                    </div>
                                </div>

                                <div>
                                    <div className="text-[10px] uppercase font-bold text-ember-600/60 dark:text-ember-300/60">
                                        Output Selection
                                    </div>
                                    <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                                        <span className="rounded-md border border-ember-300/70 dark:border-ember-400/20 bg-white/70 dark:bg-black/20 px-1.5 py-0.5">
                                            {diagnostics.selectedOutputCandidateCount} output
                                            {diagnostics.selectedOutputCandidateCount === 1 ? '' : 's'} /{' '}
                                            {diagnostics.uniqueOutputRootSamplerCount} root
                                            {diagnostics.uniqueOutputRootSamplerCount === 1 ? '' : 's'}
                                        </span>
                                        {diagnostics.outputAmbiguous && (
                                            <span
                                                title="Multiple saved-output roots were found, so no branch received strong traversal authority."
                                                className="rounded-md border border-red-300/70 bg-red-50/80 px-1.5 py-0.5 text-red-600 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
                                            >
                                                Ambiguous
                                            </span>
                                        )}
                                    </div>
                                </div>

                                <div className="grid grid-cols-2 gap-2">
                                    <div>
                                        <div className="text-[10px] uppercase font-bold text-ember-600/60 dark:text-ember-300/60">
                                            Model
                                        </div>
                                        <div className="font-mono break-all">
                                            {formatDiagnosticValue(readModelName(diagnostics.metadata.model))}
                                        </div>
                                    </div>
                                    <div>
                                        <div className="text-[10px] uppercase font-bold text-ember-600/60 dark:text-ember-300/60">
                                            Sampler
                                        </div>
                                        <div className="font-mono break-all">{formatDiagnosticValue(diagnostics.metadata.sampler)}</div>
                                    </div>
                                    <div>
                                        <div className="text-[10px] uppercase font-bold text-ember-600/60 dark:text-ember-300/60">Seed</div>
                                        <div className="font-mono break-all">{formatDiagnosticValue(diagnostics.metadata.seed)}</div>
                                    </div>
                                    <div>
                                        <div className="text-[10px] uppercase font-bold text-ember-600/60 dark:text-ember-300/60">
                                            Steps / CFG
                                        </div>
                                        <div className="font-mono break-all">
                                            {diagnostics.metadata.steps} / {diagnostics.metadata.cfg}
                                        </div>
                                    </div>
                                </div>

                                <div>
                                    <div className="text-[10px] uppercase font-bold text-ember-600/60 dark:text-ember-300/60">
                                        Positive Prompt
                                    </div>
                                    <div className="font-mono line-clamp-3 break-words">
                                        {formatDiagnosticValue(diagnostics.metadata.positivePrompt)}
                                    </div>
                                </div>

                                <div>
                                    <div className="text-[10px] uppercase font-bold text-ember-600/60 dark:text-ember-300/60">
                                        Field Sources
                                    </div>
                                    <div className="mt-1 flex flex-wrap gap-1.5">
                                        {fieldSources.length > 0 ? (
                                            fieldSources.map(([field, layer]) => {
                                                const sourceNodeIds = diagnostics.fieldSourceNodeIds?.[field] ?? [];
                                                return (
                                                    <div key={field} className="flex flex-wrap items-center gap-1">
                                                        <span
                                                            title={getDiagnosticLayerTitle(layer)}
                                                            className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${getDiagnosticLayerBadgeClass(layer)}`}
                                                        >
                                                            {formatDiagnosticLabel(field)}: {formatDiagnosticLabel(layer ?? '')}
                                                        </span>
                                                        {sourceNodeIds.map((nodeId) => {
                                                            const node = nodeById.get(nodeId);
                                                            return node ? (
                                                                <button
                                                                    key={nodeId}
                                                                    type="button"
                                                                    onClick={() => onFocusNode(nodeId)}
                                                                    title={`Jump to source node ${nodeId}: ${node.title}`}
                                                                    className="rounded-md border border-ember-300/70 bg-white/80 px-1.5 py-0.5 font-mono text-[10px] text-ember-600 transition-colors hover:border-sage-400 hover:bg-sage-50 hover:text-sage-600 dark:border-ember-400/20 dark:bg-black/20 dark:text-ember-300 dark:hover:border-sage-500/50 dark:hover:bg-sage-500/10 dark:hover:text-sage-300"
                                                                >
                                                                    #{nodeId}
                                                                </button>
                                                            ) : (
                                                                <span
                                                                    key={nodeId}
                                                                    title={`Source node ${nodeId} is not available in the normalized workflow graph.`}
                                                                    className="rounded-md border border-dashed border-ember-300/50 px-1.5 py-0.5 font-mono text-[10px] text-ember-600/60 dark:border-ember-400/20 dark:text-ember-300/50"
                                                                >
                                                                    #{nodeId}
                                                                </span>
                                                            );
                                                        })}
                                                    </div>
                                                );
                                            })
                                        ) : (
                                            <span className="text-ember-600/70 dark:text-ember-300/70">None</span>
                                        )}
                                    </div>
                                </div>

                                {resourceSources.length > 0 && (
                                    <div className="border-t border-ember-300/40 pt-3 dark:border-ember-400/15">
                                        <div className="text-[10px] uppercase font-bold text-ember-600/60 dark:text-ember-300/60">
                                            Resource Sources
                                        </div>
                                        <div className="mt-1.5 space-y-1.5">
                                            {resourceSources.map((source) => (
                                                <div
                                                    key={`${source.field}:${source.value}`}
                                                    className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]"
                                                >
                                                    <span className="font-bold text-ember-600 dark:text-ember-300">
                                                        {formatResourceFieldLabel(source.field)}:
                                                    </span>
                                                    <span className="break-all text-ember-600 dark:text-ember-300">{source.value}</span>
                                                    <span
                                                        title={getDiagnosticLayerTitle(source.layer)}
                                                        className={`rounded-md border px-1.5 py-0.5 ${getDiagnosticLayerBadgeClass(source.layer)}`}
                                                    >
                                                        {formatDiagnosticLabel(source.layer ?? 'unknown')}
                                                    </span>
                                                    {source.nodeIds.map((nodeId) => {
                                                        const node = nodeById.get(nodeId);
                                                        return node ? (
                                                            <button
                                                                key={nodeId}
                                                                type="button"
                                                                onClick={() => onFocusNode(nodeId)}
                                                                aria-label={`Jump to ${formatResourceFieldLabel(source.field)} resource source node ${node.title} (${nodeId})`}
                                                                title={`Jump to resource source node ${nodeId}: ${node.title}`}
                                                                className="rounded-md border border-ember-300/70 bg-white/80 px-1.5 py-0.5 text-ember-600 transition-colors hover:border-sage-400 hover:bg-sage-50 hover:text-sage-600 dark:border-ember-400/20 dark:bg-black/20 dark:text-ember-300 dark:hover:border-sage-500/50 dark:hover:bg-sage-500/10 dark:hover:text-sage-300"
                                                            >
                                                                #{nodeId}
                                                            </button>
                                                        ) : (
                                                            <span
                                                                key={nodeId}
                                                                title={`Resource source node ${nodeId} is not available in the normalized workflow graph.`}
                                                                className="rounded-md border border-dashed border-ember-300/50 px-1.5 py-0.5 text-ember-600/60 dark:border-ember-400/20 dark:text-ember-300/50"
                                                            >
                                                                #{nodeId}
                                                            </span>
                                                        );
                                                    })}
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {visibleTraversalIssues.length > 0 && (
                                    <div>
                                        <div className="flex items-center justify-between gap-2">
                                            <div className="flex items-center gap-1 text-[10px] uppercase font-bold text-ember-600/60 dark:text-ember-300/60">
                                                <AlertTriangle className="w-3 h-3" />
                                                Traversal Blockers
                                            </div>
                                            {hasHiddenTraversalIssues && (
                                                <button
                                                    type="button"
                                                    aria-expanded={showAllTraversalIssues}
                                                    onClick={() => setShowAllTraversalIssues((current) => !current)}
                                                    className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-bold text-ember-600 transition-colors hover:bg-ember-100 dark:text-ember-300 dark:hover:bg-ember-500/10"
                                                >
                                                    {showAllTraversalIssues ? (
                                                        <ChevronDown className="h-3 w-3" />
                                                    ) : (
                                                        <ChevronRight className="h-3 w-3" />
                                                    )}
                                                    {showAllTraversalIssues ? 'Show less' : `Show all (${traversalIssues.length})`}
                                                </button>
                                            )}
                                        </div>
                                        <div className="mt-1 space-y-1">
                                            {visibleTraversalIssues.map((issue, index) => {
                                                const node = nodeById.get(issue.nodeId);
                                                return (
                                                    <div
                                                        key={`${issue.field}-${issue.nodeId}-${issue.inputName ?? ''}-${issue.reason}-${index}`}
                                                        title={getTraversalIssueTitle(issue.reason)}
                                                        className="rounded-md border border-ember-300/70 bg-ember-50/70 px-2 py-1 font-mono text-[10px] text-ember-600 dark:border-ember-400/30 dark:bg-ember-500/10 dark:text-ember-300"
                                                    >
                                                        <span className="font-bold">{formatDiagnosticLabel(issue.field)}</span>
                                                        {' at '}
                                                        {node ? (
                                                            <button
                                                                type="button"
                                                                onClick={() => onFocusNode(issue.nodeId)}
                                                                aria-label={`Jump to traversal blocker node ${node.title} (${issue.nodeId})`}
                                                                title={`Jump to traversal blocker node ${issue.nodeId}: ${node.title}`}
                                                                className="rounded border border-ember-400/50 bg-white/70 px-1 py-0.5 font-mono text-[10px] font-bold text-ember-600 transition-colors hover:border-sage-400 hover:bg-sage-50 hover:text-sage-600 dark:border-ember-300/30 dark:bg-black/20 dark:text-ember-300 dark:hover:border-sage-500/50 dark:hover:bg-sage-500/10 dark:hover:text-sage-300"
                                                            >
                                                                #{issue.nodeId}
                                                            </button>
                                                        ) : (
                                                            <span
                                                                title={`Traversal blocker node ${issue.nodeId} is not available in the normalized workflow graph.`}
                                                                className="rounded border border-dashed border-ember-400/40 px-1 py-0.5 font-mono text-[10px] text-ember-600/70 dark:border-ember-300/20 dark:text-ember-300/60"
                                                            >
                                                                #{issue.nodeId}
                                                            </span>
                                                        )}{' '}
                                                        {`(${issue.nodeType})`}
                                                        {issue.inputName ? ` / ${issue.inputName}` : ''}
                                                        {': '}
                                                        {formatDiagnosticLabel(issue.reason)}
                                                    </div>
                                                );
                                            })}
                                            {diagnostics.traversalIssuesTruncated && (
                                                <div className="text-[10px] text-ember-600/70 dark:text-ember-300/70">
                                                    Additional traversal blockers were omitted after the diagnostics limit.
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                )}
                            </div>
                        ) : null}
                        {exportError && (
                            <div className="mt-2 text-red-600 dark:text-red-300">Support bundle export failed: {exportError}</div>
                        )}
                    </>
                ) : null}
            </div>
            <ConfirmDialog
                isOpen={isExportConfirmOpen}
                title="Export ComfyUI support bundle?"
                message="This local JSON file includes the image's raw metadata chunks. It may contain prompts, model names, workflow settings, and local filenames. Ambit will not upload it."
                confirmLabel="Export Bundle"
                isLoading={isExporting}
                onConfirm={handleExportDiagnostics}
                onCancel={() => setIsExportConfirmOpen(false)}
            />
        </>
    );
};

const WorkflowNode: React.FC<{
    id: string | number;
    title: string;
    type: string;
    inputs: WorkflowInputs;
    connections: WorkflowNodeConnections;
    nodeById: Map<string, WorkflowDisplayNode>;
    isSelectedOutput: boolean;
    isRootSampler: boolean;
    outputAmbiguous: boolean;
    isFocused: boolean;
    focusRequestId: number | null;
    onFollowConnection: (nodeId: string) => void;
}> = ({
    id,
    title,
    type,
    inputs,
    connections,
    nodeById,
    isSelectedOutput,
    isRootSampler,
    outputAmbiguous,
    isFocused,
    focusRequestId,
    onFollowConnection,
}) => {
    const [isExpanded, setIsExpanded] = useState(false);
    const hasInputs = Object.keys(inputs).length > 0;
    const hasConnections = connections.incoming.length > 0 || connections.outgoing.length > 0;
    const hasContent = hasInputs || hasConnections;

    // Expand during render, so the parent's scroll effect measures the card at its full height.
    const expandRequestId = isFocused && hasContent ? focusRequestId : null;
    const [handledExpandRequestId, setHandledExpandRequestId] = useState<number | null>(null);
    if (handledExpandRequestId !== expandRequestId) {
        setHandledExpandRequestId(expandRequestId);
        if (expandRequestId !== null) setIsExpanded(true);
    }

    const renderConnection = (edge: WorkflowDisplayEdge, direction: 'incoming' | 'outgoing') => {
        const connectedNodeId = direction === 'incoming' ? edge.sourceNodeId : edge.targetNodeId;
        const connectedNode = nodeById.get(connectedNodeId);
        const connectedTitle = connectedNode?.title ?? `Node ${connectedNodeId}`;
        const sourceSlot =
            edge.sourceOutputSlot === null || edge.sourceOutputSlot === undefined ? 'output' : `output ${edge.sourceOutputSlot}`;
        const endpoint = `${sourceSlot} -> ${edge.targetInputName}`;
        const Icon = direction === 'incoming' ? ArrowDownToLine : ArrowUpFromLine;

        return (
            <button
                key={`${edge.sourceNodeId}:${edge.sourceOutputSlot ?? ''}:${edge.targetNodeId}:${edge.targetInputSlot ?? ''}:${edge.targetInputName}`}
                type="button"
                aria-label={`Open ${direction} connected node ${connectedTitle} (${connectedNodeId})`}
                title={`Open node ${connectedNodeId}`}
                onClick={() => onFollowConnection(connectedNodeId)}
                className="flex w-full items-start gap-2 rounded-md border border-gray-200 dark:border-white/10 bg-gray-50/70 dark:bg-white/5 px-2 py-1.5 text-left transition-colors hover:border-sage-300 hover:bg-sage-50 dark:hover:border-sage-700 dark:hover:bg-sage-900/20"
            >
                <Icon className="mt-0.5 h-3 w-3 shrink-0 text-sage-600 dark:text-sage-300" />
                <span className="min-w-0 flex-1">
                    <span className="block truncate text-[11px] font-semibold text-gray-700 dark:text-gray-200">{connectedTitle}</span>
                    <span className="block truncate font-mono text-[9px] text-gray-400" title={`${endpoint} / node ${connectedNodeId}`}>
                        {endpoint} / #{connectedNodeId}
                    </span>
                </span>
            </button>
        );
    };

    return (
        <div
            id={workflowNodeElementId(id)}
            data-workflow-node-id={String(id)}
            tabIndex={-1}
            className={`bg-white dark:bg-slate-800/40 border rounded-xl text-sm overflow-hidden transition-all outline-none ${isFocused ? 'border-sage-500 ring-2 ring-sage-400/30' : 'border-gray-200 dark:border-white/5'}`}
        >
            <button
                type="button"
                aria-expanded={hasContent ? isExpanded : undefined}
                onClick={() => setIsExpanded(!isExpanded)}
                disabled={!hasContent}
                className={`w-full flex items-center gap-3 p-3 text-left transition-colors ${isExpanded ? 'bg-gray-50 dark:bg-white/5' : 'hover:bg-gray-50 dark:hover:bg-white/5'} ${!hasContent ? 'cursor-default opacity-80' : ''}`}
            >
                <Box className={`w-3.5 h-3.5 shrink-0 ${isExpanded ? 'text-sage-500' : 'text-gray-400'}`} />
                <div className="flex-1 min-w-0">
                    <div className="font-bold text-gray-800 dark:text-gray-200 truncate" title={title}>
                        {title}
                    </div>
                    <div className="flex min-w-0 items-center gap-1 text-[10px] text-gray-400 font-mono">
                        <span className="truncate">{type}</span>
                        <span className="max-w-[45%] truncate text-gray-300 dark:text-gray-600" title={`Node ${id}`}>
                            #{id}
                        </span>
                    </div>
                    {(isSelectedOutput || isRootSampler) && (
                        <div className="mt-1 flex flex-wrap gap-1">
                            {isSelectedOutput && (
                                <span className="rounded border border-sage-300 bg-sage-50 px-1 py-0.5 text-[9px] font-bold uppercase tracking-wide text-sage-600 dark:border-sage-700 dark:bg-sage-900/20 dark:text-sage-300">
                                    Selected Output
                                </span>
                            )}
                            {isRootSampler && (
                                <span
                                    className={`rounded border px-1 py-0.5 text-[9px] font-bold uppercase tracking-wide ${outputAmbiguous ? 'border-ember-300 bg-ember-50 text-ember-600 dark:border-ember-700 dark:bg-ember-900/20 dark:text-ember-300' : 'border-harbor-300 bg-harbor-50 text-harbor-600 dark:border-harbor-700 dark:bg-harbor-900/20 dark:text-harbor-300'}`}
                                >
                                    {outputAmbiguous ? 'Root Candidate' : 'Root Sampler'}
                                </span>
                            )}
                        </div>
                    )}
                </div>
                {hasContent && (
                    <div className="text-gray-400">
                        {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                    </div>
                )}
            </button>

            {isExpanded && hasContent && (
                <div className="p-3 pt-0 border-t border-gray-100 dark:border-white/5 space-y-3 mt-2">
                    {hasInputs && (
                        <div className="space-y-1">
                            {Object.entries(inputs).map(([key, val]) => {
                                if (typeof val === 'object' && val !== null && !Array.isArray(val)) return null; // Skip complex objects/connections
                                if (Array.isArray(val) && val.length > 0 && typeof val[0] === 'string' && val[0].length > 50) {
                                    if (val.length === 2 && typeof val[1] === 'number') return null;
                                }

                                return (
                                    <div
                                        key={key}
                                        className="flex justify-between items-start gap-2 text-xs group py-1 border-b border-gray-100/50 dark:border-white/5 last:border-0"
                                    >
                                        <span className="text-gray-500 dark:text-gray-400 truncate shrink-0 max-w-[40%] select-none">
                                            {key}:
                                        </span>
                                        <span
                                            className="text-gray-700 dark:text-gray-300 font-mono break-all text-right line-clamp-4 hover:line-clamp-none transition-all cursor-text select-text"
                                            title={String(val)}
                                        >
                                            {String(val)}
                                        </span>
                                    </div>
                                );
                            })}
                        </div>
                    )}

                    {connections.incoming.length > 0 && (
                        <section aria-label={`Incoming connections for node ${id}`}>
                            <div className="mb-1.5 text-[9px] font-bold uppercase tracking-wide text-gray-400">Incoming</div>
                            <div className="space-y-1">{connections.incoming.map((edge) => renderConnection(edge, 'incoming'))}</div>
                        </section>
                    )}

                    {connections.outgoing.length > 0 && (
                        <section aria-label={`Outgoing connections for node ${id}`}>
                            <div className="mb-1.5 text-[9px] font-bold uppercase tracking-wide text-gray-400">Outgoing</div>
                            <div className="space-y-1">{connections.outgoing.map((edge) => renderConnection(edge, 'outgoing'))}</div>
                        </section>
                    )}
                </div>
            )}
        </div>
    );
};

export const WorkflowNodeSection: React.FC<{
    path: string[];
    nodes: ReturnType<typeof groupWorkflowNodes>[number]['nodes'];
    connectionIndex: Map<string, WorkflowNodeConnections>;
    nodeById: Map<string, WorkflowDisplayNode>;
    selectedOutputNodeIdSet: Set<string>;
    rootSamplerNodeIdSet: Set<string>;
    outputAmbiguous: boolean;
    focusedNodeId: string | null;
    focusRequestId: number | null;
    onFollowConnection: (nodeId: string) => void;
}> = ({
    path,
    nodes,
    connectionIndex,
    nodeById,
    selectedOutputNodeIdSet,
    rootSamplerNodeIdSet,
    outputAmbiguous,
    focusedNodeId,
    focusRequestId,
    onFollowConnection,
}) => {
    const nodeList = (
        <div className="space-y-2">
            {nodes.map((node) => (
                <WorkflowNode
                    key={String(node.id)}
                    id={node.id}
                    title={node.title}
                    type={node.type}
                    inputs={node.inputs}
                    connections={connectionIndex.get(String(node.id)) ?? { incoming: [], outgoing: [] }}
                    nodeById={nodeById}
                    isSelectedOutput={selectedOutputNodeIdSet.has(String(node.id))}
                    isRootSampler={rootSamplerNodeIdSet.has(String(node.id))}
                    outputAmbiguous={outputAmbiguous}
                    isFocused={focusedNodeId === String(node.id)}
                    focusRequestId={focusedNodeId === String(node.id) ? focusRequestId : null}
                    onFollowConnection={onFollowConnection}
                />
            ))}
        </div>
    );

    if (path.length === 0) return nodeList;

    return (
        <section
            className="border-l-2 border-sage-200 dark:border-sage-800/70 pl-3"
            style={{ marginLeft: Math.min(path.length - 1, 3) * 12 }}
        >
            <div className="mb-2 flex min-w-0 items-center gap-2 text-[10px] font-bold uppercase tracking-wide text-sage-600 dark:text-sage-300">
                <Workflow className="h-3 w-3 shrink-0" />
                <span className="truncate" title={`Subgraph ${path.join(' / ')}`}>
                    Subgraph {path.join(' / ')}
                </span>
            </div>
            {nodeList}
        </section>
    );
};

export const WorkflowInspector: React.FC<WorkflowInspectorProps> = ({ image, isImageLoading = false, onWorkflowLoaded }) => {
    const [searchQuery, setSearchQuery] = useState('');
    const [nodeMode, setNodeMode] = useState<'all' | 'selected'>('all');
    const [copied, setCopied] = useState(false);
    const [localWorkflow, setLocalWorkflow] = useState<string | undefined>(image.metadata.workflowJson);
    // A null report means the backend failed or took too long for these chunks.
    const [backendWorkflowGraph, setBackendWorkflowGraph] = useState<{
        chunks: Record<string, string>;
        report: ComfyWorkflowGraphReport | null;
    } | null>(null);
    const [focusedConnection, setFocusedConnection] = useState<{
        nodeId: string;
        requestId: number;
    } | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const hasAttempted = React.useRef<string | null>(null);

    // Follow the stored workflow during render when it or the image changes
    const [handledWorkflow, setHandledWorkflow] = useState({ imageId: image.id, workflowJson: image.metadata.workflowJson });
    if (handledWorkflow.imageId !== image.id || handledWorkflow.workflowJson !== image.metadata.workflowJson) {
        setHandledWorkflow({ imageId: image.id, workflowJson: image.metadata.workflowJson });
        setLocalWorkflow(image.metadata.workflowJson);
    }

    const isDeveloperMode = useSettingsStore((state) => state.settings.devMode === true);
    const showParserDiagnostics = !isVideoAsset(image) && isDeveloperMode && image.metadata.tool === GeneratorTool.COMFYUI;
    const originalWorkflow = image.originalChunks?.workflow;
    const originalPrompt = image.originalChunks?.prompt;
    const originalChunks = useMemo(
        () => ({
            ...(originalWorkflow ? { workflow: originalWorkflow } : {}),
            ...(originalPrompt ? { prompt: originalPrompt } : {}),
        }),
        [originalWorkflow, originalPrompt]
    );
    const workflowJsonForActions = selectWorkflowJsonForActions({
        localWorkflowJson: localWorkflow,
        workflowJson: image.metadata.workflowJson,
        originalChunks,
    });
    const fallbackWorkflowGraphSource = useMemo(
        () =>
            selectWorkflowGraphSource({
                tool: image.metadata.tool,
                localWorkflowJson: localWorkflow,
                workflowJson: image.metadata.workflowJson,
                originalChunks,
            }),
        [image.metadata.tool, image.metadata.workflowJson, localWorkflow, originalChunks]
    );
    const backendGraphSource = useMemo(
        () =>
            workflowGraphSourceFromBackend(
                backendWorkflowGraph?.chunks === originalChunks ? backendWorkflowGraph.report : null,
                originalChunks
            ),
        [backendWorkflowGraph, originalChunks]
    );
    // The two can pick different sources and node lists for one file, so the fallback never stands in for a pending answer.
    const hasChunks = Object.keys(originalChunks).length > 0;
    // An image that already has its chunks keeps its list while the record is read again.
    const isAwaitingChunks = isImageLoading && !hasChunks;
    const isReadingGraph =
        isAwaitingChunks || (image.metadata.tool === GeneratorTool.COMFYUI && hasChunks && backendWorkflowGraph?.chunks !== originalChunks);
    const isSlowGraph = useSlowLoading(isReadingGraph);
    const workflowGraphSource = isReadingGraph ? undefined : (backendGraphSource ?? fallbackWorkflowGraphSource);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- memos derived from this feed effects; a memoised value would change how often they run
    const workflowNodes = workflowGraphSource?.nodes ?? [];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- memos derived from this feed effects; a memoised value would change how often they run
    const workflowEdges = workflowGraphSource?.edges ?? [];
    const nodeById = useMemo(() => new Map(workflowNodes.map((node) => [String(node.id), node])), [workflowNodes]);
    const connectionIndex = useMemo(() => indexWorkflowConnections(workflowNodes, workflowEdges), [workflowEdges, workflowNodes]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- memos derived from this feed effects; a memoised value would change how often they run
    const selectedOutputNodeIds = workflowGraphSource?.selectedOutputNodeIds ?? [];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- memos derived from this feed effects; a memoised value would change how often they run
    const rootSamplerNodeIds = workflowGraphSource?.rootSamplerNodeIds ?? [];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- memos derived from this feed effects; a memoised value would change how often they run
    const selectedBranchNodeIds = workflowGraphSource?.selectedBranchNodeIds ?? [];
    const outputAmbiguous = workflowGraphSource?.outputAmbiguous ?? false;
    const visibleSelectedOutputNodeIds = useMemo(
        () => selectedOutputNodeIds.filter((nodeId) => nodeById.has(nodeId)),
        [nodeById, selectedOutputNodeIds]
    );
    const visibleRootSamplerNodeIds = useMemo(
        () => rootSamplerNodeIds.filter((nodeId) => nodeById.has(nodeId)),
        [nodeById, rootSamplerNodeIds]
    );
    const visibleSelectedBranchNodeIds = useMemo(
        () => selectedBranchNodeIds.filter((nodeId) => nodeById.has(nodeId)),
        [nodeById, selectedBranchNodeIds]
    );
    const selectedOutputNodeIdSet = useMemo(() => new Set(visibleSelectedOutputNodeIds), [visibleSelectedOutputNodeIds]);
    const rootSamplerNodeIdSet = useMemo(() => new Set(visibleRootSamplerNodeIds), [visibleRootSamplerNodeIds]);
    const selectedBranchNodeIdSet = useMemo(() => new Set(visibleSelectedBranchNodeIds), [visibleSelectedBranchNodeIds]);
    const selectedBranchAvailable =
        workflowGraphSource?.normalizedByBackend === true &&
        !outputAmbiguous &&
        visibleRootSamplerNodeIds.length === 1 &&
        visibleSelectedBranchNodeIds.length > 0;
    const selectedBranchUnavailableTitle = outputAmbiguous
        ? 'Unavailable because selected outputs resolve to different root samplers.'
        : visibleSelectedOutputNodeIds.length === 0
          ? 'Unavailable because no saved output was selected.'
          : visibleRootSamplerNodeIds.length === 0
            ? 'Unavailable because no root sampler was found.'
            : workflowGraphSource?.normalizedByBackend !== true
              ? 'Unavailable without a normalized ComfyUI graph.'
              : 'Unavailable because the selected dependency branch could not be resolved.';

    const handleFollowConnection = React.useCallback(
        (nodeId: string) => {
            if (nodeMode === 'selected' && !selectedBranchNodeIdSet.has(nodeId)) {
                setNodeMode('all');
            }
            setSearchQuery('');
            setFocusedConnection((current) => ({
                nodeId,
                requestId: (current?.requestId ?? 0) + 1,
            }));
        },
        [nodeMode, selectedBranchNodeIdSet]
    );

    const [handledGraphSource, setHandledGraphSource] = useState({
        imageId: image.id,
        json: workflowGraphSource?.json,
        normalizedByBackend: workflowGraphSource?.normalizedByBackend,
        source: workflowGraphSource?.source,
    });
    if (
        handledGraphSource.imageId !== image.id ||
        handledGraphSource.json !== workflowGraphSource?.json ||
        handledGraphSource.normalizedByBackend !== workflowGraphSource?.normalizedByBackend ||
        handledGraphSource.source !== workflowGraphSource?.source
    ) {
        setHandledGraphSource({
            imageId: image.id,
            json: workflowGraphSource?.json,
            normalizedByBackend: workflowGraphSource?.normalizedByBackend,
            source: workflowGraphSource?.source,
        });
        setFocusedConnection(null);
        setNodeMode('all');
    }

    // Leaving selected-branch mode sticks, even if the branch becomes available again.
    if (nodeMode === 'selected' && !selectedBranchAvailable) {
        setNodeMode('all');
    }

    const [handledBackendGraphInput, setHandledBackendGraphInput] = useState({ tool: image.metadata.tool, originalChunks });
    if (handledBackendGraphInput.tool !== image.metadata.tool || handledBackendGraphInput.originalChunks !== originalChunks) {
        setHandledBackendGraphInput({ tool: image.metadata.tool, originalChunks });
        setBackendWorkflowGraph(null);
    }

    React.useEffect(() => {
        if (image.metadata.tool !== GeneratorTool.COMFYUI || Object.keys(originalChunks).length === 0) return;

        // Settles once: a late answer must not replace the list the user already reads.
        let settled = false;
        const settle = (report: ComfyWorkflowGraphReport | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            setBackendWorkflowGraph({ chunks: originalChunks, report });
        };
        const timer = setTimeout(() => settle(null), BACKEND_GRAPH_WAIT_MS);

        commands
            .inspectComfyuiWorkflowGraph(originalChunks)
            .then((result) => settle(result.status === 'ok' ? result.data : null))
            .catch(() => settle(null));

        return () => {
            settled = true;
            clearTimeout(timer);
        };
    }, [image.metadata.tool, originalChunks]);

    // The graph view reads the file's chunks, or the workflow found later in the file headers.
    const canvasChunks = useMemo(
        () => (Object.keys(originalChunks).length > 0 ? originalChunks : localWorkflow ? { workflow: localWorkflow } : null),
        [localWorkflow, originalChunks]
    );
    const isComfyUi = image.metadata.tool === GeneratorTool.COMFYUI;
    const [canvas, setCanvas] = useState<{ chunks: Record<string, string>; report: WorkflowCanvasReport | null } | null>(null);
    const canvasReport = canvas && canvas.chunks === canvasChunks ? canvas.report : undefined;
    const [graphOpen, setGraphOpen] = useState(false);
    // The graph floats the picture the viewer already shows: the image, or a video's poster. Never a new read of the file.
    const floatSource = useMemo(() => {
        const video = isVideoAsset(image);
        const src = video ? image.thumbnailUrl : image.url;
        if (!src) return null;
        const fallbackSrc = video || image.thumbnailUrl === image.url ? undefined : getThumbnailSrc(image) || undefined;
        return { src, fallbackSrc, width: image.width, height: image.height };
    }, [image]);
    const graphButtonRef = React.useRef<HTMLButtonElement>(null);
    const undrawableRef = React.useRef<HTMLParagraphElement>(null);
    const graphWasOpen = React.useRef(false);

    // The canvas is read once the user rests on an item, for the small picture, or at once when the graph is opened. Not
    // for every item stepped past: a large workflow takes hundreds of milliseconds to read.
    const [restedChunks, setRestedChunks] = useState<Record<string, string> | null>(null);
    React.useEffect(() => {
        if (!isComfyUi || !canvasChunks) return;
        const timer = setTimeout(() => setRestedChunks(canvasChunks), PICTURE_REST_MS);
        return () => clearTimeout(timer);
    }, [canvasChunks, isComfyUi]);
    const canvasWanted = (graphOpen || restedChunks === canvasChunks) && isComfyUi && canvasChunks !== null && canvasReport === undefined;
    React.useEffect(() => {
        if (!canvasWanted || !canvasChunks) return;
        let cancelled = false;
        const settle = (report: WorkflowCanvasReport | null) => {
            if (cancelled) return;
            setCanvas({ chunks: canvasChunks, report });
            if (!report || report.source === 'none') setGraphOpen(false);
        };
        commands
            .inspectWorkflowCanvas(canvasChunks)
            .then((result) => settle(result.status === 'ok' ? result.data : null))
            .catch(() => settle(null));
        return () => {
            cancelled = true;
        };
    }, [canvasChunks, canvasWanted]);

    // Closing the graph returns focus to the button that opened it.
    React.useEffect(() => {
        if (graphOpen) {
            graphWasOpen.current = true;
        } else if (graphWasOpen.current) {
            graphWasOpen.current = false;
            // A clicked picture that turns out undrawable is gone: the line that says so takes the focus, and is read out.
            (graphButtonRef.current ?? undrawableRef.current)?.focus();
        }
    }, [graphOpen]);

    const graphUndrawable = canvasReport === null || canvasReport?.source === 'none';
    const canOpenGraph = isComfyUi && canvasChunks !== null && !graphUndrawable;
    // The picture's frame holds its place while the workflow is still being looked for.
    const showPicture = canOpenGraph || (isComfyUi && !canvasChunks && (isAwaitingChunks || isLoading));

    // Lazy Load Workflow if missing
    React.useEffect(() => {
        // The full record may bring the workflow; the attempt is not used up while it is read.
        if (isAwaitingChunks) return;
        // Only attempt if:
        // 1. Data is missing
        // 2. We are not already loading
        // 3. We haven't already attempted this specific image in this session
        if (!isVideoAsset(image) && !workflowJsonForActions && !isLoading && hasAttempted.current !== image.id) {
            // If we have a hint that there is definitely NO workflow, skip and mark as attempted
            if (image.metadata.hasWorkflowHint === false) {
                hasAttempted.current = image.id;
                return;
            }

            const loadWorkflow = async () => {
                setIsLoading(true);
                hasAttempted.current = image.id;
                try {
                    const result = await scanImageWorkflow(image.id);

                    const isValidWorkflow = result && isWorkflowGraph(result);

                    if (isValidWorkflow) {
                        setLocalWorkflow(result);
                        // The cached workflow waits while an owner switch is pending; it is found again next time.
                        if (!refuseWriteDuringOwnerSwitch()) await updateImageWorkflow(image.id, result); // result is checked in isValidWorkflow
                        onWorkflowLoaded?.(result);
                    } else {
                        // No workflow found - persist this so we hide the tab next time
                        if (!refuseWriteDuringOwnerSwitch()) await updateImageWorkflowHint(image.id, false);
                    }
                } catch (e) {
                    console.error('[Workflow] Failed lazy loading:', errorKind(e));
                } finally {
                    setIsLoading(false);
                }
            };
            void loadWorkflow(); // catches and logs its own failures
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on image.id and the workflow fields; a new image object or parent callback must not restart the load
    }, [image.id, image.metadata.workflowJson, isAwaitingChunks, localWorkflow, isLoading, workflowJsonForActions]);

    const handleCopy = () => {
        navigator.clipboard.writeText(workflowJsonForActions!).catch((error) => console.error('[Clipboard] Copy failed', error));
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    const handleDownload = async () => {
        const wf = workflowJsonForActions!;

        try {
            // Generate a sensible filename: name_workflow.json
            const baseName = image.filename.replace(/\.[^/.]+$/, '');
            const defaultPath = `${baseName}_workflow.json`;

            const { save } = await import('@tauri-apps/plugin-dialog');
            const filePath = await save({
                filters: [{ name: 'JSON', extensions: ['json'] }],
                defaultPath,
            });

            if (filePath) {
                const { writeTextFile } = await import('@tauri-apps/plugin-fs');
                await writeTextFile(filePath, wf);
            }
        } catch (e) {
            console.error('[Workflow] Failed to download:', errorKind(e));
        }
    };

    const modeNodes = useMemo(
        () =>
            nodeMode === 'selected' && selectedBranchAvailable
                ? workflowNodes.filter((node) => selectedBranchNodeIdSet.has(String(node.id)))
                : workflowNodes,
        [nodeMode, selectedBranchAvailable, selectedBranchNodeIdSet, workflowNodes]
    );
    const filteredNodes = useMemo(() => {
        if (!searchQuery) return modeNodes;
        const lowerQ = searchQuery.toLowerCase();
        return modeNodes.filter(
            (node) =>
                node.title.toLowerCase().includes(lowerQ) ||
                node.type.toLowerCase().includes(lowerQ) ||
                String(node.id).toLowerCase().includes(lowerQ) ||
                node.subgraphPath?.some((segment) => segment.toLowerCase().includes(lowerQ))
        );
    }, [modeNodes, searchQuery]);
    const filteredNodeGroups = useMemo(() => groupWorkflowNodes(filteredNodes), [filteredNodes]);

    React.useEffect(() => {
        if (!focusedConnection || searchQuery) return;

        const element = document.getElementById(workflowNodeElementId(focusedConnection.nodeId));
        if (!element) return;

        element.focus({ preventScroll: true });
        // Not centred: an expanded card taller than the panel would have its header scrolled out of view.
        element.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, [filteredNodes, focusedConnection, searchQuery]);

    const graphSourceLabel =
        image.metadata.tool === GeneratorTool.COMFYUI && workflowGraphSource
            ? workflowGraphSource.source === 'prompt'
                ? 'API Prompt'
                : workflowGraphSource.normalizedByBackend
                  ? 'Expanded Workflow'
                  : 'Workflow'
            : null;
    const graphSourceHint =
        workflowGraphSource?.source === 'prompt'
            ? `This list comes from the API prompt, which holds only the nodes that ran.${
                  originalWorkflow ? ' The graph shows the whole saved workflow, so it can have more nodes.' : ''
              }`
            : `This list comes from the saved workflow${workflowGraphSource?.normalizedByBackend ? ', with its subgraphs expanded' : ''}.`;
    // A count never stands without what it counts (#630). With subgraphs the two counts cover different levels, and a
    // capped report holds only part of the nodes, so then only one shows.
    const listsWhatRan = isComfyUi && workflowGraphSource?.source === 'prompt';
    const savedCount =
        canvasReport?.source === 'workflow' && canvasReport.subgraphs.length === 0 && !canvasReport.truncated
            ? canvasReport.root.nodes.length
            : null;
    const nodeWord = workflowNodes.length === 1 ? 'node' : 'nodes';
    const countText =
        filteredNodes.length !== workflowNodes.length
            ? `${filteredNodes.length} of ${workflowNodes.length} ${nodeWord}`
            : [
                  `${workflowNodes.length} ${nodeWord}${listsWhatRan ? ' ran' : ''}`,
                  listsWhatRan && !originalWorkflow ? 'API prompt' : null,
                  listsWhatRan && savedCount !== null && savedCount !== workflowNodes.length ? `${savedCount} in the workflow` : null,
              ]
                  .filter(Boolean)
                  .join(' · ');
    const countHead = /^\d+(?: nodes?)?/.exec(countText)?.[0] ?? '';
    const countLine = (
        <>
            <b className="font-semibold text-gray-800 dark:text-zinc-100">{countHead}</b>
            {countText.slice(countHead.length)}
        </>
    );

    return (
        <div className="flex flex-col h-full overflow-hidden animate-in fade-in slide-in-from-right-4 duration-300">
            {/* Header & Search */}
            <div className="px-6 pb-3 pt-5 shrink-0 space-y-3">
                {showPicture && (
                    <WorkflowPicture
                        report={canvasReport ?? null}
                        canOpen={canOpenGraph}
                        onOpen={() => setGraphOpen(true)}
                        buttonRef={graphButtonRef}
                    />
                )}
                {isComfyUi && canvasChunks && graphUndrawable && (
                    <p ref={undrawableRef} tabIndex={-1} className="text-[11px] text-gray-500 outline-none dark:text-zinc-400">
                        This file has no ComfyUI graph that Ambit can draw.
                    </p>
                )}

                {(workflowNodes.length > 0 || workflowJsonForActions) && (
                    <div className="flex items-center justify-end gap-1">
                        {workflowNodes.length > 0 && (
                            <div className="flex min-w-0 flex-1 items-center rounded-lg border border-gray-200 bg-white pr-1 transition-colors focus-within:border-sage-500 dark:border-white/10 dark:bg-zinc-900">
                                <Search aria-hidden="true" className="ml-3 h-3.5 w-3.5 shrink-0 text-gray-400" />
                                <input
                                    type="text"
                                    value={searchQuery}
                                    onChange={(e) => setSearchQuery(e.target.value)}
                                    placeholder="Search nodes"
                                    aria-label="Search nodes"
                                    className="h-9 min-w-0 flex-1 bg-transparent px-2.5 text-xs text-gray-700 outline-none dark:text-gray-200"
                                />
                                {isComfyUi && (
                                    <TooltipButton
                                        label="Selected branch only"
                                        content={
                                            !selectedBranchAvailable
                                                ? selectedBranchUnavailableTitle
                                                : nodeMode === 'selected'
                                                  ? 'Showing only the nodes that made this image. Click for all nodes.'
                                                  : 'Show only the nodes that made this image (selected branch).'
                                        }
                                        aria-pressed={nodeMode === 'selected'}
                                        aria-disabled={selectedBranchAvailable ? undefined : true}
                                        onClick={() => {
                                            if (selectedBranchAvailable) setNodeMode(nodeMode === 'selected' ? 'all' : 'selected');
                                        }}
                                        className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sage-500/50 ${
                                            nodeMode === 'selected'
                                                ? 'bg-sage-100 text-sage-600 dark:bg-sage-900/50 dark:text-sage-300'
                                                : selectedBranchAvailable
                                                  ? 'text-gray-500 hover:bg-gray-100 dark:text-zinc-400 dark:hover:bg-white/10'
                                                  : 'cursor-not-allowed text-gray-300 dark:text-zinc-600'
                                        }`}
                                    >
                                        <Filter aria-hidden="true" className="h-3.5 w-3.5" />
                                        Branch
                                    </TooltipButton>
                                )}
                            </div>
                        )}
                        {workflowJsonForActions ? (
                            <div className="flex shrink-0 items-center">
                                <TooltipButton
                                    onClick={handleCopy}
                                    label={copied ? 'Copied workflow JSON' : 'Copy workflow JSON'}
                                    content={copied ? 'Copied workflow JSON' : 'Copy workflow JSON'}
                                    className={QUIET_ACTION}
                                >
                                    {copied ? (
                                        <Check aria-hidden="true" className="h-4 w-4 text-sage-500" />
                                    ) : (
                                        <Copy aria-hidden="true" className="h-4 w-4" />
                                    )}
                                </TooltipButton>
                                <TooltipButton
                                    onClick={handleDownload}
                                    label="Download workflow JSON"
                                    content="Download workflow JSON"
                                    className={QUIET_ACTION}
                                >
                                    <Download aria-hidden="true" className="h-4 w-4" />
                                </TooltipButton>
                                <span role="status" aria-live="polite" className="sr-only">
                                    {copied ? 'Copied workflow JSON' : ''}
                                </span>
                            </div>
                        ) : null}
                    </div>
                )}

                <WorkflowOutputAnchors
                    selectedOutputNodeIds={visibleSelectedOutputNodeIds}
                    rootSamplerNodeIds={visibleRootSamplerNodeIds}
                    outputAmbiguous={outputAmbiguous}
                    nodeById={nodeById}
                    onFocusNode={handleFollowConnection}
                />

                {workflowNodes.length > 0 &&
                    (graphSourceLabel ? (
                        <TooltipButton
                            label={`${graphSourceLabel}, ${countText}: what this list shows`}
                            content={graphSourceHint}
                            persistOnClick
                            className={`block max-w-full cursor-default truncate rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sage-500/50 ${COUNT_LINE}`}
                        >
                            {countLine}
                        </TooltipButton>
                    ) : (
                        <p className={COUNT_LINE}>{countLine}</p>
                    ))}
            </div>

            {/* Node List */}
            <div className="flex-1 overflow-y-auto custom-scrollbar px-6 pb-6">
                {showParserDiagnostics && (
                    <div className="mb-4">
                        <ComfyDiagnosticsPanel
                            key={image.id}
                            image={image}
                            chunks={image.originalChunks}
                            nodeById={nodeById}
                            onFocusNode={handleFollowConnection}
                        />
                    </div>
                )}
                {filteredNodes.length > 0 ? (
                    <div className="space-y-4">
                        {filteredNodeGroups.map((group) => (
                            <WorkflowNodeSection
                                key={group.path.length === 0 ? 'workflow-root' : `subgraph:${group.key}`}
                                path={group.path}
                                nodes={group.nodes}
                                connectionIndex={connectionIndex}
                                nodeById={nodeById}
                                selectedOutputNodeIdSet={selectedOutputNodeIdSet}
                                rootSamplerNodeIdSet={rootSamplerNodeIdSet}
                                outputAmbiguous={outputAmbiguous}
                                focusedNodeId={focusedConnection?.nodeId ?? null}
                                focusRequestId={focusedConnection?.requestId ?? null}
                                onFollowConnection={handleFollowConnection}
                            />
                        ))}
                    </div>
                ) : isReadingGraph ? (
                    isSlowGraph ? (
                        <p role="status" className="py-12 text-center text-xs text-gray-400">
                            Reading the node list…
                        </p>
                    ) : null
                ) : (
                    <div className="py-12 text-center border border-dashed border-gray-200 dark:border-white/5 rounded-xl mt-2">
                        {workflowNodes.length === 0 ? (
                            <>
                                <div className="max-w-md mx-auto px-4">
                                    <Workflow className="w-8 h-8 text-gray-300 dark:text-gray-600 mx-auto mb-2 opacity-50" />
                                    <p className="text-xs text-gray-400 mb-4 text-balance">
                                        {isLoading
                                            ? 'Reading workflow data from file headers...'
                                            : !workflowJsonForActions
                                              ? image.metadata.hasWorkflowHint === false
                                                  ? 'This image was generated without a recorded workflow.'
                                                  : 'No workflow data was found for this image in the database or file headers.'
                                              : image.metadata.tool === GeneratorTool.INVOKEAI
                                                ? "This InvokeAI workflow has a complex session structure that isn't fully visualizable yet, but you can still copy or download the JSON."
                                                : "This image contains raw workflow data that doesn't follow the standard node graph structure, but you can still copy or download the JSON."}
                                    </p>
                                    {workflowJsonForActions && (
                                        <div className="p-3 bg-gray-50 dark:bg-white/5 rounded-lg border border-gray-100 dark:border-white/5 text-left overflow-hidden">
                                            <div className="text-[10px] text-gray-400 font-mono uppercase mb-2">JSON Preview</div>
                                            <pre className="text-[10px] text-gray-500 dark:text-gray-400 line-clamp-6 font-mono break-all whitespace-pre-wrap">
                                                {workflowJsonForActions.substring(0, 1000)}...
                                            </pre>
                                        </div>
                                    )}
                                </div>
                            </>
                        ) : (
                            <p className="text-xs text-gray-400">No matching nodes found.</p>
                        )}
                    </div>
                )}
            </div>
            {/* The graph is portalled out of the sidebar but owned here, so the viewer's privacy gate unmounts it. */}
            {graphOpen && canvasReport && canOpenGraph
                ? createPortal(
                      <React.Suspense fallback={null}>
                          <WorkflowGraphView
                              report={canvasReport}
                              fileName={image.filename}
                              image={floatSource}
                              onClose={() => setGraphOpen(false)}
                          />
                      </React.Suspense>,
                      document.body
                  )
                : null}
        </div>
    );
};
