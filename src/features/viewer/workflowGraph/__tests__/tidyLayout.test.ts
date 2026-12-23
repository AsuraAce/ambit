import { describe, expect, it } from 'vitest';
import { buildGraphModel } from '../graphModel';
import { COLUMN_GAP, handleLayoutRequest, tidyLayout, type LayoutInput } from '../tidyLayout';
import { layoutInputFor, positionsFromLayout } from '../useTidyPositions';
import { canvasLink, canvasNode, level, port } from './canvasFixtures';

const chain: LayoutInput = {
    nodes: [
        { id: 'loader', width: 300, height: 100 },
        { id: 'sampler', width: 300, height: 260 },
        { id: 'decode', width: 200, height: 60 },
        { id: 'loose', width: 200, height: 60 },
    ],
    edges: [
        { from: 'loader', to: 'sampler' },
        { from: 'sampler', to: 'decode' },
        { from: 'decode', to: 'decode' },
        { from: 'decode', to: 'gone' },
    ],
};

/** Nodes of these heights, joined as the pairs say. */
const graphOf = (heights: Record<string, number>, pairs: [string, string][], width = 200): LayoutInput => ({
    nodes: Object.entries(heights).map(([id, height]) => ({ id, width, height })),
    edges: pairs.map(([from, to]) => ({ from, to })),
});

/** Several chains side by side with odd sizes, long wires between them and a node joined to nothing. */
const mixed = (): LayoutInput => {
    const heights: Record<string, number> = { loose: 340 };
    const pairs: [string, string][] = [];
    for (let chain = 0; chain < 6; chain++) {
        for (let step = 0; step < 7; step++) {
            heights[`${chain}-${step}`] = 40 + ((chain * 7 + step * 13) % 9) * 65;
            if (step > 0) pairs.push([`${chain}-${step - 1}`, `${chain}-${step}`]);
        }
        pairs.push([`${chain}-0`, `${(chain * 5 + 2) % 6}-5`]);
    }
    const input = graphOf(heights, pairs);
    // Fractional widths, as a file can hold: dagre's own sums then differ in the last digit within one rank.
    return { ...input, nodes: input.nodes.map((node, i) => ({ ...node, width: 120.7 + (i % 5) * 61.123456 + i / 7 })) };
};

/** The laid-out nodes of each column, top to bottom, left column first. */
const columnsIn = (input: LayoutInput) => {
    const laid = tidyLayout(input);
    const columns = new Map<number, { id: string; x: number; y: number; right: number; bottom: number }[]>();
    for (const node of input.nodes) {
        const { x, y } = laid[node.id];
        columns.set(x, [...(columns.get(x) ?? []), { id: node.id, x, y, right: x + node.width, bottom: y + node.height }]);
    }
    return [...columns.entries()].sort(([a], [b]) => a - b).map(([, column]) => column.sort((a, b) => a.y - b.y));
};

// The owner picked this look for #632: neat columns, stacked from one top line.
describe('the Tidy columns', () => {
    it('puts the nodes of a rank on one left edge, whatever their widths', () => {
        // Seven steps, so seven columns: a node off its column's edge would make an eighth.
        expect(columnsIn(mixed())).toHaveLength(7);
    });

    it('starts every column on the same top line', () => {
        expect(new Set(columnsIn(mixed()).map((column) => column[0].y))).toEqual(new Set([0]));
    });

    it('leaves the same gap under every node of a column', () => {
        const gaps = columnsIn(mixed()).flatMap((column) => column.slice(1).map((node, i) => node.y - column[i].bottom));
        expect(gaps.length).toBeGreaterThan(30);
        expect(new Set(gaps)).toEqual(new Set([COLUMN_GAP]));
    });

    it('overlaps no nodes, and keeps every wire running forward', () => {
        const input = mixed();
        const columns = columnsIn(input);
        columns.slice(1).forEach((column, i) => {
            expect(Math.max(...columns[i].map((node) => node.right))).toBeLessThan(column[0].x);
        });
        const laid = tidyLayout(input);
        for (const { from, to } of input.edges) expect(laid[from].x).toBeLessThan(laid[to].x);
    });

    it('gives a graph the same layout every time', () => {
        expect(tidyLayout(mixed())).toEqual(tidyLayout(mixed()));
    });

    it('lays out a loop, one wire of which has to run back', () => {
        const columns = columnsIn(
            graphOf({ a: 50, b: 50, c: 50 }, [
                ['a', 'b'],
                ['b', 'c'],
                ['c', 'a'],
            ])
        );
        expect(columns.map((column) => column.length)).toEqual([1, 1, 1]);
    });

    // Stacked from the top, dagre's own order can leave a chain's nodes far apart, with wires across the whole column.
    it('brings joined nodes level where dagre’s order would leave them far apart', () => {
        // Ten chains that start one column later each: the first columns hold the chains already begun.
        const heights: Record<string, number> = {};
        const pairs: [string, string][] = [];
        for (let chain = 0; chain < 10; chain++) {
            for (let step = 0; step <= chain; step++) {
                heights[`${chain}-${step}`] = 100;
                if (step > 0) pairs.push([`${chain}-${step - 1}`, `${chain}-${step}`]);
            }
            pairs.push([`${chain}-${chain}`, 'end']);
        }
        heights.end = 100;
        const input = graphOf(heights, pairs);
        const laid = tidyLayout(input);
        const inChains = input.edges.filter(({ to }) => to !== 'end');
        const level = inChains.filter(({ from, to }) => laid[from].y === laid[to].y);
        // In dagre's order none of them runs level.
        expect(level.length).toBeGreaterThan(inChains.length / 2);
    });
});

