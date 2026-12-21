import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkflowGraphStore } from '../../../../stores/workflowGraphStore';
import { GeneratorTool, type AIImage, type ImageMetadata } from '../../../../types';
import { canvasNode, level, report } from '../../workflowGraph/__tests__/canvasFixtures';
import { WorkflowInspector } from '../WorkflowInspector';

const mockInspectWorkflowCanvas = vi.hoisted(() => vi.fn());
const mockInspectWorkflowGraph = vi.hoisted(() => vi.fn());

vi.mock('../../../../bindings', () => ({
    commands: {
        inspectComfyuiMetadataChunks: () => Promise.resolve({ status: 'error', error: 'not under test here' }),
        inspectComfyuiWorkflowGraph: () => mockInspectWorkflowGraph(),
        inspectWorkflowCanvas: (...args: unknown[]) => mockInspectWorkflowCanvas(...args),
    },
}));

vi.mock('../../../../stores/settingsStore', () => ({
    useSettingsStore: (selector: (state: { settings: { devMode: boolean } }) => unknown) => selector({ settings: { devMode: false } }),
}));
vi.mock('../../../../services/metadataParser', () => ({ scanImageWorkflow: vi.fn() }));
vi.mock('../../../../services/db/imageRepo', () => ({ updateImageWorkflow: vi.fn(), updateImageWorkflowHint: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ writeTextFile: vi.fn() }));

const workflowJson = JSON.stringify({ nodes: [{ id: 1, type: 'KSampler' }] });
const promptJson = JSON.stringify({ '1': { class_type: 'KSampler', inputs: {} } });
/** The backend's list for a file whose API prompt holds one node. */
const ranReport = {
    source: 'api_prompt',
    nodeCount: 1,
    nodes: [{ id: '1', nodeType: 'KSampler', title: 'KSampler', inputs: {}, subgraphPath: [] }],
    edges: [],
    selectedOutputNodeIds: [],
    rootSamplerNodeIds: [],
    selectedBranchNodeIds: [],
    outputAmbiguous: false,
};

const metadataFor = (tool: GeneratorTool, extra: Partial<ImageMetadata> = {}): ImageMetadata => ({
    tool,
    model: 'model',
    seed: 1,
    steps: 20,
    cfg: 7,
    sampler: 'euler',
    positivePrompt: '',
    negativePrompt: '',
    ...extra,
});

const makeImage = (overrides: Partial<AIImage> = {}): AIImage => ({
    id: 'C:/library/comfy.png',
    url: 'asset://comfy.png',
    thumbnailUrl: 'asset://thumb.webp',
    filename: 'comfy.png',
    timestamp: 1,
    width: 512,
    height: 512,
    isFavorite: false,
    metadata: metadataFor(GeneratorTool.COMFYUI, { workflowJson, hasWorkflowHint: true }),
    originalChunks: { workflow: workflowJson },
    ...overrides,
});

const drawable = report(level([canvasNode('1', { title: 'Sampler node' })]));
const graphButton = () => screen.getByRole('button', { name: 'Open graph' });
const graphDialog = () => screen.queryByRole('dialog', { name: 'Workflow graph' });

beforeEach(() => {
    mockInspectWorkflowGraph.mockReset().mockResolvedValue({ status: 'error', error: 'not under test here' });
    mockInspectWorkflowCanvas.mockReset().mockResolvedValue({ status: 'ok', data: drawable });
});
afterEach(() => {
    vi.useRealTimers();
    useWorkflowGraphStore.setState({ open: false });
});

