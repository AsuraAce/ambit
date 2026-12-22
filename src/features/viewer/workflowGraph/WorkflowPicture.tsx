import * as React from 'react';
import { Maximize2 } from 'lucide-react';
import type { WorkflowCanvasReport } from '../../../bindings';
import { boundsOf, endpoint, nodeHeight, sceneFor } from './geometry';
import { buildGraphModel, hasSavedPositions, savedPositions } from './graphModel';
import { groupColour } from './groupColour';
import { createLayoutWorker, useTidyPositions } from './useTidyPositions';

/** The drawing in backing pixels: twice its size in the sidebar, so it stays sharp on a 2x screen. */
const PICTURE_W = 744;
const PICTURE_H = 212;
const NONE: ReadonlySet<string> = new Set();

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

interface DrawingProps {
    report: WorkflowCanvasReport;
    makeWorker: () => Worker;
    /** Called when Ambit could not lay the workflow out, so there is nothing to draw. */
    onFailed: (report: WorkflowCanvasReport) => void;
}

/** The whole top level drawn once on a canvas: a workflow can hold thousands of nodes, too many for elements. */
const Drawing: React.FC<DrawingProps> = ({ report, makeWorker, onFailed }) => {
    const canvasRef = React.useRef<HTMLCanvasElement>(null);
    // Without the groups' members: this runs unasked on any file the user rests on, and the picture has no use for them.
    const model = React.useMemo(() => buildGraphModel(report.root, undefined, false), [report]);
    const saved = React.useMemo(() => (hasSavedPositions(model) ? savedPositions(model) : null), [model]);
    const tidy = useTidyPositions(model, saved === null && model.nodes.length > 0, makeWorker);
    const positions = saved ?? tidy.positions;
    const failed = tidy.status === 'failed';
    React.useEffect(() => {
        if (failed) onFailed(report);
    }, [failed, onFailed, report]);

    React.useLayoutEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        // jsdom has no 2D canvas; the tests' stub has no drawing calls.
        if (!canvas || !ctx || typeof ctx.fillRect !== 'function') return;
        ctx.clearRect(0, 0, PICTURE_W, PICTURE_H);
        if (!positions) return;
        const scene = sceneFor(model, saved ? 'saved' : 'tidy', NONE);
        const bounds = boundsOf(model, positions, NONE, NONE, scene);
        if (!bounds) return;

        const styles = getComputedStyle(canvas);
        const resolve = (colour: string) => {
            const token = /^var\((--[\w-]+)\)$/.exec(colour)?.[1];
            return token ? styles.getPropertyValue(token).trim() : colour;
        };
        const k = Math.min(PICTURE_W / Math.max(bounds.w, 1), PICTURE_H / Math.max(bounds.h, 1), 1);
        const x = (world: number) => (PICTURE_W - bounds.w * k) / 2 + (world - bounds.x) * k;
        const y = (world: number) => (PICTURE_H - bounds.h * k) / 2 + (world - bounds.y) * k;

        ctx.globalAlpha = 0.2;
        for (const group of model.groups) {
            if (scene.hiddenGroups.has(group.key)) continue;
            ctx.fillStyle = resolve(groupColour(group.color, 'quiet'));
            ctx.fillRect(x(group.x), y(group.y), group.w * k, group.h * k);
        }

        ctx.globalAlpha = 1;
        ctx.strokeStyle = resolve('var(--graph-line-top)');
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        for (const link of model.links) {
            const [from, to] = [model.byId.get(link.from), model.byId.get(link.to)];
            const [fromAt, toAt] = [positions.get(link.from), positions.get(link.to)];
            if (!from || !to || !fromAt || !toAt) continue;
            const a = endpoint(from, fromAt, 'out', link.fromSlot, false, undefined);
            const b = endpoint(to, toAt, 'in', link.toSlot, false, undefined);
            const bend = Math.max(36, Math.abs(b.x - a.x) / 2);
            ctx.moveTo(x(a.x), y(a.y));
            ctx.bezierCurveTo(x(a.x + bend), y(a.y), x(b.x - bend), y(b.y), x(b.x), y(b.y));
        }
        ctx.stroke();

        // A path starts at the top level, so its first id is the node drawn here, also for one inside a subgraph.
        const outputs = new Set(report.selectedOutputPaths.map((path) => path[0]));
        const branch = new Set(report.selectedBranchPaths.map((path) => path[0]));
        const colours = {
            output: resolve('var(--graph-sage)'),
            branch: resolve('var(--graph-hint)'),
            plain: resolve('var(--graph-map-node)'),
        };
        for (const node of model.nodes) {
            const at = positions.get(node.id);
            if (!at) continue;
            ctx.globalAlpha = node.mode === 'active' ? 1 : 0.5;
            ctx.fillStyle = outputs.has(node.id) ? colours.output : branch.has(node.id) ? colours.branch : colours.plain;
            ctx.fillRect(x(at.x), y(at.y), Math.max(3, node.width * k), Math.max(2, nodeHeight(node, false) * k));
        }
        ctx.globalAlpha = 1;
    }, [model, positions, report, saved]);

    return (
        <canvas
            ref={canvasRef}
            width={PICTURE_W}
            height={PICTURE_H}
            aria-hidden="true"
            data-testid="workflow-picture"
            // An animation, not a transition: a saved layout has its positions on the first render, so nothing would change.
            className={`h-full w-full object-contain ${positions ? 'animate-in fade-in duration-300 motion-reduce:animate-none' : 'opacity-0'}`}
        />
    );
};

