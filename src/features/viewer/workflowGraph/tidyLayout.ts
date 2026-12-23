import dagre from '@dagrejs/dagre';

/** What the layout worker receives: sizes and connections only, never node text. */
export interface LayoutInput {
    nodes: { id: string; width: number; height: number }[];
    edges: { from: string; to: string }[];
}

export type LayoutRequest = { requestId: number; input: LayoutInput };
export type LayoutResponse =
    { requestId: number; positions: Record<string, { x: number; y: number }> } | { requestId: number; error: 'layout_failed' };

/** The nodes of one rank, top to bottom. */
type Column = LayoutInput['nodes'];

/** The space between the nodes of a column. */
export const COLUMN_GAP = 36;
const REORDER_SWEEPS = 8;
/** A new order must shorten the wires' rises and falls by at least this share, or dagre's order stays. */
const REORDER_GAIN = 0.25;

/** Each node's top when every column starts at 0 and its nodes sit one even gap apart. */
const stackColumns = (columns: readonly Column[]): Map<string, number> => {
    const tops = new Map<string, number>();
    for (const column of columns) {
        let y = 0;
        for (const node of column) {
            tops.set(node.id, y);
            y += node.height + COLUMN_GAP;
        }
    }
    return tops;
};

/**
 * dagre orders a column for heights of its own choosing. Stacked from one top line, that order can leave joined nodes
 * far apart and their wires crossing, most of all in a large graph. This sorts each column by where its nodes'
 * neighbours sit, sweeping right and then left, and keeps the order whose wires rise and fall least. A small gain does
 * not reliably mean fewer crossings, so without a clear one dagre's order stays. The sort is stable and nothing is
 * random: a graph always gets the same layout.
 */
const orderColumns = (columns: Column[], edges: LayoutInput['edges']): Column[] => {
    const columnOf = new Map(columns.flatMap((column, index) => column.map((node) => [node.id, index] as const)));
    const before = new Map<string, string[]>();
    const after = new Map<string, string[]>();
    const add = (side: Map<string, string[]>, id: string, neighbour: string) => {
        const neighbours = side.get(id);
        if (neighbours) neighbours.push(neighbour);
        else side.set(id, [neighbour]);
    };
    for (const { from, to } of edges) {
        // In a loop, one wire runs backwards: its target is the node on the left.
        const [left, right] = (columnOf.get(from) ?? 0) < (columnOf.get(to) ?? 0) ? [from, to] : [to, from];
        add(after, left, right);
        add(before, right, left);
    }

    const tops = stackColumns(columns);
    const topOf = (id: string) => tops.get(id) ?? 0;
    const totalRise = () => edges.reduce((sum, { from, to }) => sum + Math.abs(topOf(from) - topOf(to)), 0);
    /**
     * Level with the average of its neighbours on that side. With none there a node stays where it is, just behind one
     * that wants the same place, so a chain passing through keeps its line. A node with no wires at all goes last.
     */
    const wishedTop = (id: string, side: Map<string, string[]>): number => {
        const neighbours = side.get(id);
        if (neighbours) return neighbours.reduce((sum, neighbour) => sum + topOf(neighbour), 0) / neighbours.length;
        return before.has(id) || after.has(id) ? topOf(id) + 0.5 : Number.MAX_VALUE;
    };

    let best = columns;
    let limit = totalRise() * (1 - REORDER_GAIN);
    const current = [...columns];
    for (let sweep = 0; sweep < REORDER_SWEEPS; sweep++) {
        const rightwards = sweep % 2 === 0;
        for (let step = 0; step < current.length; step++) {
            const index = rightwards ? step : current.length - 1 - step;
            const wishes = new Map(current[index].map((node) => [node.id, wishedTop(node.id, rightwards ? before : after)]));
            current[index] = [...current[index]].sort((a, b) => (wishes.get(a.id) ?? 0) - (wishes.get(b.id) ?? 0));
            for (const [id, top] of stackColumns([current[index]])) tops.set(id, top);
        }
        const rise = totalRise();
        if (rise < limit) {
            limit = rise;
            best = [...current];
        }
    }
    return best;
};

/**
 * Left-to-right ranks, as a ComfyUI graph reads. Each rank is a column: its nodes share one left edge and sit one even
 * gap apart, and every column starts on the same top line. Returns each node's top-left corner.
 */
export const tidyLayout = (input: LayoutInput): Record<string, { x: number; y: number }> => {
    const graph = new dagre.graphlib.Graph({ multigraph: false });
    // In a left-to-right graph the "top" of a rank is its left edge.
    graph.setGraph({ rankdir: 'LR', nodesep: COLUMN_GAP, ranksep: 90, marginx: 0, marginy: 0, rankalign: 'top' });
    graph.setDefaultEdgeLabel(() => ({}));
    const ids = new Set<string>();
    for (const node of input.nodes) {
        ids.add(node.id);
        graph.setNode(node.id, { width: node.width, height: node.height });
    }
    const edges = input.edges.filter((edge) => edge.from !== edge.to && ids.has(edge.from) && ids.has(edge.to));
    for (const edge of edges) graph.setEdge(edge.from, edge.to);
    dagre.layout(graph);

    const laid = (id: string) => graph.node(id) as { x: number; rank: number; order: number };
    const byRank = new Map<number, Column>();
    for (const node of input.nodes) {
        const { rank } = laid(node.id);
        const column = byRank.get(rank);
        if (column) column.push(node);
        else byRank.set(rank, [node]);
    }
    const columns = [...byRank.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, column]) => column.sort((a, b) => laid(a.id).order - laid(b.id).order));

    const ordered = orderColumns(columns, edges);
    const tops = stackColumns(ordered);
    const positions: Record<string, { x: number; y: number }> = {};
    for (const column of ordered) {
        // One left edge per column: worked out node by node, rounding could put two of them a pixel apart.
        const left = Math.round(Math.min(...column.map((node) => laid(node.id).x - node.width / 2)));
        for (const node of column) positions[node.id] = { x: left, y: Math.round(tops.get(node.id) ?? 0) };
    }
    return positions;
};

/** The worker's whole contract, kept here so it is testable without a Worker. Failures carry no node text. */
export const handleLayoutRequest = (request: LayoutRequest): LayoutResponse => {
    try {
        return { requestId: request.requestId, positions: tidyLayout(request.input) };
    } catch {
        return { requestId: request.requestId, error: 'layout_failed' };
    }
};