describe('WorkflowInspector graph picture', () => {
    // Reading a large canvas costs hundreds of milliseconds: stepping through images must not pay it for each one.
    it('reads the canvas for the item the user rests on, not for one stepped past, and opens the graph from it', async () => {
        vi.useFakeTimers();
        const next = JSON.stringify({ nodes: [{ id: 2, type: 'KSampler' }] });
        const view = render(<WorkflowInspector key="1" image={makeImage()} />);
        await act(async () => vi.advanceTimersByTimeAsync(200));
        view.rerender(<WorkflowInspector key="2" image={makeImage({ id: 'C:/library/next.png', originalChunks: { workflow: next } })} />);
        await act(async () => vi.advanceTimersByTimeAsync(200));
        expect(mockInspectWorkflowCanvas).not.toHaveBeenCalled();

        await act(async () => vi.advanceTimersByTimeAsync(100));
        expect(mockInspectWorkflowCanvas.mock.calls).toEqual([[{ workflow: next }]]);
        expect(graphButton().textContent).toContain('1 node');
        vi.useRealTimers();

        fireEvent.click(graphButton());
        expect(await screen.findByRole('dialog', { name: 'Workflow graph' }, { timeout: 5000 })).toBeTruthy();
        expect(mockInspectWorkflowCanvas).toHaveBeenCalledTimes(1);
    });

    // #630: 1 node ran, 3 were saved. Without both, the list and the graph seem to contradict each other.
    it('names both counts when the list holds only what ran', async () => {
        const saved = report(level([canvasNode('1'), canvasNode('2'), canvasNode('3')]));
        mockInspectWorkflowCanvas.mockResolvedValue({ status: 'ok', data: saved });
        mockInspectWorkflowGraph.mockResolvedValue({ status: 'ok', data: ranReport });
        render(<WorkflowInspector image={makeImage({ originalChunks: { workflow: workflowJson, prompt: promptJson } })} />);
        // Longer than the default wait: the canvas is read only after the rest on the image.
        const both = { name: /^API Prompt, 1 node ran · 3 in the workflow:/ };
        expect(await screen.findByRole('button', both, { timeout: 5000 })).toBeTruthy();
    });

    it('names one count when everything saved also ran', async () => {
        mockInspectWorkflowGraph.mockResolvedValue({ status: 'ok', data: ranReport });
        render(<WorkflowInspector image={makeImage({ originalChunks: { workflow: workflowJson, prompt: promptJson } })} />);
        await waitFor(() => expect(graphButton().textContent).toContain('1 node'), { timeout: 5000 });
        expect(screen.getByRole('button', { name: /^API Prompt, 1 node ran:/ })).toBeTruthy();
    });

    it('says that the list is an API prompt when the file saved no workflow', async () => {
        mockInspectWorkflowGraph.mockResolvedValue({ status: 'ok', data: ranReport });
        const image = makeImage({
            metadata: metadataFor(GeneratorTool.COMFYUI, { hasWorkflowHint: true }),
            originalChunks: { prompt: promptJson },
        });
        render(<WorkflowInspector image={image} />);
        expect(await screen.findByRole('button', { name: /^API Prompt, 1 node ran · API prompt:/ })).toBeTruthy();
    });

    // One image's chunks can be replaced in place by the full record: a slow answer for the old ones must not win.
    it('ignores a canvas that arrives after the chunks it was read from were replaced', async () => {
        let answerOld: (value: unknown) => void = () => {};
        mockInspectWorkflowCanvas.mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)));
        const view = render(<WorkflowInspector image={makeImage()} />);
        await waitFor(() => expect(mockInspectWorkflowCanvas).toHaveBeenCalledTimes(1), { timeout: 5000 });

        const fuller = JSON.stringify({ nodes: [{ id: 2, type: 'KSampler' }] });
        view.rerender(<WorkflowInspector image={makeImage({ originalChunks: { workflow: fuller } })} />);
        await waitFor(() => expect(graphButton().textContent).toContain('1 node'), { timeout: 5000 });
        await act(async () => {
            answerOld({ status: 'ok', data: report(level([canvasNode('1'), canvasNode('2'), canvasNode('3')])) });
        });
        expect(graphButton().textContent).toContain('1 node');
    });

    // A subgraph's inner nodes are in the list but not on the graph's top level, and a capped report holds only part of
    // the nodes: "40 ran · 12 in the workflow" would mislead.
    it.each([
        ['with subgraphs', { subgraphs: [{ id: 'sub', name: 'Sub', level: level([canvasNode('3')]) }] }],
        ['too large to read whole', { truncated: true }],
    ])('leaves the saved count out for a workflow %s', async (_, extra) => {
        const saved = report(level([canvasNode('1'), canvasNode('2')]), extra);
        mockInspectWorkflowCanvas.mockResolvedValue({ status: 'ok', data: saved });
        mockInspectWorkflowGraph.mockResolvedValue({ status: 'ok', data: ranReport });
        render(<WorkflowInspector image={makeImage({ originalChunks: { workflow: workflowJson, prompt: promptJson } })} />);
        await waitFor(() => expect(graphButton().textContent).toContain('2 nodes'), { timeout: 5000 });
        expect(screen.getByRole('button', { name: /^API Prompt, 1 node ran:/ })).toBeTruthy();
    });

    it('opens the graph at once when clicked before the picture is read', async () => {
        render(<WorkflowInspector image={makeImage()} />);
        await act(async () => {
            await Promise.resolve();
        });
        expect(mockInspectWorkflowCanvas).not.toHaveBeenCalled();
        expect(graphButton().getAttribute('aria-disabled')).toBeNull();
        fireEvent.click(graphButton());
        expect(mockInspectWorkflowCanvas).toHaveBeenCalledWith({ workflow: workflowJson });
        // The first test loads the graph's lazy chunk.
        const dialog = await screen.findByRole('dialog', { name: 'Workflow graph' }, { timeout: 5000 });
        // Portalled to the body, so no ancestor's overflow or stacking clips it.
        expect(dialog.parentElement).toBe(document.body);
        // Set in an effect, which a cold first load of the chunk can flush a tick after the dialog shows.
        await waitFor(() => expect(useWorkflowGraphStore.getState().open).toBe(true));
    });

    it('returns focus to the picture when the graph closes', async () => {
        render(<WorkflowInspector image={makeImage()} />);
        await waitFor(() => expect(graphButton().getAttribute('aria-disabled')).toBeNull());
        fireEvent.click(graphButton());
        fireEvent.click(await screen.findByRole('button', { name: /back to image/i }));
        expect(graphDialog()).toBeNull();
        expect(document.activeElement).toBe(graphButton());
        expect(useWorkflowGraphStore.getState().open).toBe(false);
    });

    // The viewer's privacy gate unmounts the sidebar for a masked item: the graph must go with it.
    it('removes the graph and frees the keyboard when the inspector unmounts', async () => {
        const { unmount } = render(<WorkflowInspector image={makeImage()} />);
        await waitFor(() => expect(graphButton().getAttribute('aria-disabled')).toBeNull());
        fireEvent.click(graphButton());
        await screen.findByRole('dialog', { name: 'Workflow graph' });
        unmount();
        expect(graphDialog()).toBeNull();
        expect(useWorkflowGraphStore.getState().open).toBe(false);
    });

    // The floating image is the picture the viewer already shows, never a new read of the file: the image itself, or a
    // video's poster. No command beyond the canvas read runs (the mock above has no other).
    it.each([
        ['an image', makeImage(), 'comfy.png'],
        [
            'a video, by its poster',
            makeImage({ mediaType: 'video', url: 'asset://clip.mp4', thumbnailUrl: 'asset://poster.webp' } as Partial<AIImage>),
            'poster.webp',
        ],
    ])('floats the viewer’s picture for %s', async (_, image, shown) => {
        render(<WorkflowInspector image={image} />);
        await waitFor(() => expect(graphButton().getAttribute('aria-disabled')).toBeNull());
        fireEvent.click(graphButton());
        const picture = await screen.findByTestId('graph-float');
        expect(picture.querySelector('img')?.getAttribute('src')).toContain(shown);
        expect(document.body.innerHTML).not.toContain('clip.mp4');
        expect(mockInspectWorkflowCanvas).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['an image from another tool', makeImage({ metadata: metadataFor(GeneratorTool.AUTOMATIC1111) })],
        [
            'a ComfyUI file with no workflow',
            makeImage({ metadata: metadataFor(GeneratorTool.COMFYUI, { hasWorkflowHint: false }), originalChunks: {} }),
        ],
    ])('shows no picture for %s and reads nothing', async (_, image) => {
        vi.useFakeTimers();
        render(<WorkflowInspector image={image} />);
        await act(async () => vi.advanceTimersByTimeAsync(1000));
        expect(screen.queryByRole('button', { name: 'Open graph' })).toBeNull();
        expect(mockInspectWorkflowCanvas).not.toHaveBeenCalled();
    });

    it('replaces the picture with a reason when the backend finds nothing it can draw', async () => {
        mockInspectWorkflowCanvas.mockResolvedValue({ status: 'ok', data: report(level([]), { source: 'none' }) });
        render(<WorkflowInspector image={makeImage()} />);
        graphButton().focus();
        fireEvent.click(graphButton());
        // The focused picture is gone: the reason takes the focus, so the keyboard keeps its place and it is read out.
        const reason = await screen.findByText(/no ComfyUI graph that Ambit can draw/);
        expect(document.activeElement).toBe(reason);
        expect(screen.queryByRole('button', { name: 'Open graph' })).toBeNull();
        expect(graphDialog()).toBeNull();
        expect(useWorkflowGraphStore.getState().open).toBe(false);
    });
});