interface WorkflowPictureProps {
    /** Null while the workflow is still being read: the frame keeps its size, so the list below does not move. */
    report: WorkflowCanvasReport | null;
    /** False until there is a workflow to open. */
    canOpen: boolean;
    onOpen: () => void;
    buttonRef?: React.Ref<HTMLButtonElement>;
    /** Replaced in tests. */
    makeLayoutWorker?: () => Worker;
}

/** The workflow drawn small, as the way into the graph. */
export const WorkflowPicture: React.FC<WorkflowPictureProps> = ({
    report,
    canOpen,
    onOpen,
    buttonRef,
    makeLayoutWorker = createLayoutWorker,
}) => {
    const [failedReport, setFailedReport] = React.useState<WorkflowCanvasReport | null>(null);
    const details = !report
        ? 'Reading the workflow…'
        : [
              plural(report.root.nodes.length, 'node'),
              report.root.groups.length > 0 ? plural(report.root.groups.length, 'group') : null,
              failedReport === report ? 'no picture' : report.hasSavedLayout ? null : 'laid out by Ambit',
              report.truncated ? 'partly shown' : null,
          ]
              .filter(Boolean)
              .join(' · ');
    return (
        <button
            ref={buttonRef}
            type="button"
            aria-label="Open graph"
            aria-describedby="workflow-picture-details"
            aria-disabled={canOpen ? undefined : true}
            // The image viewer closes on Space, also from a focused button.
            onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
            }}
            onClick={() => canOpen && onOpen()}
            className={`group relative block h-[148px] w-full overflow-hidden rounded-xl border border-gray-300 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sage-500/50 dark:border-white/10 ${
                canOpen ? 'cursor-pointer hover:border-sage-500/70 dark:hover:border-sage-500/70' : 'cursor-default'
            }`}
            style={{ background: 'var(--graph-canvas)' }}
        >
            <span className="absolute inset-x-3 bottom-8 top-2.5 transition-transform duration-500 ease-out group-hover:scale-[1.05] motion-reduce:transition-none motion-reduce:group-hover:scale-100">
                {report && <Drawing report={report} makeWorker={makeLayoutWorker} onFailed={setFailedReport} />}
            </span>
            <span className="absolute inset-x-0 bottom-0 flex h-8 items-center justify-between gap-3 px-3 text-[11px] text-zinc-400">
                <span id="workflow-picture-details" className="truncate tabular-nums">
                    {details}
                </span>
                {canOpen && (
                    <span className="flex shrink-0 items-center gap-1.5 font-bold text-sage-300">
                        Open graph
                        <Maximize2 aria-hidden="true" className="h-3 w-3" />
                    </span>
                )}
            </span>
        </button>
    );
};
