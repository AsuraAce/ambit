import * as React from 'react';
import { AnimatePresence } from 'framer-motion';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '../../../../test/testUtils';
import { useGlobalShortcuts } from '../../../../hooks/useGlobalShortcuts';
import { useSettingsStore } from '../../../../stores/settingsStore';
import { GeneratorTool, type AIImage } from '../../../../types';
import { ImageViewer } from '../ImageViewer';

// The sidebar and its fields are real here: #525 is about what they show, and what they can change, between two images.
const reads = vi.hoisted(() => ({ byId: new Map<string, { resolve: (image: unknown) => void; reject: (error: Error) => void }>() }));

vi.mock('../../../../services/db/imageRepo', () => ({
    getImageWithFullMetadata: (id: string) =>
        new Promise((resolve, reject) => {
            reads.byId.set(id, { resolve, reject });
        }),
}));
/** The reads the sidebar's own sections make after the details arrive. Each takes `ms`. */
const sections = vi.hoisted(() => ({ ms: 0 }));
const sectionRead = vi.hoisted(
    () =>
        <T,>(value: T) =>
            new Promise<T>((resolve) => setTimeout(() => resolve(value), sections.ms))
);
vi.mock('../../../../services/db/collectionRepo', () => ({ getCollectionsForImage: () => sectionRead([]) }));
vi.mock('../../../../services/db/invokeReferenceRepo', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../../services/db/invokeReferenceRepo')>()),
    getInvokeReferenceGraph: (id: string) =>
        sectionRead({
            sourceImages: [{ imageId: 'source', invokeImageName: `${id}-source.png`, availability: 'available', roles: ['init_image'] }],
            usedBy: [],
        }),
}));
vi.mock('../ImageCanvas', () => ({
    ImageCanvas: ({ image, onNext }: { image: AIImage; onNext: () => void }) => (
        <button data-testid="canvas" onClick={onNext}>
            {image.id}
        </button>
    ),
}));
/** The palette names the picture it was read from, so a test sees whose colours are on screen. */
vi.mock('../../../../hooks/usePalette', () => ({
    usePalette: (url: string | null) => ({ palette: url ? [`palette of ${url}`] : [], isLoading: false }),
}));
vi.mock('../../../../hooks/useToast', () => ({ useToast: () => ({ addToast: vi.fn() }) }));

/** The gallery row: what the viewer knows before the full record arrives. */
const row = (id: string): AIImage => ({
    id,
    url: `asset://${id}.png`,
    thumbnailUrl: `asset://${id}.webp`,
    filename: `${id}.png`,
    timestamp: 1,
    width: 100,
    height: 100,
    isFavorite: false,
    notes: `${id} notes`,
    sourceKind: 'generated',
    metadata: {
        tool: GeneratorTool.UNKNOWN,
        model: 'Model',
        seed: 1,
        steps: 20,
        cfg: 7,
        sampler: 'Euler',
        positivePrompt: `${id} prompt`,
        negativePrompt: `${id} negative`,
    },
});
/** Only the full record holds the VAE, so a VAE row in the sidebar means full details are on screen. */
const full = (id: string): AIImage => ({ ...row(id), metadata: { ...row(id).metadata, vae: `${id}-vae` } });

const shownVae = (): string | null => screen.queryByText(/-vae$/)?.textContent ?? null;
const shownPrompt = (): string | null => screen.getByRole('textbox', { name: 'Positive prompt' }).textContent;
const answer = (id: string, image: AIImage | null = full(id)) => act(async () => reads.byId.get(id)?.resolve(image));
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

const handlers = () => ({
    onClose: vi.fn(),
    onNext: vi.fn(),
    onPrev: vi.fn(),
    onSearch: vi.fn(),
    onOpenSettings: vi.fn(),
    onUpdatePrompt: vi.fn(),
    onUpdateNegativePrompt: vi.fn(),
    onUpdateNotes: vi.fn(),
    onRecoverMetadata: vi.fn(),
    onToggleFavorite: vi.fn(),
    onDelete: vi.fn(),
});

type ViewerProps = React.ComponentProps<typeof ImageViewer>;

