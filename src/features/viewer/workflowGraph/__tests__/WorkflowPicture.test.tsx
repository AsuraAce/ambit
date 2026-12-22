import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowCanvasReport } from '../../../../bindings';
import type { LayoutRequest } from '../tidyLayout';
import { WorkflowPicture } from '../WorkflowPicture';
import { canvasGroup, canvasLink, canvasNode, level, report } from './canvasFixtures';

/** What the picture painted: each filled box with its colour, and how many wires. */
const painted: { boxes: { colour: string; x: number; w: number }[]; wires: number } = { boxes: [], wires: 0 };

beforeEach(() => {
    painted.boxes = [];
    painted.wires = 0;
    const context = {
        fillStyle: '',
        clearRect: () => {
            painted.boxes = [];
            painted.wires = 0;
        },
        fillRect(x: number, _y: number, w: number) {
            painted.boxes.push({ colour: this.fillStyle, x, w });
        },
        beginPath: () => {},
        moveTo: () => {},
        bezierCurveTo: () => {
            painted.wires += 1;
        },
        stroke: () => {},
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as null);
    // jsdom loads no stylesheet: a token stands for itself, so a test can name the colour it expects.
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ getPropertyValue: (name: string) => name } as CSSStyleDeclaration);
});
afterEach(() => {
    vi.restoreAllMocks();
});

/** A layout worker that answers at once: nodes in a row, or an error. */
const layoutWorker = (fails = false) => {
    const worker = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        onerror: null,
        terminate: () => {},
        postMessage: ({ requestId, input }: LayoutRequest) =>
            queueMicrotask(() =>
                worker.onmessage?.({
                    data: fails
                        ? { requestId, error: 'no layout' }
                        : { requestId, positions: Object.fromEntries(input.nodes.map((node, i) => [node.id, { x: i * 300, y: 0 }])) },
                })
            ),
    };
    return worker as unknown as Worker;
};

const show = (shown: WorkflowCanvasReport | null, canOpen = true, fails = false) => {
    const onOpen = vi.fn();
    const makeWorker = () => layoutWorker(fails);
    render(<WorkflowPicture report={shown} canOpen={canOpen} onOpen={onOpen} makeLayoutWorker={makeWorker} />);
    return { onOpen, button: screen.getByRole('button', { name: 'Open graph' }) };
};
const at = (x: number) => ({ pos: { x, y: 30 } });

describe('WorkflowPicture', () => {
    it('draws the groups, the wires and every node where the file saved it, with the output standing out', () => {
        const root = level(
            [canvasNode('a', at(0)), canvasNode('b', at(400)), canvasNode('c', at(800))],
            [canvasLink('a', 0, 'b', 0), canvasLink('b', 0, 'c', 0)],
            [canvasGroup('Group', -20, -20, 300, 300)]
        );
        const { button } = show(report(root, { selectedOutputPaths: [['c']], selectedBranchPaths: [['b']] }));

        const nodes = painted.boxes.slice(1);
        expect(painted.boxes).toHaveLength(4);
        expect(nodes.map((box) => box.colour)).toEqual(['--graph-map-node', '--graph-hint', '--graph-sage']);
        expect(nodes[0].x).toBeLessThan(nodes[1].x);
        expect(nodes[1].x).toBeLessThan(nodes[2].x);
        expect(painted.wires).toBe(2);
        expect(button.textContent).toContain('3 nodes · 1 group');
    });

    it('says when Ambit laid the workflow out, and when only part of it is read', async () => {
        const unplaced = level([canvasNode('a', { pos: null }), canvasNode('b', { pos: null })]);
        const { button } = show(report(unplaced, { hasSavedLayout: false, truncated: true }));
        expect(button.textContent).toContain('2 nodes · laid out by Ambit · partly shown');
        await vi.waitFor(() => expect(painted.boxes).toHaveLength(2));
    });

    // An empty frame that claims a layout looks like a bug in the file.
    it('says that there is no picture when the layout fails, and still opens the graph', async () => {
        const { button, onOpen } = show(report(level([canvasNode('a', { pos: null })]), { hasSavedLayout: false }), true, true);
        await vi.waitFor(() => expect(button.textContent).toContain('1 node · no picture'));
        expect(button.textContent).not.toContain('laid out by Ambit');
        fireEvent.click(button);
        expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it('opens nothing while there is no workflow yet', () => {
        const { button, onOpen } = show(null, false);
        fireEvent.click(button);
        expect(onOpen).not.toHaveBeenCalled();
        expect(button.classList).not.toContain('cursor-pointer');
    });

    // A saved layout is ready on the first render, where a CSS transition has nothing to change from.
    it('fades a saved layout in from its first render, and shows the hand cursor once it can open', () => {
        const { button } = show(report(level([canvasNode('a', at(0))])));
        const picture = screen.getByTestId('workflow-picture');
        for (const name of ['animate-in', 'fade-in', 'motion-reduce:animate-none']) expect(picture.classList).toContain(name);
        expect(button.classList).toContain('cursor-pointer');
    });

    it('keeps the picture hidden until Ambit has laid the workflow out, then fades it in', async () => {
        show(report(level([canvasNode('a', { pos: null })]), { hasSavedLayout: false }));
        const picture = screen.getByTestId('workflow-picture');
        expect(picture.classList).toContain('opacity-0');
        expect(picture.classList).not.toContain('animate-in');
        await vi.waitFor(() => expect(picture.classList).toContain('animate-in'));
        expect(picture.classList).not.toContain('opacity-0');
    });

    // The image viewer listens on the window and closes on Space: the picture has to keep its own activation keys.
    it('keeps Enter and Space from the viewer, and lets its other shortcuts through', () => {
        const { button } = show(report(level([canvasNode('a')])));
        const seen: string[] = [];
        const listen = (event: KeyboardEvent) => seen.push(event.key);
        window.addEventListener('keydown', listen);
        for (const key of ['Enter', ' ', 'ArrowRight', 'Escape']) fireEvent.keyDown(button, { key });
        window.removeEventListener('keydown', listen);
        expect(seen).toEqual(['ArrowRight', 'Escape']);
    });

    // Finding each group's nodes costs groups × nodes. The picture draws unasked, so a crafted file must not stall it.
    it('does not work out which nodes each group holds', () => {
        const root = level([canvasNode('a')], [], [canvasGroup('Group', -20, -20, 300, 300)]);
        const filter = vi.spyOn(Array.prototype, 'filter');
        show(report(root));
        const overNodes = filter.mock.contexts.filter((list) => (list as { id?: string }[])[0]?.id === 'a');
        filter.mockRestore();
        expect(overNodes).toHaveLength(0);
    });
});
