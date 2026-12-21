import * as React from 'react';
import { Check, ChevronDown, Copy, Download, List, Maximize2, Network, Pin } from 'lucide-react';
import { TooltipButton } from '../../components/ui/InfoTooltip';
import { groupColour } from '../../features/viewer/workflowGraph/groupColour';
import type { LabFile } from './sample';
import { Anchors, BranchToggle, CountLine, FileActions, type HeaderProps, NO_GRAPH, SearchField, useCopied } from './parts';

const RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sage-500/50';
const SPRING = 'cubic-bezier(0.34, 1.56, 0.64, 1)';
const OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

/** A · Two views: List and Graph are equals on one switch; the pin says which one the tab opens with. */
export const SwitchHeader: React.FC<HeaderProps> = ({ file, tab, startsInGraph, onStartsInGraph, onOpenGraph, graphOpen }) => {
    const views = [
        { id: 'list', label: 'List', Icon: List, pinned: !startsInGraph, on: !graphOpen },
        { id: 'graph', label: 'Graph', Icon: Network, pinned: startsInGraph, on: graphOpen },
    ];
    const off = !file.report;
    return (
        <div className="shrink-0 space-y-3 px-6 pb-3 pt-5">
            <div className="flex items-center gap-2">
                <div
                    role="group"
                    aria-label="Workflow view"
                    className="relative grid flex-1 grid-cols-2 rounded-lg border border-gray-200 bg-gray-100 p-[3px] dark:border-white/10 dark:bg-black/40"
                >
                    <span
                        aria-hidden="true"
                        className="absolute bottom-[3px] left-[3px] top-[3px] w-[calc(50%-3px)] rounded-md border border-sage-500/40 bg-white shadow-sm transition-transform duration-300 motion-reduce:transition-none dark:bg-zinc-800"
                        style={{ transform: graphOpen ? 'translateX(100%)' : 'none', transitionTimingFunction: SPRING }}
                    />
                    {views.map(({ id, label, Icon, pinned, on }) => {
                        const blocked = id === 'graph' && off;
                        return (
                            <div key={id} className="group/view relative flex">
                                <TooltipButton
                                    label={label}
                                    content={
                                        blocked
                                            ? NO_GRAPH
                                            : id === 'graph'
                                              ? 'See the whole workflow as a node graph'
                                              : 'Read the nodes as a list'
                                    }
                                    aria-pressed={on}
                                    aria-disabled={blocked || undefined}
                                    onClick={() => id === 'graph' && !blocked && onOpenGraph()}
                                    className={`flex h-8 flex-1 items-center justify-center gap-2 rounded-md text-xs font-bold transition-colors ${RING} ${
                                        blocked
                                            ? 'cursor-not-allowed text-gray-300 dark:text-zinc-600'
                                            : on
                                              ? 'text-gray-900 dark:text-zinc-50'
                                              : 'text-gray-500 hover:text-gray-800 dark:text-zinc-400 dark:hover:text-zinc-100'
                                    }`}
                                >
                                    <Icon aria-hidden="true" className="h-3.5 w-3.5" />
                                    {label}
                                </TooltipButton>
                                {!blocked && (
                                    <TooltipButton
                                        label={`Open this tab with ${label}`}
                                        content={
                                            pinned
                                                ? `The Workflow tab opens with ${label}`
                                                : `Pin ${label}: the Workflow tab opens with it from now on`
                                        }
                                        aria-pressed={pinned}
                                        onClick={() => onStartsInGraph(id === 'graph')}
                                        className={`absolute right-1 top-1 inline-flex h-6 w-6 items-center justify-center rounded transition-opacity ${RING} ${
                                            pinned
                                                ? 'text-sage-600 dark:text-sage-300'
                                                : 'text-gray-400 opacity-0 hover:text-gray-700 focus-visible:opacity-100 group-hover/view:opacity-100 dark:hover:text-zinc-200'
                                        }`}
                                    >
                                        <Pin aria-hidden="true" className={`h-3 w-3 ${pinned ? 'fill-current' : ''}`} />
                                    </TooltipButton>
                                )}
                            </div>
                        );
                    })}
                </div>
                <FileActions />
            </div>
            <div className="flex items-center">
                <SearchField tab={tab}>
                    <BranchToggle file={file} tab={tab} />
                </SearchField>
            </div>
            <Anchors file={file} tab={tab} />
            <CountLine file={file} tab={tab} />
        </div>
    );
};

