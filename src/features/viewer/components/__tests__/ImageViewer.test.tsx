import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeneratorTool, type AIImage } from '../../../../types';
import { ImageViewer } from '../ImageViewer';
import { endOwnerSwitchForTest, startOwnerSwitchForTest } from '../../../../test/ownerSwitch';
import { useWorkflowGraphStore } from '../../../../stores/workflowGraphStore';

const mockGetImageWithFullMetadata = vi.fn();
const mockMetadataSidebar = vi.fn();
const mockSetViewerTab = vi.fn();
const viewerSettings = vi.hoisted(() => ({
    viewerPreferredTab: undefined as 'details' | 'metadata' | 'workflow' | undefined,
    privacyEnabled: false,
    privacyMaskIndexStatus: 'ready',
}));
const captures = vi.hoisted(() => ({
    toolbar: null as Record<string, unknown> | null,
    canvas: null as Record<string, unknown> | null,
    sidebar: null as Record<string, unknown> | null,
    versions: null as Record<string, unknown> | null,
    aiModal: null as Record<string, unknown> | null,
    aiConfig: null as Record<string, unknown> | null,
}));
const zoomMocks = vi.hoisted(() => ({ resetZoom: vi.fn(), zoomIn: vi.fn(), zoomOut: vi.fn() }));
const toastMock = vi.hoisted(() => vi.fn());
// Stands in for the workflow graph the real sidebar can open: it holds the keyboard while mounted.
const graphProbe = vi.hoisted(() => ({ mounted: false }));
const openFileMock = vi.hoisted(() => vi.fn());
const copyImageMock = vi.hoisted(() => vi.fn());
const assetAccessMock = vi.hoisted(() => vi.fn());
const aiState = vi.hoisted(() => ({
    value: {
        modalOpen: false,
        modalType: 'analysis',
        result: null as string | null,
        isAnalyzing: false,
        closeModal: vi.fn(),
        openModal: vi.fn(),
        analyzePrompt: vi.fn(),
        generateVariations: vi.fn(),
    },
}));

vi.mock('framer-motion', () => ({
    useIsPresent: () => true,
    motion: {
        div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
    },
}));

vi.mock('../../../../services/db/imageRepo', () => ({
    getImageWithFullMetadata: (...args: unknown[]) => mockGetImageWithFullMetadata(...args),
}));

vi.mock('../MetadataSidebar', () => ({
    MetadataSidebar: (props: { image: AIImage } & Record<string, unknown>) => {
        mockMetadataSidebar(props);
        captures.sidebar = props;
        return <div data-testid="metadata-sidebar">{graphProbe.mounted ? <GraphProbe src={props.image.url} /> : null}</div>;
    },
}));

vi.mock('../ImageCanvas', () => ({
    ImageCanvas: (props: Record<string, unknown>) => {
        captures.canvas = props;
        return <div data-testid="image-canvas" />;
    },
}));

vi.mock('../ViewerToolbar', () => ({
    ViewerToolbar: (props: Record<string, unknown>) => {
        captures.toolbar = props;
        return <div data-testid="viewer-toolbar" />;
    },
}));

vi.mock('../VersionSelector', () => ({
    VersionSelector: (props: Record<string, unknown>) => {
        captures.versions = props;
        return <div data-testid="version-selector" />;
    },
}));

vi.mock('../AIResultModal', () => ({
    AIResultModal: (props: Record<string, unknown>) => {
        captures.aiModal = props;
        return <div data-testid="ai-result-modal" />;
    },
}));

vi.mock('../../../../hooks/useZoomPan', () => ({
    useZoomPan: () => ({
        scale: 1,
        position: { x: 0, y: 0 },
        isDragging: false,
        resetZoom: zoomMocks.resetZoom,
        zoomIn: zoomMocks.zoomIn,
        zoomOut: zoomMocks.zoomOut,
        handlers: {},
    }),
}));

vi.mock('../../../../hooks/usePalette', () => ({
    usePalette: () => ({ palette: [], isLoading: false }),
}));

vi.mock('../../../../hooks/useImageAI', () => ({
    useImageAI: (config: Record<string, unknown>) => {
        captures.aiConfig = config;
        return aiState.value;
    },
}));

vi.mock('../../../../stores/settingsStore', () => ({
    useSettingsStore: (
        selector: (state: {
            settings: Record<string, unknown>;
            isLoaded: boolean;
            setSettings: typeof mockSetViewerTab;
            privacyEnabled: boolean;
            privacyMaskIndexStatus: string;
        }) => unknown
    ) =>
        selector({
            settings: {
                enableAI: true,
                aiModel: 'gemini-3.1-flash-lite',
                aiThinkingMode: 'default',
                viewerPreferredTab: viewerSettings.viewerPreferredTab,
            },
            isLoaded: true,
            setSettings: mockSetViewerTab,
            privacyEnabled: viewerSettings.privacyEnabled,
            privacyMaskIndexStatus: viewerSettings.privacyMaskIndexStatus,
        }),
}));

vi.mock('../../../../stores/collectionStore', () => ({
    useCollectionStore: (selector: (state: { collections: never[] }) => unknown) => selector({ collections: [] }),
}));

vi.mock('../../../../services/assetScope', () => ({
    ensureAssetPathAccessible: (...args: unknown[]) => assetAccessMock(...args),
}));

vi.mock('../../../../hooks/useToast', () => ({
    useToast: () => ({ addToast: toastMock }),
}));

vi.mock('../../../../services/osOpen', () => ({
    openFileInDefaultApp: (...args: unknown[]) => openFileMock(...args),
    isOsOpenUnavailable: (message: string) => message.includes('unavailable'),
}));

vi.mock('../../../../services/imageClipboard', () => ({
    copyImageToClipboard: (...args: unknown[]) => copyImageMock(...args),
}));

/** Also floats the viewer's picture, as the real graph does. */
function GraphProbe({ src }: { src: string }) {
    React.useEffect(() => {
        useWorkflowGraphStore.getState().setOpen(true);
        return () => useWorkflowGraphStore.getState().setOpen(false);
    }, []);
    return (
        <div data-testid="workflow-graph-probe">
            <img data-testid="graph-float" src={src} alt="" />
        </div>
    );
}

const metadata = (positivePrompt: string) => ({
    tool: GeneratorTool.UNKNOWN,
    model: 'Unknown',
    seed: 0,
    steps: 0,
    cfg: 0,
    sampler: 'Unknown',
    positivePrompt,
    negativePrompt: '',
});

const lightImage: AIImage = {
    id: 'C:/library/image.png',
    url: 'asset://image.png',
    thumbnailUrl: 'asset://thumb.webp',
    filename: 'image.png',
    timestamp: 1,
    width: 100,
    height: 100,
    isFavorite: false,
    metadata: metadata('Recovered prompt'),
};