describe('ImageViewer details while stepping', () => {
    const initialSettings = useSettingsStore.getState();

    /** Opens image `a` with its full details and logs the VAE on screen after every commit. */
    const openFirst = async (overrides: Partial<ViewerProps> = {}, onCommit?: () => void) => {
        const props: ViewerProps = { ...handlers(), image: row('a'), isOpen: true, ...overrides };
        const commits: (string | null)[] = [];
        const ui = (next: ViewerProps | null) => (
            <React.Profiler
                id="viewer"
                onRender={() => {
                    commits.push(shownVae());
                    onCommit?.();
                }}
            >
                <AnimatePresence>{next ? <ImageViewer key="image-viewer" {...next} /> : null}</AnimatePresence>
            </React.Profiler>
        );
        const view = render(ui(props));
        await answer('a');
        expect(shownVae()).toBe('a-vae');
        commits.length = 0;
        const step = (id: string, next: Partial<ViewerProps> = {}) => view.rerender(ui({ ...props, image: row(id), ...next }));
        return { props, commits, step, close: () => view.rerender(ui(null)) };
    };

    const showDetailsTab = () =>
        act(() => useSettingsStore.setState((state) => ({ settings: { ...state.settings, viewerPreferredTab: 'details' } })));

    /** The app's own shortcuts, as App mounts them beside an open viewer. */
    const mountGlobalShortcuts = () => {
        const actions = {
            setSelectedImageIndex: vi.fn(),
            setSelectedIds: vi.fn(),
            setLastSelectedId: vi.fn(),
            clearSelection: vi.fn(),
            handleBulkDelete: vi.fn(),
            togglePrivacyMode: vi.fn(),
            toggleMasking: vi.fn(),
            toggleFavorite: vi.fn(),
            togglePin: vi.fn(),
            openCollection: vi.fn(),
            openSettings: vi.fn(),
            openImport: vi.fn(),
            closeAllModals: vi.fn(),
            toggleShortcuts: vi.fn(),
            toggleCommandPalette: vi.fn(),
        };
        renderHook(() =>
            useGlobalShortcuts({
                ...actions,
                viewMode: 'grid',
                selectedIds: new Set(),
                filteredImages: [],
                lastSelectedId: null,
                isViewerOpen: true,
                isModalOpen: false,
                gridRef: { current: null },
                searchInputRef: { current: null },
            })
        );
        return actions;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        reads.byId.clear();
        sections.ms = 20;
        useSettingsStore.setState({
            isLoaded: true,
            privacyEnabled: false,
            privacyMaskIndexStatus: 'ready',
            settings: { ...initialSettings.settings, viewerPreferredTab: 'metadata', maskedKeywords: [] },
        });
    });

    afterEach(() => {
        vi.useRealTimers();
        useSettingsStore.setState(initialSettings, true);
    });

    it('never drops the full details while stepping through images that load quickly', async () => {
        const { commits, step } = await openFirst();

        for (const id of ['b', 'c', 'd']) {
            step(id);
            await wait(20);
            await answer(id);
            expect(shownVae()).toBe(`${id}-vae`);
        }

        expect(commits).not.toContain(null);
    });

    // These sections read on their own after the details arrive, so the held details alone do not cover them.
    describe.each([
        ['references', () => undefined, () => screen.queryByText('Loading references...'), () => screen.queryByText('b-source.png')],
        [
            'collections',
            () => showDetailsTab(),
            () => screen.queryByRole('status', { name: 'Loading collection membership' }),
            () => screen.queryByText('No collections available.'),
        ],
    ])('own loading state of the %s', (_, openTab, loadingState, content) => {
        const stepTo = async (ms: number) => {
            const seen: boolean[] = [];
            const { step } = await openFirst(
                {
                    onOpenReferencedImage: vi.fn().mockResolvedValue(true),
                    onSetCollectionMembership: vi.fn().mockResolvedValue(true),
                },
                () => seen.push(loadingState() !== null)
            );
            openTab();
            await wait(100);
            sections.ms = ms;
            seen.length = 0;
            step('b');
            await answer('b');
            return seen;
        };

        it('does not blink when the read is quick', async () => {
            const seen = await stepTo(50);
            await wait(100);

            expect(content()).not.toBeNull();
            expect(seen.length).toBeGreaterThan(0);
            expect(seen).not.toContain(true);
        });

        it('still shows when the read is slow', async () => {
            await stepTo(1000);
            await wait(150);
            expect(loadingState()).not.toBeNull();

            await wait(900);
            expect(loadingState()).toBeNull();
            expect(content()).not.toBeNull();
        });
    });

    it('shows the new image loading once its details take longer than a moment', async () => {
        const { step } = await openFirst();

        step('b');
        await wait(149);
        expect(shownVae()).toBe('a-vae');
        await wait(1);

        expect(shownVae()).toBeNull();
        expect(shownPrompt()).toBe('b prompt');
        await answer('b');
        expect(shownVae()).toBe('b-vae');
    });

    it('never shows a skipped image when the answers arrive out of order', async () => {
        const { commits, step } = await openFirst();

        step('b');
        await wait(50);
        step('c');
        await answer('c');
        await answer('b');
        await wait(150);

        expect(shownVae()).toBe('c-vae');
        expect(commits).not.toContain('b-vae');
    });

    it('does not keep old details longer because the user keeps stepping', async () => {
        const { step } = await openFirst();

        step('b');
        await wait(100);
        step('c');
        await wait(50);

        expect(shownVae()).toBeNull();
        expect(shownPrompt()).toBe('c prompt');
    });

    it.each([
        ['fails', () => act(async () => reads.byId.get('b')?.reject(new Error('read failed')))],
        ['finds no record', () => answer('b', null)],
    ])('falls back to the gallery row when the read %s', async (_, settle) => {
        const { step } = await openFirst();

        step('b');
        await settle();

        expect(shownVae()).toBeNull();
        expect(shownPrompt()).toBe('b prompt');
        expect(screen.getByRole('tablist').closest('[inert]')).toBeNull();
    });

    it('takes no action while the details belong to the previous image', async () => {
        const { props, step } = await openFirst();

        step('b');
        expect(screen.getByTestId('canvas').textContent).toBe('b');
        expect(shownVae()).toBe('a-vae');
        // `inert` is what stops clicks and typing in the app; jsdom does not apply it.
        expect(screen.getByText('a-vae').closest('[inert]')).not.toBeNull();
        // Recovery carries no image id, so the app would run it on the image that is open by now.
        fireEvent.click(screen.getByLabelText('Recover Prompt with AI'));
        expect(props.onRecoverMetadata).not.toHaveBeenCalled();

        await answer('b');
        expect(screen.getByText('b-vae').closest('[inert]')).toBeNull();
        fireEvent.click(screen.getByLabelText('Recover Prompt with AI'));
        expect(props.onRecoverMetadata).toHaveBeenCalledOnce();
    });

    it('saves text from an open editor to its own image and never moves it to the next one', async () => {
        const { props, step } = await openFirst();
        fireEvent.click(screen.getByRole('button', { name: 'Edit Positive prompt' }));
        fireEvent.change(screen.getByRole('textbox', { name: 'Positive prompt' }), { target: { value: 'typed for a' } });

        step('b');
        await answer('b');

        expect(vi.mocked(props.onUpdatePrompt!).mock.calls).toEqual([['a', 'typed for a']]);
        expect(shownPrompt()).toBe('b prompt');
    });

    it('shows the palette of the image whose details are shown', async () => {
        const { step } = await openFirst();
        showDetailsTab();

        step('b');
        expect(screen.getByRole('button', { name: /^Copy Color/ }).getAttribute('aria-label')).toContain('asset://a.png');
        await answer('b');

        expect(screen.getByRole('button', { name: /^Copy Color/ }).getAttribute('aria-label')).toContain('asset://b.png');
    });

    // A step can arrive by itself while the user types: a delete finishes, or a slow reference opens.
    describe('with the focus in the sidebar', () => {
        const viewer = () => screen.getByRole('dialog');
        const press = (key: string, init: KeyboardEventInit = {}) =>
            fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
        const openNotes = async () => {
            const opened = await openFirst();
            showDetailsTab();
            const notes = screen.getByRole('textbox', { name: 'Notes' });
            act(() => notes.focus());
            return { ...opened, notes };
        };

        it('keeps typed keys from every shortcut until the text field has the focus back', async () => {
            const { props, step, notes } = await openNotes();
            const app = mountGlobalShortcuts();

            step('b');
            expect(document.activeElement).toBe(viewer());
            for (const key of ['f', 'Backspace', ' ', 'i', 'Delete', 'ArrowRight', '?']) press(key);
            press('H', { shiftKey: true });

            for (const action of [props.onToggleFavorite, props.onDelete, props.onClose, props.onNext])
                expect(action).not.toHaveBeenCalled();
            expect(app.toggleShortcuts).not.toHaveBeenCalled();
            expect(app.togglePrivacyMode).not.toHaveBeenCalled();

            await answer('b');
            expect(document.activeElement).toBe(notes);
        });

        it('keeps ignoring typed keys when the editor is gone, until the user leaves the text', async () => {
            const { props, step } = await openFirst();
            fireEvent.click(screen.getByRole('button', { name: 'Edit Positive prompt' }));

            step('b');
            await answer('b');
            expect(document.activeElement).toBe(viewer());
            press('f');
            press('Escape');
            expect(props.onToggleFavorite).not.toHaveBeenCalled();
            expect(props.onClose).not.toHaveBeenCalled();

            press('f');
            expect(vi.mocked(props.onToggleFavorite!).mock.calls).toEqual([['b']]);
        });

        it('hands the keys back when the user clicks in the viewer', async () => {
            const { props, step } = await openNotes();

            step('b');
            fireEvent.pointerDown(screen.getByTestId('canvas'));
            press('f');

            expect(vi.mocked(props.onToggleFavorite!).mock.calls).toEqual([['b']]);
        });

        it('never blocks the keys after a click outside the sidebar that left the focus in the text', async () => {
            const { props, step } = await openFirst();
            fireEvent.click(screen.getByRole('button', { name: 'Edit Positive prompt' }));

            fireEvent.pointerDown(screen.getByTestId('canvas'));
            step('b');
            press('ArrowRight');
            await answer('b');
            press('ArrowRight');

            expect(props.onNext).toHaveBeenCalledTimes(2);
        });

        it.each([
            ['clicked in the text', (notes: HTMLElement) => fireEvent.pointerDown(notes)],
            ['typed again', (notes: HTMLElement) => fireEvent.keyDown(notes, { key: 'x' })],
            ['got the focus back in the text', (notes: HTMLElement) => fireEvent.focusIn(notes)],
        ])('blocks typed keys again once the user %s after a click elsewhere', async (_, comeBack) => {
            const { props, step, notes } = await openNotes();

            fireEvent.pointerDown(screen.getByTestId('canvas'));
            comeBack(notes);
            step('b');
            press('f');

            expect(props.onToggleFavorite).not.toHaveBeenCalled();
        });

        it('leaves the focus where the user moved it meanwhile', async () => {
            const { step } = await openNotes();

            step('b');
            act(() => screen.getByTestId('canvas').focus());
            await answer('b');

            expect(document.activeElement).toBe(screen.getByTestId('canvas'));
        });

        /** Steps from `a` to `b` by arrow key with the focus on that sidebar button. The details of `b` are still out. */
        const stepFromButton = async (name: string) => {
            const opened = await openFirst();
            const button = screen.getByRole('button', { name });
            act(() => button.focus());
            press('ArrowRight');
            expect(opened.props.onNext).toHaveBeenCalledTimes(1);
            opened.step('b');
            return { ...opened, button };
        };

        it('gives a button the focus back after the step, without its tooltip', async () => {
            const { props, button } = await stepFromButton('Copy generation data');
            await answer('b');

            expect(document.activeElement).toBe(button);
            expect(screen.queryByRole('tooltip')).toBeNull();
            press(' ');
            expect(props.onClose).not.toHaveBeenCalled();
            press('ArrowRight');
            expect(props.onNext).toHaveBeenCalledTimes(2);
        });

        it('opens the tooltip as usual when the user focuses that button again', async () => {
            const { button } = await stepFromButton('Copy generation data');
            await answer('b');

            act(() => button.blur());
            act(() => button.focus());

            expect(screen.getByRole('tooltip')).toBeTruthy();
        });

        it('lets Space and Enter do nothing while the button cannot act, and blocks no other key', async () => {
            const { props } = await stepFromButton('Copy generation data');

            // `fireEvent` returns false for a cancelled key.
            expect(press(' ')).toBe(false);
            expect(press('Enter')).toBe(false);
            expect(props.onClose).not.toHaveBeenCalled();

            press('f');
            expect(vi.mocked(props.onToggleFavorite!).mock.calls).toEqual([['b']]);
        });

        it('leaves the keys with the viewer when the step rebuilt the button', async () => {
            const { props } = await stepFromButton('Edit Positive prompt');
            await answer('b');

            expect(document.activeElement).toBe(viewer());
            press(' ');
            expect(props.onClose).toHaveBeenCalledTimes(1);
        });
    });

    describe('privacy', () => {
        it('shows no earlier details for a masked image, also after it is revealed', async () => {
            const { commits, step } = await openFirst();

            step('b', { isMasked: true });
            expect(shownVae()).toBeNull();
            fireEvent.click(screen.getByRole('button', { name: 'Reveal image' }));

            expect(shownPrompt()).toBe('b prompt');
            expect(commits).not.toContain('a-vae');
        });

        it('drops the details of a revealed masked image at once', async () => {
            const { commits, step } = await openFirst({ isMasked: true, initiallyRevealed: true });

            step('b', { isMasked: false, initiallyRevealed: false });

            expect(shownPrompt()).toBe('b prompt');
            expect(commits).not.toContain('a-vae');
        });

        it('drops the earlier details at once when a privacy change masks that image', async () => {
            const { step } = await openFirst();
            step('b');
            expect(shownVae()).toBe('a-vae');

            act(() =>
                useSettingsStore.setState((state) => ({
                    privacyEnabled: true,
                    settings: { ...state.settings, maskedKeywords: ['a prompt'] },
                }))
            );

            expect(shownVae()).toBeNull();
            expect(shownPrompt()).toBe('b prompt');
        });

        // The closing viewer fades out, and an image opened during the fade gets the same viewer.
        it('shows no earlier details when another image opens while the viewer closes', async () => {
            const { commits, step, close } = await openFirst();

            close();
            expect(screen.getByRole('dialog')).toBeTruthy();
            commits.length = 0;
            step('b');

            expect(shownPrompt()).toBe('b prompt');
            expect(commits).not.toContain('a-vae');
        });
    });
});