/** The workflow drawn small, from the same positions the graph uses. */
const GraphPicture: React.FC<{ file: LabFile }> = ({ file }) => {
    const report = file.report;
    const drawing = React.useMemo(() => {
        const places = [...file.places.values()];
        const x0 = Math.min(...places.map((p) => p.x)) - 40;
        const y0 = Math.min(...places.map((p) => p.y)) - 90;
        const x1 = Math.max(...places.map((p) => p.x + p.w)) + 40;
        const y1 = Math.max(...places.map((p) => p.y + p.h)) + 40;
        return { box: `${x0} ${y0} ${x1 - x0} ${y1 - y0}`, unit: Math.max((x1 - x0) / 372, (y1 - y0) / 120) };
    }, [file]);
    if (!report) return null;
    return (
        <svg viewBox={drawing.box} preserveAspectRatio="xMidYMid meet" aria-hidden="true" className="h-full w-full">
            {report.root.groups.map((group) => (
                <rect
                    key={`${group.title}:${group.pos.x}`}
                    x={group.pos.x}
                    y={group.pos.y}
                    width={group.size.width}
                    height={group.size.height}
                    rx={drawing.unit * 3}
                    style={{ fill: groupColour(group.color, 'quiet'), opacity: 0.2 }}
                />
            ))}
            {report.root.links.map((link, index) => {
                const from = file.places.get(link.fromNode);
                const to = file.places.get(link.toNode);
                if (!from || !to) return null;
                const [ax, ay, bx, by] = [from.x + from.w, from.y + from.h / 2, to.x, to.y + to.h / 2];
                const bend = Math.max(60, Math.abs(bx - ax) / 2);
                return (
                    <path
                        key={index}
                        d={`M${ax} ${ay}C${ax + bend} ${ay} ${bx - bend} ${by} ${bx} ${by}`}
                        style={{ stroke: 'var(--graph-line-top)', strokeWidth: drawing.unit * 0.8, fill: 'none' }}
                    />
                );
            })}
            {report.root.nodes.map((node) => {
                const place = file.places.get(node.id);
                if (!place) return null;
                const made = file.branchIds.has(node.id);
                return (
                    <rect
                        key={node.id}
                        x={place.x}
                        y={place.y}
                        width={place.w}
                        height={place.h}
                        rx={drawing.unit * 2}
                        style={{
                            fill: file.outputIds.includes(node.id)
                                ? 'var(--graph-sage)'
                                : made
                                  ? 'var(--graph-hint)'
                                  : 'var(--graph-map-node)',
                            opacity: node.mode === 'active' ? 1 : 0.5,
                        }}
                    />
                );
            })}
        </svg>
    );
};

/** B · The graph on show: a small live picture of the workflow is the way in, so nothing has to be remembered. */
export const PictureHeader: React.FC<HeaderProps> = ({ file, tab, onOpenGraph }) => (
    <div className="shrink-0 space-y-3 px-6 pb-3 pt-5">
        {file.report ? (
            <button
                key={file.key}
                type="button"
                aria-label="Open the workflow graph"
                onClick={onOpenGraph}
                className={`lab-picture group relative block h-[148px] w-full overflow-hidden rounded-xl border border-gray-300 text-left transition-colors hover:border-sage-500/70 dark:border-white/10 ${RING}`}
                style={{ background: 'var(--graph-canvas)' }}
            >
                <span
                    className="absolute inset-x-3 bottom-8 top-2.5 transition-transform duration-500 group-hover:scale-[1.05] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
                    style={{ transitionTimingFunction: OUT }}
                >
                    <GraphPicture file={file} />
                </span>
                <span className="absolute inset-x-0 bottom-0 flex h-8 items-center justify-between px-3 text-[11px] text-zinc-400">
                    <span className="tabular-nums">
                        {file.savedCount} nodes{file.groupCount > 0 ? ` · ${file.groupCount} groups` : ' · laid out by Ambit'}
                    </span>
                    <span className="flex items-center gap-1.5 font-bold text-sage-300">
                        Open graph
                        <Maximize2 aria-hidden="true" className="h-3 w-3" />
                    </span>
                </span>
            </button>
        ) : null}
        <div className="flex items-center gap-1">
            <SearchField tab={tab}>
                <BranchToggle file={file} tab={tab} />
            </SearchField>
            <FileActions />
        </div>
        <Anchors file={file} tab={tab} />
        <CountLine file={file} tab={tab} />
    </div>
);