const renderViewer = (overrides: Partial<React.ComponentProps<typeof ImageViewer>> = {}) => {
    const props: React.ComponentProps<typeof ImageViewer> = {
        image: lightImage,
        onSetCollectionMembership: vi.fn().mockResolvedValue(true),
        onClose: vi.fn(),
        onNext: vi.fn(),
        onPrev: vi.fn(),
        onSearch: vi.fn(),
        onToggleFavorite: vi.fn(),
        onOpenSettings: vi.fn(),
        isOpen: true,
        ...overrides,
    };
    return { ...render(<ImageViewer {...props} />), props };
};

describe('ImageViewer full metadata loading', () => {
    it('keeps the next image loading when an earlier metadata request finishes late', async () => {
        let resolveFirst!: (value: AIImage) => void;
        let resolveNext!: (value: AIImage | null) => void;
        mockGetImageWithFullMetadata
            .mockImplementationOnce(
                () =>
                    new Promise<AIImage>((resolve) => {
                        resolveFirst = resolve;
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise<AIImage | null>((resolve) => {
                        resolveNext = resolve;
                    })
            );
        const view = renderViewer();
        expect(captures.sidebar?.isLoading).toBe(true);
        const next = { ...lightImage, id: 'next-photo' };
        view.rerender(<ImageViewer {...view.props} image={next} />);
        await act(async () => resolveFirst(lightImage));
        expect(captures.sidebar?.isLoading).toBe(true);
        expect((captures.sidebar?.image as AIImage).id).toBe(next.id);
        await act(async () => resolveNext(null));
        expect(captures.sidebar?.isLoading).toBe(false);
    });

    beforeEach(() => {
        vi.clearAllMocks();
        viewerSettings.viewerPreferredTab = undefined;
        viewerSettings.privacyEnabled = false;
        viewerSettings.privacyMaskIndexStatus = 'ready';
        mockSetViewerTab.mockReset();
        mockSetViewerTab.mockImplementation((update: { viewerPreferredTab: typeof viewerSettings.viewerPreferredTab }) => {
            viewerSettings.viewerPreferredTab = update.viewerPreferredTab;
        });
        Object.keys(captures).forEach((key) => {
            captures[key as keyof typeof captures] = null;
        });
        aiState.value.modalOpen = false;
        aiState.value.modalType = 'analysis';
        aiState.value.result = null;
        aiState.value.isAnalyzing = false;
        assetAccessMock.mockResolvedValue(undefined);
        mockGetImageWithFullMetadata.mockResolvedValue(lightImage);
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    it('does not load a masked image until the viewer reveal is confirmed', async () => {
        renderViewer({ isMasked: true });

        const dialog = screen.getByRole('dialog', { name: 'Hidden image' });
        expect(screen.queryByText(lightImage.filename)).toBeNull();
        expect(screen.queryByLabelText(new RegExp(lightImage.filename))).toBeNull();
        expect(screen.getByRole('button', { name: 'Reveal image' })).toBeTruthy();
        expect(screen.queryByTestId('image-canvas')).toBeNull();
        expect(mockGetImageWithFullMetadata).not.toHaveBeenCalled();
        expect(assetAccessMock).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Reveal image' }));
        await waitFor(() => expect(screen.getByTestId('image-canvas')).toBeTruthy());
        expect(screen.getByRole('dialog', { name: `Image viewer: ${lightImage.filename}` })).toBe(dialog);
        expect((captures.toolbar?.image as AIImage).filename).toBe(lightImage.filename);
        expect(mockGetImageWithFullMetadata).toHaveBeenCalledWith(lightImage.id);
        // #392: Rust grants library folders at start; viewing never asks it to widen the scope.
        expect(assetAccessMock).not.toHaveBeenCalled();
    });

    // #527: during an owner switch the scoped views already follow the target owner, so the viewer shows the
    // gallery row with a note instead of reading the full record.
    it('does not read the full record during an owner switch and says when details return', async () => {
        startOwnerSwitchForTest();
        try {
            renderViewer();

            await waitFor(() => expect(captures.sidebar?.isLoading).toBe(false));
            expect(mockGetImageWithFullMetadata).not.toHaveBeenCalled();
            expect(captures.sidebar?.detailsNotice).toBe('Full details return after the switch.');
        } finally {
            endOwnerSwitchForTest();
        }
    });

    it('closes while Privacy Mode waits for its mask index', () => {
        viewerSettings.privacyEnabled = true;
        viewerSettings.privacyMaskIndexStatus = 'pending';
        const { props } = renderViewer();

        expect(screen.queryByTestId('image-canvas')).toBeNull();
        expect(props.onClose).toHaveBeenCalledOnce();
    });

    // #527 S2: Privacy Mode is on by default and its mask index is rebuilt for the target owner during a
    // switch, so the index check would close every image the user opens from the kept gallery. The kept
    // page follows the retained view's privacy rule, which App applies before it opens the viewer.
    it('opens an image during an owner switch while the mask index is rebuilt for the target owner', async () => {
        viewerSettings.privacyEnabled = true;
        viewerSettings.privacyMaskIndexStatus = 'pending';
        startOwnerSwitchForTest();
        try {
            const { props } = renderViewer();

            await waitFor(() => expect(screen.getByTestId('image-canvas')).toBeTruthy());
            expect(screen.getByRole('dialog', { name: `Image viewer: ${lightImage.filename}` })).toBeTruthy();
            expect(props.onClose).not.toHaveBeenCalled();
        } finally {
            endOwnerSwitchForTest();
        }
    });

    it('uses a card reveal grant without showing a second image gate', async () => {
        renderViewer({ isMasked: true, initiallyRevealed: true });

        expect(screen.queryByRole('button', { name: 'Reveal image' })).toBeNull();
        await waitFor(() => expect(screen.getByTestId('image-canvas')).toBeTruthy());
        expect(mockGetImageWithFullMetadata).toHaveBeenCalledWith(lightImage.id);
    });

    it('opens new image viewers on Details and persists an explicit tab selection', async () => {
        const view = renderViewer();

        await waitFor(() => expect(captures.sidebar).toBeTruthy());
        expect(captures.sidebar?.activeTab).toBe('details');

        act(() => (captures.sidebar?.setActiveTab as (tab: 'metadata') => void)('metadata'));
        expect(mockSetViewerTab).toHaveBeenCalledWith({ viewerPreferredTab: 'metadata' });
        view.rerender(<ImageViewer {...view.props} image={{ ...lightImage, id: 'C:/library/next.png' }} />);
        await waitFor(() => expect(mockGetImageWithFullMetadata).toHaveBeenCalledWith('C:/library/next.png'));
        expect(captures.sidebar?.activeTab).toBe('metadata');
    });

    it('keeps persisted original metadata when a lightweight image omits it after restart', async () => {
        const originalMetadata = {
            ...metadata('Original prompt'),
            seed: 42,
            steps: 30,
            cfg: 8,
            sampler: 'DPM++',
        };
        const originalChunks = { parameters: 'raw metadata' };
        const originalState = { isFavorite: false };
        mockGetImageWithFullMetadata.mockResolvedValue({
            ...lightImage,
            metadata: {
                ...originalMetadata,
                positivePrompt: 'Recovered prompt',
            },
            originalMetadata,
            originalChunks,
            originalState,
        });

        render(
            <ImageViewer
                image={lightImage}
                onSetCollectionMembership={vi.fn().mockResolvedValue(true)}
                onClose={vi.fn()}
                onNext={vi.fn()}
                onPrev={vi.fn()}
                onSearch={vi.fn()}
                onToggleFavorite={vi.fn()}
                onOpenSettings={vi.fn()}
                isOpen
            />
        );

        await waitFor(() => {
            const latestProps = mockMetadataSidebar.mock.calls.at(-1)?.[0] as { image: AIImage };
            expect(latestProps.image.originalMetadata).toEqual(originalMetadata);
            expect(latestProps.image.originalChunks).toEqual(originalChunks);
            expect(latestProps.image.originalState).toEqual(originalState);
            expect(latestProps.image.metadata.positivePrompt).toBe('Recovered prompt');
            expect(latestProps.image.metadata).toMatchObject({
                seed: 42,
                steps: 30,
                cfg: 8,
                sampler: 'DPM++',
            });
        });
    });

    // The gallery row has no original, so an edit there takes the values on screen as the original. After an
    // earlier edit those are the edited ones, and the Current/Original switch would disappear.
    it('keeps the stored original when a later edit starts from an already edited gallery row', async () => {
        const originalMetadata = metadata('Original prompt');
        const editedRow = { ...lightImage, metadata: metadata('Edited prompt') };
        mockGetImageWithFullMetadata.mockResolvedValue({ ...editedRow, originalMetadata });
        const view = renderViewer({ image: editedRow });
        await waitFor(() => expect(captures.sidebar?.isLoading).toBe(false));

        view.rerender(
            <ImageViewer
                {...view.props}
                image={{
                    ...editedRow,
                    metadata: { ...editedRow.metadata, negativePrompt: 'Edited negative' },
                    originalMetadata: editedRow.metadata,
                }}
            />
        );

        const shown = captures.sidebar?.image as AIImage;
        expect(shown.metadata.negativePrompt).toBe('Edited negative');
        expect(shown.originalMetadata?.positivePrompt).toBe('Original prompt');
    });

    it('shows the original an edit started from when none is stored', async () => {
        mockGetImageWithFullMetadata.mockResolvedValue(lightImage);
        const view = renderViewer({ image: lightImage });
        await waitFor(() => expect(captures.sidebar?.isLoading).toBe(false));

        view.rerender(
            <ImageViewer
                {...view.props}
                image={{ ...lightImage, metadata: metadata('Edited prompt'), originalMetadata: lightImage.metadata }}
            />
        );

        expect((captures.sidebar?.image as AIImage).originalMetadata).toEqual(lightImage.metadata);
    });

    // A refused prompt edit is put back seconds later, when the user may be typing in the next field (#498).
    it('keeps unsaved text when the saved value of that or another field changes', async () => {
        const props = {
            onSetCollectionMembership: vi.fn().mockResolvedValue(true),
            onClose: vi.fn(),
            onNext: vi.fn(),
            onPrev: vi.fn(),
            onSearch: vi.fn(),
            onToggleFavorite: vi.fn(),
            onOpenSettings: vi.fn(),
            isOpen: true,
        };
        const edited = { ...lightImage, metadata: metadata('Edited prompt'), originalMetadata: lightImage.metadata };
        const view = render(<ImageViewer {...props} image={edited} />);
        await waitFor(() => expect(captures.sidebar?.isLoading).toBe(false));
        act(() => {
            (captures.sidebar?.setNegativePromptValue as (value: string) => void)('half-typed negative');
            (captures.sidebar?.setNotes as (value: string) => void)('half-typed note');
        });

        view.rerender(<ImageViewer {...props} image={lightImage} />);

        expect(captures.sidebar).toMatchObject({
            promptValue: lightImage.metadata.positivePrompt,
            negativePromptValue: 'half-typed negative',
            notes: 'half-typed note',
        });

        act(() => (captures.sidebar?.setPromptValue as (value: string) => void)('newer text'));
        view.rerender(<ImageViewer {...props} image={edited} />);
        expect(captures.sidebar?.promptValue).toBe('newer text');
    });

    // The gallery row does not say that the model was edited; only the full record read on opening does (#676).
    it('shows the original model after reverting an edit made before the viewer opened', async () => {
        const original: AIImage = { ...lightImage, metadata: { ...lightImage.metadata, model: 'original-model' } };
        const edited: AIImage = {
            ...original,
            metadata: { ...original.metadata, model: 'edited-model', overrideModel: 'edited-model' },
            originalMetadata: original.metadata,
        };
        const shownMetadata = () => (captures.sidebar?.image as AIImage).metadata;
        mockGetImageWithFullMetadata.mockResolvedValue(edited);
        const onRevertMetadata = vi.fn(async () => {
            mockGetImageWithFullMetadata.mockResolvedValue({ ...original, originalMetadata: original.metadata });
        });
        renderViewer({ onRevertMetadata });
        await waitFor(() => expect(shownMetadata().overrideModel).toBe('edited-model'));

        await act(async () => (captures.sidebar?.onRevertMetadata as (id: string) => Promise<void>)(lightImage.id));

        await waitFor(() => expect(shownMetadata().overrideModel).toBeUndefined());
        expect(shownMetadata().model).toBe('original-model');
        expect(onRevertMetadata).toHaveBeenCalledWith(lightImage.id);
    });

    // Reading it again would reset the zoom of an image the user did not revert.
    it('does not read the next image again when a revert of the previous one settles late', async () => {
        const next: AIImage = { ...lightImage, id: 'next-image' };
        mockGetImageWithFullMetadata.mockImplementation(async (id: string) => (id === next.id ? next : lightImage));
        let settleRevert: () => void = () => {};
        const onRevertMetadata = vi.fn(() => new Promise<void>((resolve) => (settleRevert = resolve)));
        const readsOfNext = () => mockGetImageWithFullMetadata.mock.calls.filter(([id]) => id === next.id).length;
        const { props, rerender } = renderViewer({ onRevertMetadata });
        const revert = (captures.sidebar?.onRevertMetadata as (id: string) => Promise<void>)(lightImage.id);

        rerender(<ImageViewer {...props} image={next} />);
        await waitFor(() => expect(readsOfNext()).toBe(1));
        await act(async () => {
            settleRevert();
            await revert;
        });

        expect(readsOfNext()).toBe(1);
    });

    it('keeps an Automatic kind reset authoritative over stale full metadata', async () => {
        const staleFullImage: AIImage = {
            ...lightImage,
            detectedSourceKind: 'photograph',
            sourceKindOverride: 'other',
            sourceKind: 'other',
            displayTimestamp: 1,
        };
        mockGetImageWithFullMetadata.mockResolvedValue(staleFullImage);

        const { rerender } = render(
            <ImageViewer
                image={staleFullImage}
                onSetCollectionMembership={vi.fn().mockResolvedValue(true)}
                onClose={vi.fn()}
                onNext={vi.fn()}
                onPrev={vi.fn()}
                onSearch={vi.fn()}
                onToggleFavorite={vi.fn()}
                onOpenSettings={vi.fn()}
                isOpen
            />
        );

        await waitFor(() => expect(mockGetImageWithFullMetadata).toHaveBeenCalled());

        const automaticImage: AIImage = {
            ...staleFullImage,
            sourceKindOverride: undefined,
            sourceKind: 'photograph',
            displayTimestamp: 456_789,
        };
        rerender(
            <ImageViewer
                image={automaticImage}
                onSetCollectionMembership={vi.fn().mockResolvedValue(true)}
                onClose={vi.fn()}
                onNext={vi.fn()}
                onPrev={vi.fn()}
                onSearch={vi.fn()}
                onToggleFavorite={vi.fn()}
                onOpenSettings={vi.fn()}
                isOpen
            />
        );

        await waitFor(() => {
            const latestProps = mockMetadataSidebar.mock.calls.at(-1)?.[0] as { image: AIImage };
            expect(latestProps.image.sourceKindOverride).toBeUndefined();
            expect(latestProps.image.sourceKind).toBe('photograph');
            expect(latestProps.image.displayTimestamp).toBe(456_789);
        });
    });

    it('renders nothing while closed and ignores viewer shortcuts', () => {
        const onNext = vi.fn();
        const { container } = renderViewer({ isOpen: false, onNext });
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
        expect(container.firstChild).toBeNull();
        expect(onNext).not.toHaveBeenCalled();
    });

    it('ignores arrow shortcuts when the active image is outside the current result list', () => {
        const onNext = vi.fn();
        const onPrev = vi.fn();
        renderViewer({ onNext, onPrev, canNavigateNext: false, canNavigatePrevious: false });

        act(() => {
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
        });

        expect(onNext).not.toHaveBeenCalled();
        expect(onPrev).not.toHaveBeenCalled();
    });

    it('handles navigation, actions, theater mode, and input shortcut guards', async () => {
        const onNext = vi.fn();
        const onPrev = vi.fn();
        const onClose = vi.fn();
        const onToggleFavorite = vi.fn();
        const onTogglePin = vi.fn();
        const onToggleSidebar = vi.fn();
        const onDelete = vi.fn();
        const { container } = renderViewer({
            onNext,
            onPrev,
            onClose,
            onToggleFavorite,
            onTogglePin,
            onToggleSidebar,
            onDelete,
        });
        await waitFor(() => expect(mockMetadataSidebar).toHaveBeenCalled());

        for (const key of ['ArrowRight', 'ArrowLeft', 'f', 'p', 'i']) {
            act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key })));
        }
        expect(onNext).toHaveBeenCalled();
        expect(onPrev).toHaveBeenCalled();
        expect(onToggleFavorite).toHaveBeenCalledWith(lightImage.id);
        expect(onTogglePin).toHaveBeenCalledWith(lightImage.id, true);
        expect(onToggleSidebar).toHaveBeenCalled();

        const spaceEvent = new KeyboardEvent('keydown', { key: ' ', cancelable: true });
        act(() => window.dispatchEvent(spaceEvent));
        expect(spaceEvent.defaultPrevented).toBe(true);
        expect(onClose).toHaveBeenCalledOnce();

        const deleteEvent = new KeyboardEvent('keydown', { key: 'Delete', cancelable: true });
        act(() => window.dispatchEvent(deleteEvent));
        expect(deleteEvent.defaultPrevented).toBe(true);
        expect(onDelete).toHaveBeenCalledWith(lightImage.id);

        const backspaceEvent = new KeyboardEvent('keydown', { key: 'Backspace', cancelable: true });
        act(() => window.dispatchEvent(backspaceEvent));
        expect(backspaceEvent.defaultPrevented).toBe(true);
        expect(onDelete).toHaveBeenCalledTimes(2);

        act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z' })));
        expect(container.firstElementChild?.className).toContain('bg-black');
        act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
        expect(container.firstElementChild?.className).not.toContain('bg-black');
        act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
        expect(onClose).toHaveBeenCalled();

        const input = document.createElement('input');
        document.body.appendChild(input);
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        expect(onNext).toHaveBeenCalledTimes(1);
        expect(onDelete).toHaveBeenCalledTimes(2);
        expect(onClose).toHaveBeenCalledTimes(2);
        input.remove();
    });

    it('leaves Space to a focused button on the owner-switch dock above the viewer', async () => {
        const onClose = vi.fn();
        renderViewer({ onClose });
        await waitFor(() => expect(mockMetadataSidebar).toHaveBeenCalled());

        // The dock is portalled to document.body, outside the viewer, while a switch prepares.
        const dock = document.createElement('div');
        dock.setAttribute('data-activity-dock', '');
        const cancel = document.createElement('button');
        cancel.textContent = 'Cancel';
        const inner = document.createElement('span');
        cancel.appendChild(inner);
        dock.appendChild(cancel);
        document.body.appendChild(dock);
        cancel.focus();

        const onButton = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
        act(() => cancel.dispatchEvent(onButton));
        const onButtonChild = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
        act(() => inner.dispatchEvent(onButtonChild));

        // Not prevented, so the browser activates the button; the viewer stays open.
        expect(onButton.defaultPrevented).toBe(false);
        expect(onButtonChild.defaultPrevented).toBe(false);
        expect(onClose).not.toHaveBeenCalled();
        dock.remove();
    });

    // B1 of the #529 closure review: a grid card opens the viewer through a full-card button that keeps focus.
    // Space must still close the viewer, not press that card (or a toolbar button) behind it.
    it('closes on Space while the grid card that opened the viewer keeps focus', async () => {
        const onClose = vi.fn();
        renderViewer({ onClose });
        await waitFor(() => expect(mockMetadataSidebar).toHaveBeenCalled());

        const card = document.createElement('button');
        card.setAttribute('aria-label', 'Open light.png');
        document.body.appendChild(card);
        card.focus();

        const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
        act(() => card.dispatchEvent(space));

        expect(space.defaultPrevented).toBe(true);
        expect(onClose).toHaveBeenCalledOnce();
        card.remove();
    });

    // #668: Enter pressed the card behind the viewer and opened its image again.
    it.each([
        ['an image', {}],
        ['a hidden image', { isMasked: true }],
    ])('takes the focus from the gallery card for %s and gives it back on close', (_state, overrides) => {
        const card = document.createElement('button');
        document.body.appendChild(card);
        card.focus();
        const { unmount } = renderViewer(overrides);

        expect(document.activeElement).toBe(screen.getByRole('dialog'));
        const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        act(() => card.dispatchEvent(enter));
        expect(enter.defaultPrevented).toBe(true);

        unmount();
        expect(document.activeElement).toBe(card);
        card.remove();
    });

    // The viewer opened from Maintenance fills only the workspace, so the sidebar beside it stays usable.
    it('leaves Space to a focused button beside the viewer', () => {
        const onClose = vi.fn();
        renderViewer({ onClose });
        const beside = document.createElement('button');
        document.body.appendChild(beside);
        vi.spyOn(screen.getByRole('dialog'), 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 0, 800, 600));
        vi.spyOn(beside, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 100, 100, 20));

        const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
        act(() => beside.dispatchEvent(space));
        expect(space.defaultPrevented).toBe(false);
        expect(onClose).not.toHaveBeenCalled();
        beside.remove();
    });

    it('lets the AI modal own shortcuts and closes it before the viewer on Escape', () => {
        aiState.value.modalOpen = true;
        const onClose = vi.fn();
        const onDelete = vi.fn();
        const onNext = vi.fn();
        const onToggleFavorite = vi.fn();
        renderViewer({ onClose, onDelete, onNext, onToggleFavorite });

        for (const key of [' ', 'Delete', 'Backspace', 'ArrowRight', 'f', 'z']) {
            act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key })));
        }

        expect(onClose).not.toHaveBeenCalled();
        expect(onDelete).not.toHaveBeenCalled();
        expect(onNext).not.toHaveBeenCalled();
        expect(onToggleFavorite).not.toHaveBeenCalled();

        act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));

        expect(aiState.value.closeModal).toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('leaves every viewer shortcut to the workflow graph while it is open', () => {
        const onClose = vi.fn();
        const onDelete = vi.fn();
        const onNext = vi.fn();
        const onPrev = vi.fn();
        const onToggleFavorite = vi.fn();
        const onTogglePin = vi.fn();
        const onToggleSidebar = vi.fn();
        const { container } = renderViewer({ onClose, onDelete, onNext, onPrev, onToggleFavorite, onTogglePin, onToggleSidebar });
        useWorkflowGraphStore.setState({ open: true });
        try {
            for (const key of [' ', 'Delete', 'Backspace', 'ArrowRight', 'ArrowLeft', 'f', 'p', 'i', 'z', 'Escape']) {
                const event = new KeyboardEvent('keydown', { key, cancelable: true });
                act(() => window.dispatchEvent(event));
                expect(event.defaultPrevented).toBe(false);
            }
        } finally {
            useWorkflowGraphStore.setState({ open: false });
        }

        expect(onClose).not.toHaveBeenCalled();
        expect(onDelete).not.toHaveBeenCalled();
        expect(onNext).not.toHaveBeenCalled();
        expect(onPrev).not.toHaveBeenCalled();
        expect(onToggleFavorite).not.toHaveBeenCalled();
        expect(onTogglePin).not.toHaveBeenCalled();
        expect(onToggleSidebar).not.toHaveBeenCalled();
        expect(container.firstElementChild?.className).not.toContain('bg-black');
    });

    describe('with the workflow graph open', () => {
        beforeEach(() => {
            graphProbe.mounted = true;
        });
        afterEach(() => {
            graphProbe.mounted = false;
            useWorkflowGraphStore.setState({ open: false });
        });

        // The graph, and the picture it floats, live only in the sidebar's subtree: a masked image that is not revealed
        // mounts neither, and its source never reaches the page.
        it('never mounts the graph or its floating image for a masked image that is not revealed', () => {
            const { props } = renderViewer({ isMasked: true });
            expect(screen.queryByTestId('workflow-graph-probe')).toBeNull();
            expect(screen.queryByTestId('graph-float')).toBeNull();
            expect(document.body.innerHTML).not.toContain(props.image.url);
            expect(useWorkflowGraphStore.getState().open).toBe(false);
        });

        it('unmounts the graph and its floating image when the image becomes masked', async () => {
            const view = renderViewer();
            await waitFor(() => expect(screen.getByTestId('workflow-graph-probe')).toBeTruthy());
            expect(screen.getByTestId('graph-float').getAttribute('src')).toBe(view.props.image.url);
            expect(useWorkflowGraphStore.getState().open).toBe(true);

            view.rerender(<ImageViewer {...view.props} isMasked />);
            expect(screen.queryByTestId('workflow-graph-probe')).toBeNull();
            expect(document.body.innerHTML).not.toContain(view.props.image.url);
            expect(useWorkflowGraphStore.getState().open).toBe(false);
        });

        it('unmounts the graph while Privacy Mode waits for its mask index', async () => {
            const view = renderViewer();
            await waitFor(() => expect(screen.getByTestId('workflow-graph-probe')).toBeTruthy());

            viewerSettings.privacyEnabled = true;
            viewerSettings.privacyMaskIndexStatus = 'pending';
            view.rerender(<ImageViewer {...view.props} />);
            expect(screen.queryByTestId('workflow-graph-probe')).toBeNull();
            expect(useWorkflowGraphStore.getState().open).toBe(false);
        });
    });

    it('leaves all viewer shortcuts to an external modal while blocked', () => {
        const onClose = vi.fn();
        const onDelete = vi.fn();
        const onNext = vi.fn();
        const onToggleFavorite = vi.fn();
        renderViewer({ isShortcutBlocked: true, onClose, onDelete, onNext, onToggleFavorite });

        for (const key of [' ', 'Delete', 'Backspace', 'ArrowRight', 'f', 'z', 'Escape']) {
            act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key })));
        }

        expect(onClose).not.toHaveBeenCalled();
        expect(onDelete).not.toHaveBeenCalled();
        expect(onNext).not.toHaveBeenCalled();
        expect(onToggleFavorite).not.toHaveBeenCalled();
    });

    it('forwards sidebar edits, searches, collections, and AI commands', async () => {
        aiState.value.result = 'analysis result';
        const callbacks = {
            onUpdateNotes: vi.fn(),
            onUpdatePrompt: vi.fn(),
            onUpdateNegativePrompt: vi.fn(),
            onUpdateModel: vi.fn(),
            onUpdateTool: vi.fn(),
            onSetCollectionMembership: vi.fn().mockResolvedValue(true),
            onSearch: vi.fn(),
            onRecoverMetadata: vi.fn(),
            onRevertMetadata: vi.fn(),
            onOpenSettings: vi.fn(),
        };
        renderViewer(callbacks);
        await waitFor(() => expect(captures.sidebar).toBeTruthy());
        const sidebar = captures.sidebar as {
            setActiveTab: (tab: 'edit') => void;
            setNotes: (value: string) => void;
            setPromptValue: (value: string) => void;
            setNegativePromptValue: (value: string) => void;
            onUpdateNotes: (id: string, value: string) => void;
            onUpdatePrompt: (id: string, value: string) => void;
            onUpdateNegativePrompt: (id: string, value: string) => void;
            onUpdateModel: (id: string, value: string) => void;
            onUpdateTool: (id: string, value: GeneratorTool) => void;
            onSetCollectionMembership: (id: string, collection: string, shouldBelong: boolean) => Promise<boolean>;
            onSearch: (term: string) => void;
            onRecoverMetadata: () => void;
            onRevertMetadata: (id: string) => void;
            onAIAnalysis: () => void;
            onGenerateVariations: () => void;
            onOpenAIResult: () => void;
        };
        act(() => {
            sidebar.setActiveTab('edit');
            sidebar.setNotes('note');
            sidebar.setPromptValue('prompt');
            sidebar.setNegativePromptValue('negative');
        });
        sidebar.onUpdateNotes('id', 'note');
        sidebar.onUpdatePrompt('id', 'prompt');
        sidebar.onUpdateNegativePrompt('id', 'negative');
        sidebar.onUpdateModel('id', 'Flux');
        sidebar.onUpdateTool('id', GeneratorTool.COMFYUI);
        await sidebar.onSetCollectionMembership('id', 'collection', true);
        sidebar.onSearch('term');
        sidebar.onRecoverMetadata();
        sidebar.onRevertMetadata('id');
        sidebar.onAIAnalysis();
        sidebar.onGenerateVariations();
        sidebar.onOpenAIResult();
        expect(callbacks.onUpdateNotes).toHaveBeenCalledWith('id', 'note');
        expect(callbacks.onUpdatePrompt).toHaveBeenCalledWith('id', 'prompt');
        expect(callbacks.onUpdateNegativePrompt).toHaveBeenCalledWith('id', 'negative');
        expect(callbacks.onUpdateModel).toHaveBeenCalledWith('id', 'Flux');
        expect(callbacks.onUpdateTool).toHaveBeenCalledWith('id', GeneratorTool.COMFYUI);
        expect(callbacks.onSetCollectionMembership).toHaveBeenCalledWith('id', 'collection', true);
        expect(aiState.value.analyzePrompt).toHaveBeenCalledWith('Recovered prompt', callbacks.onOpenSettings);
        expect(aiState.value.generateVariations).toHaveBeenCalledWith('Recovered prompt', callbacks.onOpenSettings);
        expect(aiState.value.openModal).toHaveBeenCalled();
    });

    it('preserves absent mutation callbacks as a read-only viewer contract', async () => {
        renderViewer({
            onToggleFavorite: undefined,
            onTogglePin: undefined,
            onSetCollectionMembership: undefined,
            onUpdateNotes: undefined,
            onUpdatePrompt: undefined,
            onUpdateNegativePrompt: undefined,
            onUpdateModel: undefined,
            onUpdateTool: undefined,
        });

        await waitFor(() => expect(captures.sidebar).toBeTruthy());
        expect(captures.toolbar?.onToggleFavorite).toBeUndefined();
        expect(captures.toolbar?.onTogglePin).toBeUndefined();
        expect(captures.sidebar?.onSetCollectionMembership).toBeUndefined();
        expect(captures.sidebar?.onUpdateNotes).toBeUndefined();
        expect(captures.sidebar?.onUpdatePrompt).toBeUndefined();
        expect(captures.sidebar?.onUpdateNegativePrompt).toBeUndefined();
        expect(captures.sidebar?.onUpdateModel).toBeUndefined();
        expect(captures.sidebar?.onUpdateTool).toBeUndefined();
    });

    it('sorts stacked versions and loads the selected version metadata', async () => {
        const small = { ...lightImage, id: 'small', width: 64, height: 64 };
        const large = { ...lightImage, id: 'large', width: 512, height: 512 };
        const stacked = { ...lightImage, stack: [large, small] };
        mockGetImageWithFullMetadata.mockImplementation(async (id: string) => ({
            ...(id === 'large' ? large : lightImage),
            metadata: metadata(id),
        }));
        renderViewer({ image: stacked });
        await waitFor(() => expect(captures.versions).toBeTruthy());
        const versions = captures.versions as {
            versions: AIImage[];
            onVersionSelect: (id: string) => void;
            activeVersionId: string;
        };
        expect(versions.versions.map((image) => image.id)).toEqual(['small', 'large']);

        act(() => versions.onVersionSelect('large'));
        await waitFor(() => expect(mockGetImageWithFullMetadata).toHaveBeenCalledWith('large'));
        await waitFor(() => {
            const sidebar = captures.sidebar as { image: AIImage };
            expect(sidebar.image.id).toBe('large');
        });
    });

    it('runs toolbar clipboard, external-open, share, toggle, favorite, pin, and delete actions', async () => {
        const clipboardWrite = vi.fn().mockResolvedValue(undefined);
        const clipboardWriteText = vi.fn().mockResolvedValue(undefined);
        const share = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { write: clipboardWrite, writeText: clipboardWriteText },
        });
        Object.defineProperty(navigator, 'share', { configurable: true, value: share });
        copyImageMock
            .mockResolvedValueOnce({ status: 'ok', data: null })
            .mockResolvedValueOnce({ status: 'error', error: 'decode failed' });
        openFileMock
            .mockResolvedValueOnce({ status: 'error', error: 'open unavailable' })
            .mockResolvedValueOnce({ status: 'error', error: 'permission denied' })
            .mockResolvedValueOnce({ status: 'ok' });
        const onToggleFavorite = vi.fn();
        const onTogglePin = vi.fn();
        const onDelete = vi.fn();
        const { container } = renderViewer({ onToggleFavorite, onTogglePin, onDelete });
        await waitFor(() => expect(captures.toolbar).toBeTruthy());
        const toolbar = captures.toolbar as {
            onCopy: () => Promise<void>;
            onOpenExternal: () => Promise<void>;
            onShare: () => void;
            onToggleTheater: () => void;
            onToggleFavorite: () => void;
            onTogglePin: () => void;
            onDelete: () => void;
        };

        // Copy goes through the native command with the image's library path, and
        // both outcomes are visible to the user (the old path failed silently).
        await toolbar.onCopy();
        expect(copyImageMock).toHaveBeenCalledWith(lightImage.id);
        expect(toastMock).toHaveBeenNthCalledWith(1, 'Image copied to clipboard', 'success');
        await toolbar.onCopy();
        expect(toastMock).toHaveBeenNthCalledWith(2, "Couldn't copy the image: decode failed", 'error');
        expect(clipboardWrite).not.toHaveBeenCalled();
        expect(clipboardWriteText).not.toHaveBeenCalled();

        await toolbar.onOpenExternal();
        await toolbar.onOpenExternal();
        await toolbar.onOpenExternal();
        expect(toastMock).toHaveBeenNthCalledWith(3, 'open unavailable', 'info');
        expect(toastMock).toHaveBeenNthCalledWith(4, 'permission denied', 'error');
        toolbar.onShare();
        expect(share).toHaveBeenCalledWith({ title: lightImage.filename, url: lightImage.url });
        act(() => {
            toolbar.onToggleFavorite();
            toolbar.onTogglePin();
        });
        toolbar.onDelete();
        expect(onToggleFavorite).toHaveBeenCalledWith(lightImage.id);
        expect(onTogglePin).toHaveBeenCalledWith(lightImage.id, true);
        expect(onDelete).toHaveBeenCalledWith(lightImage.id);
        act(() => toolbar.onToggleTheater());
        expect(container.firstElementChild?.className).toContain('bg-black');
        const canvas = captures.canvas as { onToggleTheater: () => void };
        act(() => canvas.onToggleTheater());
        expect(container.firstElementChild?.className).not.toContain('bg-black');

        const modal = captures.aiModal as { onCopy: (text: string) => Promise<void> };
        await modal.onCopy('AI text');
        expect(clipboardWriteText).toHaveBeenCalledWith('AI text');
        vi.unstubAllGlobals();
    });

    it('omits sharing, pinning, and deletion when browser or callbacks are unavailable', () => {
        Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
        renderViewer();
        const toolbar = captures.toolbar as {
            onShare: () => void;
            onTogglePin?: () => void;
            onDelete?: () => void;
        };
        toolbar.onShare();
        expect(toolbar.onTogglePin).toBeUndefined();
        expect(toolbar.onDelete).toBeUndefined();
    });

    it('hides controls and status HUD on timers and reveals them on movement and actions', async () => {
        vi.useFakeTimers();
        const onToggleFavorite = vi.fn();
        const { container } = renderViewer({ isSidebarOpen: false, onToggleFavorite });
        await act(async () => Promise.resolve());
        const leftArea = container.querySelector('[data-testid="viewer-toolbar"]')?.parentElement as HTMLElement;

        act(() => vi.advanceTimersByTime(3000));
        expect((captures.toolbar as { showControls: boolean }).showControls).toBe(false);
        fireEvent.mouseMove(leftArea);
        act(() => vi.advanceTimersByTime(2999));
        expect((captures.toolbar as { showControls: boolean }).showControls).toBe(true);
        act(() => vi.advanceTimersByTime(1));
        expect((captures.toolbar as { showControls: boolean }).showControls).toBe(false);

        const toolbar = captures.toolbar as { onToggleFavorite: () => void };
        act(() => toolbar.onToggleFavorite());
        expect(onToggleFavorite).toHaveBeenCalled();
        act(() => vi.advanceTimersByTime(2000));
        expect(container.querySelector('[role="status"]')).toBeNull();
    });

    it('handles metadata loading failures and forwards AI errors to toast', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mockGetImageWithFullMetadata.mockRejectedValue(new Error('metadata failed'));
        renderViewer();

        await waitFor(() => expect(captures.sidebar?.isLoading).toBe(false));
        const config = captures.aiConfig as { onError: (message: string) => void };
        config.onError('AI failed');
        expect(toastMock).toHaveBeenCalledWith('AI failed', 'error');
        warnSpy.mockRestore();
    });

    it('handles active HUD styling, empty buffers, override models, null metadata, and missing versions', async () => {
        vi.useFakeTimers();
        const version = { ...lightImage, id: 'version', width: 10, height: 10 };
        const image: AIImage = {
            ...lightImage,
            isFavorite: false,
            isPinned: true,
            notes: undefined,
            metadata: { ...metadata(''), negativePrompt: '', overrideModel: 'Override Model' },
            stack: [version],
        };
        mockGetImageWithFullMetadata.mockResolvedValue(null);
        const { container } = renderViewer({ image });
        await act(async () => Promise.resolve());
        expect(container.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('not liked, pinned');
        const sidebar = captures.sidebar as {
            notes: string;
            promptValue: string;
            negativePromptValue: string;
            image: AIImage;
        };
        expect(sidebar).toMatchObject({ notes: '', promptValue: '', negativePromptValue: '' });
        expect(sidebar.image.metadata.overrideModel).toBe('Override Model');

        const selector = captures.versions as { onVersionSelect: (id: string) => void };
        act(() => selector.onVersionSelect('missing-version'));
        await act(async () => Promise.resolve());
        expect((captures.sidebar as { image: AIImage }).image.id).toBe(lightImage.id);

        act(() => vi.advanceTimersByTime(1600));
        const status = container.querySelector('[role="status"]');
        expect(status).toBeTruthy();
        expect(status?.querySelector('.opacity-0')).toBeTruthy();
    });

    it('starts a mouse-hide timer when controls have no existing timer', () => {
        vi.useFakeTimers();
        const { container } = renderViewer({ isSidebarOpen: true });
        const leftArea = container.querySelector('[data-testid="viewer-toolbar"]')?.parentElement as HTMLElement;
        fireEvent.mouseMove(leftArea);
        act(() => vi.advanceTimersByTime(3000));
        expect((captures.toolbar as { showControls: boolean }).showControls).toBe(false);
    });

    it('preserves a reactive override model while merging matching full metadata', async () => {
        const image: AIImage = {
            ...lightImage,
            metadata: { ...lightImage.metadata, overrideModel: 'Reactive Override' },
        };
        mockGetImageWithFullMetadata.mockResolvedValue({
            ...lightImage,
            metadata: { ...lightImage.metadata, model: 'Persisted Model' },
        });
        renderViewer({ image });

        await waitFor(() => {
            const sidebar = captures.sidebar as { image: AIImage };
            expect(sidebar.image.metadata).toMatchObject({
                model: 'Persisted Model',
                overrideModel: 'Reactive Override',
            });
        });
    });

    it('announces and styles a favorite-only image', () => {
        const { container } = renderViewer({
            image: { ...lightImage, isFavorite: true, isPinned: false },
        });
        const status = container.querySelector('[role="status"]');
        expect(status?.getAttribute('aria-label')).toBe('liked, not pinned');
        expect(status?.querySelector('.fill-current')).toBeTruthy();
    });
});

