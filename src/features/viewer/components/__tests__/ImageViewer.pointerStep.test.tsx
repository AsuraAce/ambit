import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '../../../../test/testUtils';
import { useSettingsStore } from '../../../../stores/settingsStore';
import { GeneratorTool, type AIImage, type ViewerTab } from '../../../../types';
import { ImageViewer } from '../ImageViewer';

// The canvas and the sidebar are real here: a click on the canvas's own arrows must leave the keys with the viewer.
const reads = vi.hoisted(() => new Map<string, (image: unknown) => void>());

vi.mock('../../../../services/db/imageRepo', () => ({
    getImageWithFullMetadata: (id: string) => new Promise((resolve) => reads.set(id, resolve)),
}));
vi.mock('../../../../services/db/collectionRepo', () => ({ getCollectionsForImage: async () => [] }));
vi.mock('../../../../hooks/usePalette', () => ({ usePalette: () => ({ palette: [], isLoading: false }) }));
vi.mock('../../../../hooks/useToast', () => ({ useToast: () => ({ addToast: vi.fn() }) }));

const row = (id: string): AIImage => ({
    id,
    url: `asset://${id}.png`,
    thumbnailUrl: `asset://${id}.webp`,
    filename: `${id}.png`,
    timestamp: 1,
    width: 100,
    height: 100,
    isFavorite: false,
    sourceKind: 'generated',
    metadata: {
        tool: GeneratorTool.UNKNOWN,
        model: 'Model',
        seed: 1,
        steps: 20,
        cfg: 7,
        sampler: 'Euler',
        positivePrompt: `${id} prompt`,
        negativePrompt: '',
        workflowJson: JSON.stringify({ nodes: [{ id: 9, type: 'SaveImage' }] }),
    },
});
const answer = (id: string) => act(async () => reads.get(id)?.(row(id)));

const handlers = () => ({
    onClose: vi.fn(),
    onNext: vi.fn(),
    onPrev: vi.fn(),
    onSearch: vi.fn(),
    onOpenSettings: vi.fn(),
    onUpdatePrompt: vi.fn(),
});

/** What a browser does on a click: the button takes the focus, unless something cancelled the mousedown. */
const click = (button: HTMLElement) => {
    fireEvent.pointerDown(button);
    if (fireEvent.mouseDown(button)) act(() => button.focus());
    fireEvent.mouseUp(button);
    fireEvent.click(button);
};

describe('ImageViewer steps started with the pointer', () => {
    const initialSettings = useSettingsStore.getState();

    beforeEach(() => {
        vi.useFakeTimers();
        reads.clear();
        useSettingsStore.setState({ isLoaded: true, privacyEnabled: false, privacyMaskIndexStatus: 'ready' });
    });
    afterEach(() => {
        vi.useRealTimers();
        useSettingsStore.setState(initialSettings, true);
    });

    const fields: [string, ViewerTab, () => void][] = [
        ['the prompt editor', 'metadata', () => fireEvent.click(screen.getByRole('button', { name: 'Edit Positive prompt' }))],
        ['the workflow node search', 'workflow', () => screen.getByRole('textbox', { name: 'Search nodes' }).focus()],
    ];
    const cases = fields.flatMap(([field, tab, open]) => (['100%', '110%'] as const).map((zoom) => ({ field, tab, open, zoom })));

    it.each(cases)('keeps the arrow keys working after a click on Next from $field at $zoom', async ({ tab, open, zoom }) => {
        useSettingsStore.setState((state) => ({ settings: { ...state.settings, viewerPreferredTab: tab, maskedKeywords: [] } }));
        const props = handlers();
        const ui = (id: string) => <ImageViewer {...props} image={row(id)} isOpen />;
        const view = render(ui('a'));
        await answer('a');
        if (zoom === '110%') fireEvent.click(screen.getByRole('button', { name: 'Zoom In' }));
        expect(screen.getByText(zoom)).toBeTruthy();
        act(open);
        expect(document.activeElement?.matches('input, textarea')).toBe(true);

        click(screen.getByRole('button', { name: 'Next Image (Right Arrow)' }));
        expect(props.onNext).toHaveBeenCalledTimes(1);
        view.rerender(ui('b'));
        await answer('b');
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowRight' });

        expect(props.onNext).toHaveBeenCalledTimes(2);
    });

    it('pans the zoomed image with a drag that starts beside a button, and not with one that starts on it', async () => {
        render(<ImageViewer {...handlers()} image={row('a')} isOpen />);
        await answer('a');
        fireEvent.click(screen.getByRole('button', { name: 'Zoom In' }));
        const buttons = ['Previous Image (Left Arrow)', 'Next Image (Right Arrow)'].map((name) => screen.getByRole('button', { name }));
        const area = buttons[0].parentElement!;
        const position = () => area.querySelector<HTMLElement>('[style*="translate("]')!.style.transform;
        const drag = (from: HTMLElement) => {
            fireEvent.mouseDown(from, { clientX: 100, clientY: 100 });
            fireEvent.mouseMove(area, { clientX: 130, clientY: 90 });
            fireEvent.mouseUp(area);
        };

        buttons.forEach(drag);
        expect(position()).toContain('translate(0px, 0px)');
        drag(area);
        expect(position()).toContain('translate(30px, -10px)');
    });
});