/** C · One line: search and a clear Graph button; everything rare lives in the button's menu. */
export const OneLineHeader: React.FC<HeaderProps> = ({ file, tab, startsInGraph, onStartsInGraph, onOpenGraph }) => {
    const [open, setOpen] = React.useState(false);
    const [copied, copy] = useCopied();
    const box = React.useRef<HTMLDivElement>(null);
    const off = !file.report;
    React.useEffect(() => {
        if (!open) return;
        const press = (event: PointerEvent) => !box.current?.contains(event.target as Node) && setOpen(false);
        const key = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false);
        document.addEventListener('pointerdown', press);
        document.addEventListener('keydown', key);
        return () => {
            document.removeEventListener('pointerdown', press);
            document.removeEventListener('keydown', key);
        };
    }, [open]);
    const row = `flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-xs text-gray-700 transition-colors hover:bg-gray-100 dark:text-zinc-200 dark:hover:bg-white/10 ${RING}`;
    return (
        <div className="shrink-0 space-y-3 px-6 pb-3 pt-5">
            <div ref={box} className="relative flex items-center gap-2">
                <SearchField tab={tab}>
                    <BranchToggle file={file} tab={tab} />
                </SearchField>
                <div className="flex shrink-0">
                    <TooltipButton
                        label="Open the workflow graph"
                        content={off ? NO_GRAPH : 'See the whole workflow as a node graph'}
                        aria-disabled={off || undefined}
                        onClick={() => !off && onOpenGraph()}
                        className={`inline-flex h-9 items-center gap-1.5 rounded-l-lg px-3 text-xs font-bold transition-colors ${RING} ${
                            off
                                ? 'cursor-not-allowed bg-gray-100 text-gray-400 dark:bg-white/5 dark:text-zinc-600'
                                : 'bg-sage-600 text-white hover:bg-sage-500'
                        }`}
                    >
                        <Network aria-hidden="true" className="h-3.5 w-3.5" />
                        Graph
                    </TooltipButton>
                    <button
                        type="button"
                        aria-label="More workflow actions"
                        aria-expanded={open}
                        onClick={() => setOpen(!open)}
                        className={`inline-flex h-9 w-7 items-center justify-center rounded-r-lg border-l transition-colors ${RING} ${
                            off
                                ? 'border-white/5 bg-gray-100 text-gray-500 dark:bg-white/5 dark:text-zinc-400'
                                : 'border-black/20 bg-sage-600 text-white hover:bg-sage-500'
                        }`}
                    >
                        <ChevronDown
                            aria-hidden="true"
                            className={`h-3.5 w-3.5 transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
                        />
                    </button>
                </div>
                {open && (
                    <div className="lab-menu absolute right-0 top-full z-20 mt-2 w-64 rounded-xl border border-gray-200 bg-white/95 p-1.5 shadow-2xl backdrop-blur-xl dark:border-white/10 dark:bg-zinc-900/90">
                        {!off && (
                            <>
                                <button
                                    type="button"
                                    role="switch"
                                    aria-checked={startsInGraph}
                                    onClick={() => onStartsInGraph(!startsInGraph)}
                                    className={row}
                                >
                                    <span className="min-w-0 flex-1">
                                        <span className="block font-semibold">Go straight to the graph</span>
                                        <span className="block text-[11px] text-gray-500 dark:text-zinc-400">
                                            When you open the Workflow tab
                                        </span>
                                    </span>
                                    <span
                                        className={`relative h-[18px] w-8 shrink-0 rounded-full transition-colors ${startsInGraph ? 'bg-sage-600' : 'bg-gray-300 dark:bg-zinc-700'}`}
                                    >
                                        <span
                                            className={`absolute left-[2px] top-[2px] h-[14px] w-[14px] rounded-full bg-white transition-transform duration-200 ${startsInGraph ? 'translate-x-[14px]' : ''}`}
                                        />
                                    </span>
                                </button>
                                <div className="mx-2 my-1 h-px bg-gray-200 dark:bg-white/10" />
                            </>
                        )}
                        <button type="button" onClick={copy} className={row}>
                            {copied ? <Check className="h-3.5 w-3.5 text-sage-500" /> : <Copy className="h-3.5 w-3.5 text-gray-400" />}
                            {copied ? 'Copied' : 'Copy workflow JSON'}
                        </button>
                        <button type="button" onClick={() => setOpen(false)} className={row}>
                            <Download className="h-3.5 w-3.5 text-gray-400" />
                            Download workflow JSON
                        </button>
                    </div>
                )}
            </div>
            <Anchors file={file} tab={tab} />
            <CountLine file={file} tab={tab} />
        </div>
    );
};