// #407: these resets happen during render, so no committed frame shows the previous state.
describe('ImageViewer first committed frame after a change', () => {
    const baseProps = (): React.ComponentProps<typeof ImageViewer> => ({
        image: lightImage,
        onClose: vi.fn(),
        onNext: vi.fn(),
        onPrev: vi.fn(),
        onSearch: vi.fn(),
        onToggleFavorite: vi.fn(),
        onOpenSettings: vi.fn(),
        isOpen: true,
    });

    /** Renders the viewer in a Profiler and records `probe()` after every commit. */
    const renderWithCommitLog = <T,>(props: React.ComponentProps<typeof ImageViewer>, probe: () => T) => {
        const commits: T[] = [];
        const ui = (next: React.ComponentProps<typeof ImageViewer>) => (
            <React.Profiler id="image-viewer" onRender={() => commits.push(probe())}>
                <ImageViewer {...next} />
            </React.Profiler>
        );
        const view = render(ui(props));
        return { ...view, commits, rerenderWith: (next: React.ComponentProps<typeof ImageViewer>) => view.rerender(ui(next)) };
    };

    beforeEach(() => {
        vi.clearAllMocks();
        viewerSettings.privacyEnabled = false;
        viewerSettings.privacyMaskIndexStatus = 'ready';
        Object.keys(captures).forEach((key) => {
            captures[key as keyof typeof captures] = null;
        });
        aiState.value.modalOpen = false;
        mockGetImageWithFullMetadata.mockResolvedValue(lightImage);
    });

    afterEach(() => {
        endOwnerSwitchForTest();
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    it('requests only the next image after stepping away from a selected version', async () => {
        const large = { ...lightImage, id: 'large', width: 512, height: 512 };
        const props = { ...baseProps(), image: { ...lightImage, stack: [large] } };
        const view = renderWithCommitLog(props, () => null);
        act(() => (captures.versions as { onVersionSelect: (id: string) => void }).onVersionSelect('large'));
        await waitFor(() => expect(mockGetImageWithFullMetadata).toHaveBeenCalledWith('large'));
        mockGetImageWithFullMetadata.mockClear();

        view.rerenderWith({ ...props, image: { ...lightImage, id: 'next' } });
        await act(async () => Promise.resolve());

        expect(mockGetImageWithFullMetadata.mock.calls).toEqual([['next']]);
    });

    // The Workflow tab waits for this state to end, so a load that brings nothing must end it too.
    it.each([
        ['fails', () => Promise.reject(new Error('read failed'))],
        ['finds no record', () => Promise.resolve(null)],
    ])('stops loading when the full read %s', async (_, read) => {
        mockGetImageWithFullMetadata.mockImplementation(read);
        renderWithCommitLog(baseProps(), () => null);
        expect(captures.sidebar?.isLoading).toBe(true);

        await waitFor(() => expect(captures.sidebar?.isLoading).toBe(false));
    });

    it('opens during an owner switch without a loading frame', async () => {
        startOwnerSwitchForTest();
        const view = renderWithCommitLog(baseProps(), () => captures.sidebar?.isLoading);
        await act(async () => Promise.resolve());

        expect(view.commits.length).toBeGreaterThan(0);
        expect(view.commits).not.toContain(true);
    });

    it('shows loading in the first frame after an owner switch ends', async () => {
        mockGetImageWithFullMetadata.mockReturnValue(new Promise(() => undefined));
        startOwnerSwitchForTest();
        const view = renderWithCommitLog(baseProps(), () => captures.sidebar?.isLoading);
        await act(async () => Promise.resolve());
        view.commits.length = 0;

        act(() => endOwnerSwitchForTest());

        expect(view.commits[0]).toBe(true);
        expect(mockGetImageWithFullMetadata).toHaveBeenCalledWith(lightImage.id);
    });

    // The previous image's details stay until the next ones arrive (#525), but the two are never mixed in one frame.
    it('shows notes and prompts only with the image they belong to after a step', async () => {
        const first: AIImage = { ...lightImage, notes: 'first notes', metadata: metadata('first prompt') };
        const next: AIImage = { ...lightImage, id: 'next', notes: 'next notes', metadata: metadata('next prompt') };
        const props = { ...baseProps(), image: first };
        const view = renderWithCommitLog(props, () => ({
            id: (captures.sidebar?.image as AIImage).id,
            notes: captures.sidebar?.notes,
            prompt: captures.sidebar?.promptValue,
        }));
        await act(async () => Promise.resolve());
        view.commits.length = 0;

        view.rerenderWith({ ...props, image: next });
        await act(async () => Promise.resolve());

        const ofFirst = { id: lightImage.id, notes: 'first notes', prompt: 'first prompt' };
        const ofNext = { id: 'next', notes: 'next notes', prompt: 'next prompt' };
        expect(view.commits[0]).toEqual(ofFirst);
        expect(view.commits.at(-1)).toEqual(ofNext);
        for (const commit of view.commits) expect([ofFirst, ofNext]).toContainEqual(commit);
    });

    it('gates a masked image in the first frame after its reveal grant is withdrawn', async () => {
        const props = { ...baseProps(), isMasked: true, initiallyRevealed: true };
        const view = renderWithCommitLog(props, () => screen.queryByTestId('image-canvas') !== null);
        await act(async () => Promise.resolve());
        expect(screen.getByTestId('image-canvas')).toBeTruthy();
        view.commits.length = 0;

        view.rerenderWith({ ...props, initiallyRevealed: false });

        expect(view.commits.length).toBeGreaterThan(0);
        expect(view.commits).not.toContain(true);
        expect(screen.getByRole('button', { name: 'Reveal image' })).toBeTruthy();
    });

    it('shows the status HUD in the first frame after a step', async () => {
        vi.useFakeTimers();
        const view = renderWithCommitLog(baseProps(), () => document.querySelector('[role="status"]') !== null);
        await act(async () => Promise.resolve());
        act(() => vi.advanceTimersByTime(1600));
        expect(document.querySelector('[role="status"]')).toBeNull();
        view.commits.length = 0;

        view.rerenderWith({ ...baseProps(), image: { ...lightImage, id: 'next' } });

        expect(view.commits[0]).toBe(true);
        act(() => vi.advanceTimersByTime(1600));
        expect(document.querySelector('[role="status"]')).toBeNull();
    });

    it('shows the controls in the first frame after leaving theater mode', async () => {
        vi.useFakeTimers();
        const view = renderWithCommitLog({ ...baseProps(), isSidebarOpen: true }, () => captures.toolbar?.showControls);
        await act(async () => Promise.resolve());
        const leftArea = screen.getByTestId('viewer-toolbar').parentElement as HTMLElement;
        fireEvent.mouseMove(leftArea);
        act(() => vi.advanceTimersByTime(3000));
        act(() => (captures.toolbar as { onToggleTheater: () => void }).onToggleTheater());
        expect(captures.toolbar?.showControls).toBe(false);
        view.commits.length = 0;

        act(() => (captures.toolbar as { onToggleTheater: () => void }).onToggleTheater());

        expect(view.commits[0]).toBe(true);
    });
});