describe('layout worker contract', () => {
    it('answers with the request id and a position for every node', () => {
        const response = handleLayoutRequest({ requestId: 7, input: chain });
        expect(response.requestId).toBe(7);
        if ('error' in response) throw new Error('layout failed');
        expect(Object.keys(response.positions).sort()).toEqual(['decode', 'loader', 'loose', 'sampler']);
    });

    it('lays the graph out left to right, so each wire runs forward', () => {
        const response = handleLayoutRequest({ requestId: 1, input: chain });
        if ('error' in response) throw new Error('layout failed');
        const { loader, sampler, decode } = response.positions;
        expect(loader.x + 300).toBeLessThan(sampler.x);
        expect(sampler.x + 300).toBeLessThan(decode.x);
    });

    it('reports a failure without echoing anything from the request', () => {
        const response = handleLayoutRequest({ requestId: 3, input: { nodes: null, edges: [] } as unknown as LayoutInput });
        expect(response).toEqual({ requestId: 3, error: 'layout_failed' });
    });

    // The worker gets sizes and connections only: no titles, settings or prompts leave the view.
    it('sends the worker ids, sizes and connections only', () => {
        const model = buildGraphModel(
            level(
                [
                    canvasNode('a', {
                        title: 'secret title',
                        outputs: [port(0, 'LATENT')],
                        widgets: [{ name: 'text', value: 'secret prompt', isLongText: true }],
                    }),
                    canvasNode('b', { inputs: [port(0, 'LATENT')] }),
                ],
                [canvasLink('a', 0, 'b', 0)]
            )
        );
        const input = layoutInputFor(model);
        expect(JSON.stringify(input)).not.toContain('secret');
        expect(Object.keys(input.nodes[0]).sort()).toEqual(['height', 'id', 'width']);
        // Not even the file's ids: the worker sees indexes.
        expect(input.nodes.map((node) => node.id)).toEqual(['0', '1']);
        expect(input.edges).toEqual([{ from: '0', to: '1' }]);
    });

    // Node ids come from the file. Ones that name object built-ins must still lay out, each in its own place.
    it('lays out nodes whose ids name object built-ins', () => {
        const ids = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
        const model = buildGraphModel(
            level(
                ids.map((id) => canvasNode(id, { inputs: [port(0, 'LATENT')], outputs: [port(0, 'LATENT')] })),
                [canvasLink('__proto__', 0, 'constructor', 0), canvasLink('constructor', 0, 'toString', 0)]
            )
        );
        const response = handleLayoutRequest({ requestId: 1, input: layoutInputFor(model) });
        if ('error' in response) throw new Error('layout failed');
        const positions = positionsFromLayout(model, response.positions);
        expect([...positions.keys()].sort()).toEqual([...ids].sort());
        const proto = positions.get('__proto__');
        const ctor = positions.get('constructor');
        if (!proto || !ctor) throw new Error('missing position');
        expect(proto.x).toBeLessThan(ctor.x);
    });
});
