import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '../../../../test/testUtils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GeneratorTool, type VideoAsset } from '../../../../types';
import { VideoViewer } from '../VideoViewer';
import { endOwnerSwitchForTest, OWNER_SWITCH_TOAST, startOwnerSwitchForTest } from '../../../../test/ownerSwitch';
import { useWorkflowGraphStore } from '../../../../stores/workflowGraphStore';

const mocks = vi.hoisted(() => ({
    updateVideoPlaybackStatus: vi.fn().mockResolvedValue(undefined),
    openFileInDefaultApp: vi.fn().mockResolvedValue({ status: 'ok', data: null }),
    prepareVideoPlayback: vi.fn().mockResolvedValue({ status: 'ok', data: 'C:/videos/clip.mp4' }),
    exportAssetOriginal: vi.fn(),
    open: vi.fn(),
    convertFileSrc: vi.fn((path: string) => `asset://localhost/${path}`),
    getCollectionsForImage: vi.fn().mockResolvedValue([]),
    getImageWithFullMetadata: vi.fn(),
    addToast: vi.fn(),
    settings: { viewerPreferredTab: 'details' as 'details' | 'metadata' | 'workflow' },
    setViewerTab: vi.fn(),
    settingsListeners: new Set<() => void>(),
}));

vi.mock('../../../../services/db/imageRepo', () => ({
    getImageWithFullMetadata: mocks.getImageWithFullMetadata,
    updateVideoPlaybackStatus: mocks.updateVideoPlaybackStatus,
}));
vi.mock('../../../../services/db/collectionRepo', () => ({
    getCollectionsForImage: mocks.getCollectionsForImage,
}));
vi.mock('../../../../services/osOpen', () => ({
    openFileInDefaultApp: mocks.openFileInDefaultApp,
}));
vi.mock('../../../../hooks/useToast', () => ({
    useToast: () => ({ addToast: mocks.addToast }),
}));
vi.mock('@tauri-apps/api/core', () => ({
    convertFileSrc: mocks.convertFileSrc,
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({
    open: mocks.open,
}));
vi.mock('../../../../stores/collectionStore', () => ({
    useCollectionStore: (selector: (state: { collections: Array<{ id: string; name: string }> }) => unknown) =>
        selector({ collections: [{ id: 'collection-1', name: 'Favorites set' }] }),
}));
vi.mock('../../../../stores/settingsStore', () => ({
    useSettingsStore: (
        selector: (state: { settings: typeof mocks.settings; isLoaded: boolean; setSettings: typeof mocks.setViewerTab }) => unknown
    ) => {
        const state = {
            settings: mocks.settings,
            isLoaded: true,
            setSettings: mocks.setViewerTab,
        };
        return React.useSyncExternalStore(
            (listener) => {
                mocks.settingsListeners.add(listener);
                return () => mocks.settingsListeners.delete(listener);
            },
            () => selector(state),
            () => selector(state)
        );
    },
}));
vi.mock('../../../../bindings', () => ({
    commands: {
        exportAssetOriginal: mocks.exportAssetOriginal,
        prepareVideoPlayback: mocks.prepareVideoPlayback,
    },
}));

const video: VideoAsset = {
    id: 'C:/videos/clip.mp4',
    url: 'asset://localhost/C:/videos/clip.mp4',
    thumbnailUrl: 'poster.webp',
    thumbnailSource: 'ambit-video-v1',
    filename: 'clip.mp4',
    timestamp: 1,
    width: 1920,
    height: 1080,
    isFavorite: false,
    isPinned: false,
    mediaType: 'video',
    mediaContainer: 'MPEG-4',
    durationMs: 2_500,
    videoCodec: 'AVC',
    audioPresent: true,
    audioCodec: 'AAC',
    rotationDegrees: 0,
    probeStatus: 'ready',
    playbackStatus: 'unknown',
    metadata: {
        tool: GeneratorTool.UNKNOWN,
        model: 'Unknown',
        steps: 0,
        cfg: 0,
        sampler: 'Unknown',
        positivePrompt: '',
        negativePrompt: '',
        generationMode: 'text_to_video',
        fieldSources: {
            generationMode: 'trusted_sidecar',
            model: 'trusted_sidecar',
            positivePrompt: 'trusted_sidecar',
            negativePrompt: 'trusted_sidecar',
        },
    },
};

const setup = (isMasked = false, videoOverrides: Partial<VideoAsset> = {}, initiallyRevealed = false) => {
    const props: React.ComponentProps<typeof VideoViewer> = {
        video: { ...video, ...videoOverrides },
        isMasked,
        initiallyRevealed,
        onClose: vi.fn(),
        onNext: vi.fn(),
        onPrev: vi.fn(),
        onToggleFavorite: vi.fn(),
        onTogglePin: vi.fn(),
        onDelete: vi.fn(),
        onUpdateNotes: vi.fn(),
        onUpdatePrompt: vi.fn(),
        onUpdateNegativePrompt: vi.fn(),
        onUpdateModel: vi.fn(),
        onUpdateTool: vi.fn(),
        onUpdateGenerationMode: vi.fn(),
        onRevertMetadata: vi.fn(),
        onSearch: vi.fn(),
        onSetCollectionMembership: vi.fn().mockResolvedValue(true),
    };
    return { ...render(<VideoViewer {...props} />), props };
};

describe('VideoViewer', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getCollectionsForImage.mockResolvedValue([]);
        mocks.getImageWithFullMetadata.mockResolvedValue(video);
        mocks.prepareVideoPlayback.mockResolvedValue({ status: 'ok', data: 'C:/videos/clip.mp4' });
        mocks.settings.viewerPreferredTab = 'details';
        mocks.settingsListeners.clear();
        mocks.setViewerTab.mockReset();
        mocks.setViewerTab.mockImplementation((update: { viewerPreferredTab: 'details' | 'metadata' | 'workflow' }) => {
            mocks.settings.viewerPreferredTab = update.viewerPreferredTab;
            mocks.settingsListeners.forEach((listener) => listener());
        });
    });

    it('opens new video viewers on Details and persists an explicit tab selection', async () => {
        const view = setup();

        expect(screen.getByRole('tab', { name: 'Details' }).getAttribute('aria-selected')).toBe('true');
        expect(screen.getByText('Duration')).toBeTruthy();
        expect(screen.queryByRole('heading', { name: 'Video' })).toBeNull();

        await waitFor(() => expect((screen.getByRole('button', { name: 'Favorites set' }) as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));
        expect(mocks.setViewerTab).toHaveBeenCalledWith({ viewerPreferredTab: 'metadata' });
        view.rerender(<VideoViewer {...view.props} video={{ ...view.props.video, id: 'C:/videos/next.mp4' }} />);
        await waitFor(() => expect(mocks.getImageWithFullMetadata).toHaveBeenCalledWith('C:/videos/next.mp4'));
        expect(screen.getByRole('tab', { name: 'Metadata' }).getAttribute('aria-selected')).toBe('true');
    });

    it('does not create or scope a player before a masked video is revealed', async () => {
        setup(true);

        const dialog = screen.getByRole('dialog', { name: 'Hidden video' });
        expect(screen.queryByText(video.filename)).toBeNull();
        expect(screen.queryByLabelText(new RegExp(video.filename))).toBeNull();
        expect(screen.queryByRole('application')).toBeNull();
        expect(document.querySelector('video')).toBeNull();
        expect(mocks.prepareVideoPlayback).not.toHaveBeenCalled();
        expect(mocks.convertFileSrc).not.toHaveBeenCalled();
        expect(mocks.getImageWithFullMetadata).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Reveal video' }));
        expect(document.querySelector('video')).toBeNull();
        await waitFor(() => expect(document.querySelector('video')?.getAttribute('src')).toContain('clip.mp4'));
        expect(screen.getByRole('dialog', { name: `Video viewer: ${video.filename}` })).toBe(dialog);
        expect(screen.getByText(video.filename)).toBeTruthy();
        expect(mocks.prepareVideoPlayback).toHaveBeenCalledWith(video.id);
        expect(mocks.convertFileSrc).toHaveBeenCalledWith('C:/videos/clip.mp4');
        expect(mocks.getImageWithFullMetadata).toHaveBeenCalledWith(video.id);
    });

    it('keeps a locally revealed masked video visible across metadata updates', async () => {
        const view = setup(true);
        fireEvent.click(screen.getByRole('button', { name: 'Reveal video' }));
        await waitFor(() => expect(document.querySelector('video')).not.toBeNull());

        view.rerender(
            <VideoViewer
                {...view.props}
                video={{
                    ...view.props.video,
                    metadata: { ...view.props.video.metadata, generationMode: 'guided_video' },
                }}
            />
        );

        expect(screen.queryByRole('button', { name: 'Reveal video' })).toBeNull();
        expect(document.querySelector('video')).not.toBeNull();
    });

    it('loads full video evidence on demand for lightweight gallery rows', async () => {
        const lightVideo: VideoAsset = {
            ...video,
            metadata: {
                ...video.metadata,
                generationMode: undefined,
                fieldSources: undefined,
                loras: [],
            },
        };
        mocks.getImageWithFullMetadata.mockResolvedValueOnce({
            ...video,
            metadata: { ...video.metadata, loras: ['full-evidence-lora'] },
        });
        setup(false, lightVideo);

        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));

        await waitFor(() => expect((screen.getByLabelText('Generation mode') as HTMLSelectElement).value).toBe('text_to_video'));
        expect(screen.getAllByRole('button', { name: 'Source: trusted sidecar' }).length).toBeGreaterThan(0);
        expect(screen.getByText('full-evidence-lora')).toBeTruthy();
    });

    it('hides empty resource sections instead of rendering empty-state cards', () => {
        setup();
        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));

        expect(screen.queryByText('LoRAs')).toBeNull();
        expect(screen.queryByText('ControlNets')).toBeNull();
        expect(screen.queryByText('IP adapters')).toBeNull();
        expect(screen.queryByText('Resources')).toBeNull();
        expect(screen.queryByText('None detected')).toBeNull();
    });

    it('keeps disclosure choices while navigating within one viewer session', () => {
        const view = setup();
        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));
        const disclosure = screen.getByRole('button', { name: 'Generation parameters' });
        fireEvent.click(disclosure);
        expect(disclosure.getAttribute('aria-expanded')).toBe('false');

        view.rerender(<VideoViewer {...view.props} video={{ ...view.props.video, id: 'C:/videos/next.mp4', filename: 'next.mp4' }} />);

        expect(screen.getByRole('button', { name: 'Generation parameters' }).getAttribute('aria-expanded')).toBe('false');
    });

    it('does not reuse workflow inspector state while navigating between videos', () => {
        const firstWorkflow = JSON.stringify({ nodes: [{ id: 'first', type: 'FirstVideoNode', inputs: {} }] });
        const secondWorkflow = JSON.stringify({ nodes: [{ id: 'second', type: 'SecondVideoNode', inputs: {} }] });
        const view = setup(false, { metadata: { ...video.metadata, workflowJson: firstWorkflow } });
        fireEvent.click(screen.getByRole('tab', { name: 'Workflow' }));
        expect(screen.getAllByText('FirstVideoNode')).toHaveLength(2);

        view.rerender(
            <VideoViewer
                {...view.props}
                video={{
                    ...view.props.video,
                    id: 'C:/videos/next.mp4',
                    metadata: { ...view.props.video.metadata, workflowJson: secondWorkflow },
                }}
            />
        );

        expect(screen.queryAllByText('FirstVideoNode')).toHaveLength(0);
        expect(screen.getAllByText('SecondVideoNode')).toHaveLength(2);
    });

    it('does not reuse playback or editable drafts while navigating to another video', async () => {
        const view = setup(false, {
            notes: 'first notes',
            metadata: { ...video.metadata, positivePrompt: 'first prompt' },
        });
        await waitFor(() => expect(document.querySelector('video')?.getAttribute('src')).toContain('clip.mp4'));

        let resolveNextPlayback: ((value: { status: 'ok'; data: string }) => void) | undefined;
        mocks.prepareVideoPlayback.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveNextPlayback = resolve;
                })
        );
        const nextVideo: VideoAsset = {
            ...view.props.video,
            id: 'C:/videos/next.mp4',
            filename: 'next.mp4',
            notes: 'next notes',
            metadata: { ...view.props.video.metadata, positivePrompt: 'next prompt' },
        };
        view.rerender(<VideoViewer {...view.props} video={nextVideo} />);

        expect(document.querySelector('video')).toBeNull();
        expect(screen.getByText(/Preparing secure playback/)).toBeTruthy();
        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));
        expect((screen.getByLabelText('Positive prompt') as HTMLTextAreaElement).value).toBe('next prompt');
        fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
        expect((screen.getByLabelText('Notes') as HTMLTextAreaElement).value).toBe('next notes');

        resolveNextPlayback?.({ status: 'ok', data: 'C:/videos/next.mp4' });
        await waitFor(() => expect(document.querySelector('video')?.getAttribute('src')).toContain('next.mp4'));
    });

    it.each([
        ['loras', 'motion-detail.safetensors (0.75)', 'motion-detail', 'lora:motion-detail'],
        ['controlNets', 'canny-video.safetensors', 'canny-video', 'cn:canny-video'],
        ['ipAdapters', 'reference-face.pt', 'reference-face', 'ip:reference-face'],
    ] as const)('filters the gallery from populated %s chips', (field, value, chipName, expectedSearch) => {
        const { props } = setup(false, {
            metadata: {
                ...video.metadata,
                [field]: [value],
            },
        });
        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));
        fireEvent.click(screen.getByRole('button', { name: new RegExp(chipName) }));

        expect(props.onSearch).toHaveBeenCalledWith(expectedSearch);
        expect(props.onClose).toHaveBeenCalledOnce();
    });

    it('renders resource chips as inert when gallery search is unavailable', () => {
        setup(false, {
            metadata: { ...video.metadata, loras: ['motion-detail'] },
        }).rerender(
            <VideoViewer
                video={{ ...video, metadata: { ...video.metadata, loras: ['motion-detail'] } }}
                isMasked={false}
                onClose={vi.fn()}
                onNext={vi.fn()}
                onPrev={vi.fn()}
                onToggleFavorite={vi.fn()}
                onSetCollectionMembership={vi.fn().mockResolvedValue(true)}
            />
        );
        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));

        expect(screen.getByText('motion-detail')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'motion-detail' })).toBeNull();
    });

    it('uses a card reveal grant without showing a second viewer gate', async () => {
        setup(true, {}, true);

        expect(screen.queryByRole('button', { name: 'Reveal video' })).toBeNull();
        await waitFor(() => expect(document.querySelector('video')?.getAttribute('src')).toContain('clip.mp4'));
        expect(mocks.prepareVideoPlayback).toHaveBeenCalledOnce();
    });

    it('records decode success and renders an external fallback after a playback error', async () => {
        setup();
        const player = await waitFor(() => {
            const element = document.querySelector('video') as HTMLVideoElement | null;
            expect(element).not.toBeNull();
            return element as HTMLVideoElement;
        });

        fireEvent.canPlay(player);
        expect(mocks.updateVideoPlaybackStatus).toHaveBeenCalledWith(video.id, 'playable');

        fireEvent.error(player);
        expect(await screen.findByText('Playback unavailable here')).toBeTruthy();
        expect(mocks.updateVideoPlaybackStatus).toHaveBeenCalledWith(video.id, 'external_required');
    });

    it('uses the shared subdued toolbar controls and text-only viewer tabs', () => {
        setup(false, { isFavorite: true, isPinned: true });

        const favorite = screen.getByRole('button', { name: 'Remove from Favorites' });
        expect(favorite.getAttribute('aria-pressed')).toBe('true');
        expect(favorite.className).toContain('text-white/50');

        const pin = screen.getByRole('button', { name: 'Unpin' });
        expect(pin.getAttribute('aria-pressed')).toBe('true');
        expect(pin.className).toContain('text-sage-400');

        const open = screen.getByRole('button', { name: 'Open in Default App' });
        fireEvent.focus(open);
        expect(screen.getByRole('tooltip').textContent).toBe('Open in Default App');

        expect(screen.getByRole('tablist', { name: 'Video viewer sections' })).toBeTruthy();
        expect(screen.getByRole('tab', { name: 'Workflow' }).querySelector('svg')).toBeNull();
    });

    it('explains a missing source without preparing playback or offering file actions', () => {
        setup(false, { isMissing: true, playbackStatus: 'playable' });

        expect(screen.getByText('Source file missing')).toBeTruthy();
        expect(screen.getByText(/Restore the file at its original location/)).toBeTruthy();
        expect(mocks.prepareVideoPlayback).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: 'Open in Default App' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Export Original' })).toBeNull();
        expect(screen.queryByText('Open externally')).toBeNull();
    });

    it('exports the original and hides the Windows verbatim prefix in the toast', async () => {
        mocks.open.mockResolvedValueOnce('C:/exports');
        mocks.exportAssetOriginal.mockResolvedValueOnce({
            status: 'ok',
            data: {
                assetId: video.id,
                outputPath: '//?/C:/exports/clip.mp4',
                bytesCopied: 2_500,
            },
        });
        setup();

        fireEvent.click(screen.getByRole('button', { name: 'Export Original' }));

        await waitFor(() => expect(mocks.exportAssetOriginal).toHaveBeenCalledWith(video.id, 'C:/exports'));
        expect(mocks.addToast).toHaveBeenCalledWith('Exported C:/exports/clip.mp4', 'success');
    });

    // #527: export reads the owner-scoped view, which already follows the target owner during a switch.
    it('refuses Export Original while an InvokeAI owner switch is pending, before asking for a folder', () => {
        setup();
        startOwnerSwitchForTest();
        try {
            fireEvent.click(screen.getByRole('button', { name: 'Export Original' }));
            expect(mocks.addToast).toHaveBeenCalledWith(OWNER_SWITCH_TOAST, 'info');
            expect(mocks.open).not.toHaveBeenCalled();
            expect(mocks.exportAssetOriginal).not.toHaveBeenCalled();
        } finally {
            endOwnerSwitchForTest();
        }
    });

    it('persists notes and collection membership through generic asset actions', async () => {
        const { props } = setup();
        fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
        const notes = screen.getByLabelText('Notes');
        fireEvent.change(notes, { target: { value: 'Useful motion reference' } });
        fireEvent.blur(notes);
        expect(props.onUpdateNotes).toHaveBeenCalledWith(video.id, 'Useful motion reference');

        const membership = screen.getByRole('button', { name: 'Favorites set' }) as HTMLButtonElement;
        await waitFor(() => expect(membership.disabled).toBe(false));
        fireEvent.click(membership);
        await waitFor(() => expect(props.onSetCollectionMembership).toHaveBeenCalledWith(video.id, 'collection-1', true));
    });

    it('does not persist unchanged blur values as user edits', () => {
        const { props } = setup();

        fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
        fireEvent.blur(screen.getByLabelText('Notes'));
        expect(props.onUpdateNotes).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));
        fireEvent.blur(screen.getByLabelText('Positive prompt'));
        fireEvent.blur(screen.getByLabelText('Negative prompt'));

        expect(props.onUpdateModel).not.toHaveBeenCalled();
        expect(props.onUpdatePrompt).not.toHaveBeenCalled();
        expect(props.onUpdateNegativePrompt).not.toHaveBeenCalled();
    });

    it('presents an unresolved model hash without saving it as an override', async () => {
        const view = setup(false, {
            metadata: { ...video.metadata, model: 'Unknown', modelHash: 'f8bb2922e1' },
        });

        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));
        await waitFor(() => expect(screen.getByText('f8bb2922e1')).toBeTruthy());
        expect(screen.getByText('Unresolved hash')).toBeTruthy();
        expect(screen.queryByText('Model Hash')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Edit Model' }));
        expect((screen.getByRole('combobox', { name: 'Search models' }) as HTMLInputElement).value).toBe('');
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(view.props.onUpdateModel).not.toHaveBeenCalled();

        view.rerender(
            <VideoViewer
                {...view.props}
                video={{
                    ...view.props.video,
                    metadata: { ...view.props.video.metadata, model: 'Resolved model', modelHash: 'f8bb2922e1' },
                }}
            />
        );
        await waitFor(() => expect(screen.getByText('Resolved model')).toBeTruthy());
        expect(screen.queryByText('Unresolved hash')).toBeNull();
        expect(screen.getByText('Model Hash').parentElement?.textContent).toContain('f8bb2922e1');
    });

    it('discards metadata editor drafts when navigating between videos with equal values', async () => {
        const view = setup(false, {
            metadata: { ...video.metadata, tool: GeneratorTool.COMFYUI, model: 'Shared Model' },
        });

        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Edit Generation Tool' })).toBeTruthy());
        fireEvent.click(screen.getByRole('button', { name: 'Edit Generation Tool' }));
        fireEvent.change(screen.getByRole('combobox', { name: 'Generator software' }), { target: { value: GeneratorTool.INVOKEAI } });
        view.rerender(<VideoViewer {...view.props} video={{ ...view.props.video, id: 'C:/videos/next.mp4' }} />);
        await waitFor(() => expect(screen.getByRole('button', { name: 'Edit Generation Tool' })).toBeTruthy());
        expect(screen.queryByRole('button', { name: /save/i })).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Edit Model' }));
        fireEvent.click(screen.getByRole('option', { name: /Custom model/i }));
        fireEvent.change(screen.getByLabelText('Custom model name'), { target: { value: 'Unsaved Model' } });
        view.rerender(<VideoViewer {...view.props} video={{ ...view.props.video, id: 'C:/videos/third.mp4' }} />);
        await waitFor(() => expect(screen.getByRole('button', { name: 'Edit Model' })).toBeTruthy());
        expect(screen.queryByLabelText('Custom model name')).toBeNull();
        expect(view.props.onUpdateTool).not.toHaveBeenCalled();
        expect(view.props.onUpdateModel).not.toHaveBeenCalled();
    });

    // A refused prompt edit is put back seconds later, when the user may be typing in the next field (#498).
    it('keeps unsaved text when the saved value of that or another prompt changes', () => {
        mocks.settings.viewerPreferredTab = 'metadata';
        const edited = { ...video, metadata: { ...video.metadata, positivePrompt: 'edited prompt' } };
        const view = setup(false, edited);
        fireEvent.change(screen.getByLabelText('Negative prompt'), { target: { value: 'half-typed negative' } });

        view.rerender(
            <VideoViewer {...view.props} video={{ ...edited, metadata: { ...video.metadata, positivePrompt: 'saved prompt' } }} />
        );

        expect((screen.getByLabelText('Positive prompt') as HTMLTextAreaElement).value).toBe('saved prompt');
        expect((screen.getByLabelText('Negative prompt') as HTMLTextAreaElement).value).toBe('half-typed negative');

        fireEvent.change(screen.getByLabelText('Positive prompt'), { target: { value: 'newer text' } });
        view.rerender(<VideoViewer {...view.props} video={{ ...video, ...edited }} />);
        expect((screen.getByLabelText('Positive prompt') as HTMLTextAreaElement).value).toBe('newer text');
    });

    it('shows video evidence and exposes explicit metadata overrides', async () => {
        const { props } = setup(false, {
            metadata: {
                ...video.metadata,
                model: 'ltx-video.safetensors',
                seed: 42,
                steps: 24,
                cfg: 5,
                sampler: 'euler',
                loras: ['motion-detail'],
                controlNets: ['canny-video'],
                ipAdapters: ['reference-face'],
                positivePrompt: 'A moving test pattern',
                negativePrompt: 'static',
                fieldSources: {
                    ...video.metadata.fieldSources,
                    model: 'user_override',
                    overrideModel: 'user_override',
                    seed: 'trusted_sidecar',
                    steps: 'trusted_sidecar',
                    cfg: 'trusted_sidecar',
                    sampler: 'trusted_sidecar',
                },
                diagnostics: [{ code: 'sidecar_media_mismatch', message: 'Ignored mismatched sidecar' }],
            },
        });
        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));

        expect(screen.getAllByRole('button', { name: 'Source: trusted sidecar' }).length).toBeGreaterThan(0);
        expect(screen.getByText('Ignored mismatched sidecar')).toBeTruthy();
        expect(screen.getByText('motion-detail')).toBeTruthy();
        expect(screen.getByText('canny-video')).toBeTruthy();
        expect(screen.getByText('reference-face')).toBeTruthy();
        const mode = screen.getByLabelText('Generation mode');
        const model = screen.getByRole('heading', { name: 'Model' });
        const prompt = screen.getByLabelText('Positive prompt');
        const parameters = screen.getByText('Seed').closest('dl');
        const seedRow = screen.getByText('Seed').parentElement;
        const negativePrompt = screen.getByLabelText('Negative prompt');
        expect(prompt.compareDocumentPosition(negativePrompt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(negativePrompt.compareDocumentPosition(mode) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(mode.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(model.compareDocumentPosition(parameters as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(seedRow?.children[1]?.textContent).toBe('42');
        expect(seedRow?.lastElementChild?.querySelector('button')?.getAttribute('aria-label')).toBe('Source: trusted sidecar');
        fireEvent.change(screen.getByLabelText('Generation mode'), { target: { value: 'guided_video' } });
        expect(props.onUpdateGenerationMode).toHaveBeenCalledWith(video.id, 'guided_video');

        fireEvent.change(prompt, { target: { value: 'Updated motion prompt' } });
        fireEvent.blur(prompt);
        expect(props.onUpdatePrompt).toHaveBeenCalledWith(video.id, 'Updated motion prompt');

        fireEvent.click(screen.getByRole('button', { name: 'Edit Model' }));
        fireEvent.click(screen.getByRole('option', { name: /Custom model/i }));
        fireEvent.change(screen.getByLabelText('Custom model name'), { target: { value: 'override.safetensors' } });
        fireEvent.click(screen.getByRole('button', { name: /save/i }));
        expect(props.onUpdateModel).toHaveBeenCalledWith(video.id, 'override.safetensors');
        fireEvent.click(screen.getByRole('button', { name: 'Revert user overrides' }));
        expect(props.onRevertMetadata).toHaveBeenCalledWith(video.id);
    });

    it('labels the fields the user changed and leaves the other source badges alone', () => {
        const { rerender, props } = setup();
        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));
        expect(screen.queryByRole('button', { name: /: Edited$/ })).toBeNull();

        rerender(
            <VideoViewer
                {...props}
                video={{
                    ...video,
                    metadata: {
                        ...video.metadata,
                        fieldSources: {
                            positivePrompt: 'user_override',
                            negativePrompt: 'user_override',
                            generationMode: 'embedded',
                            tool: 'user_override',
                            model: 'user_override',
                        },
                    },
                }}
            />
        );

        expect(screen.getAllByRole('button', { name: /: Edited$/ }).map((label) => label.getAttribute('aria-label'))).toEqual([
            'Positive prompt: Edited',
            'Negative prompt: Edited',
            'Generator software: Edited',
            'Model: Edited',
        ]);
        expect(screen.getByRole('button', { name: 'Source: embedded metadata' })).toBeTruthy();
    });

    it('shows the revert action only while user overrides exist', () => {
        const { rerender, props } = setup();
        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));
        expect(screen.queryByRole('button', { name: 'Revert user overrides' })).toBeNull();

        rerender(
            <VideoViewer
                {...props}
                video={{
                    ...video,
                    metadata: {
                        ...video.metadata,
                        fieldSources: { ...video.metadata.fieldSources, positivePrompt: 'user_override' },
                    },
                }}
            />
        );
        expect(screen.getByRole('button', { name: 'Revert user overrides' })).toBeTruthy();
    });

    // The gallery row does not say that the video was edited; only the full record read on opening does (#676).
    it('stops showing an edit made before the viewer opened once it is reverted', async () => {
        const edited: VideoAsset = {
            ...video,
            metadata: {
                ...video.metadata,
                overrideModel: 'edited.safetensors',
                fieldSources: { overrideModel: 'user_override' },
            },
        };
        const row: VideoAsset = { ...video, metadata: { ...video.metadata, fieldSources: undefined } };
        mocks.getImageWithFullMetadata.mockResolvedValue(edited);
        const { props } = setup(false, row);
        fireEvent.click(screen.getByRole('tab', { name: 'Metadata' }));
        const revert = await screen.findByRole('button', { name: 'Revert user overrides' });
        expect(screen.getAllByText('edited').length).toBeGreaterThan(0);

        vi.mocked(props.onRevertMetadata!).mockImplementation(async () => {
            mocks.getImageWithFullMetadata.mockResolvedValue(video);
        });
        fireEvent.click(revert);

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Revert user overrides' })).toBeNull());
        expect(screen.queryByText('edited')).toBeNull();
    });

    it('loads persisted collection membership when the viewer opens', async () => {
        mocks.getCollectionsForImage.mockResolvedValueOnce(['collection-1']);
        setup();
        fireEvent.click(screen.getByRole('tab', { name: 'Details' }));

        await waitFor(() => expect(screen.getByRole('button', { name: 'Favorites set' }).getAttribute('aria-pressed')).toBe('true'));
        expect(mocks.getCollectionsForImage).toHaveBeenCalledWith(video.id);
    });

    it('shows a retryable error when collection membership cannot be loaded', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mocks.getCollectionsForImage.mockRejectedValueOnce(new Error('sqlite busy')).mockResolvedValueOnce(['collection-1']);
        setup();
        fireEvent.click(screen.getByRole('tab', { name: 'Details' }));

        expect((await screen.findByRole('alert')).textContent).toContain('Could not load collection membership.');
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Favorites set' }).getAttribute('aria-pressed')).toBe('true'));
        expect(mocks.getCollectionsForImage).toHaveBeenCalledTimes(2);
        expect(error).toHaveBeenCalled();
    });

    it('seeks with visible controls and clamps at video boundaries', async () => {
        setup();
        const player = await waitFor(() => {
            const element = document.querySelector('video') as HTMLVideoElement | null;
            expect(element).not.toBeNull();
            return element as HTMLVideoElement;
        });
        Object.defineProperty(player, 'duration', { configurable: true, value: 30 });
        player.currentTime = 5;

        fireEvent.click(screen.getByRole('button', { name: 'Back 10 seconds' }));
        expect(player.currentTime).toBe(0);

        player.currentTime = 25;
        fireEvent.click(screen.getByRole('button', { name: 'Forward 10 seconds' }));
        expect(player.currentTime).toBe(30);
    });

    it('uses J and L for seeking while preserving arrow gallery navigation', async () => {
        const { props } = setup();
        const player = await waitFor(() => {
            const element = document.querySelector('video') as HTMLVideoElement | null;
            expect(element).not.toBeNull();
            return element as HTMLVideoElement;
        });
        Object.defineProperty(player, 'duration', { configurable: true, value: 60 });
        player.currentTime = 30;

        fireEvent.keyDown(window, { key: 'j' });
        expect(player.currentTime).toBe(20);
        fireEvent.keyDown(window, { key: 'L' });
        expect(player.currentTime).toBe(30);

        fireEvent.keyDown(window, { key: 'ArrowLeft' });
        fireEvent.keyDown(window, { key: 'ArrowRight' });
        expect(props.onPrev).toHaveBeenCalledOnce();
        expect(props.onNext).toHaveBeenCalledOnce();
    });

    it('uses Space for playback and keeps close on Escape', async () => {
        const { props } = setup();
        const player = await waitFor(() => {
            const element = document.querySelector('video') as HTMLVideoElement | null;
            expect(element).not.toBeNull();
            return element as HTMLVideoElement;
        });
        const play = vi.spyOn(player, 'play').mockResolvedValue(undefined);
        const pause = vi.spyOn(player, 'pause').mockImplementation(() => undefined);

        Object.defineProperty(player, 'paused', { configurable: true, value: true });
        const playEvent = new KeyboardEvent('keydown', { key: ' ', cancelable: true });
        window.dispatchEvent(playEvent);
        expect(playEvent.defaultPrevented).toBe(true);
        expect(play).toHaveBeenCalledOnce();

        Object.defineProperty(player, 'paused', { configurable: true, value: false });
        window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', cancelable: true }));
        expect(pause).toHaveBeenCalledOnce();

        const closeButton = screen.getByRole('button', { name: 'Close Viewer (Esc)' });
        closeButton.focus();
        fireEvent.keyDown(closeButton, { key: ' ' });
        expect(play).toHaveBeenCalledOnce();
        expect(pause).toHaveBeenCalledOnce();

        fireEvent.keyDown(closeButton, { key: 'Escape' });
        expect(props.onClose).toHaveBeenCalledOnce();
    });

    // #665: the tooltip swallowed the first Escape, so closing took two.
    it('closes with one Escape while the tooltip of a viewer button is open, but not from a text field', () => {
        const { props } = setup();
        const closeButton = screen.getByRole('button', { name: 'Close Viewer (Esc)' });
        fireEvent.mouseEnter(closeButton);
        expect(screen.getByRole('tooltip')).toBeTruthy();
        fireEvent.keyDown(screen.getByLabelText('Notes'), { key: 'Escape' });
        expect(screen.queryByRole('tooltip')).toBeNull();
        expect(props.onClose).not.toHaveBeenCalled();

        fireEvent.mouseEnter(closeButton);
        expect(screen.getByRole('tooltip')).toBeTruthy();
        fireEvent.keyDown(document.body, { key: 'Escape' });
        expect(screen.queryByRole('tooltip')).toBeNull();
        expect(props.onClose).toHaveBeenCalledOnce();
    });

    // #668: Enter pressed the card behind the viewer and opened its item again.
    it.each([
        ['a video', false],
        ['a hidden video', true],
    ])('takes the focus from the gallery card for %s and gives it back on close', (_state, isMasked) => {
        const card = document.createElement('button');
        document.body.appendChild(card);
        card.focus();
        const { unmount } = setup(isMasked);

        expect(document.activeElement).toBe(screen.getByRole('dialog'));
        const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        card.dispatchEvent(enter);
        expect(enter.defaultPrevented).toBe(true);

        unmount();
        expect(document.activeElement).toBe(card);
        card.remove();
    });

    // The viewer opened from Maintenance fills only the workspace, so the sidebar beside it stays usable.
    it('leaves the keys to a focused button beside the viewer', () => {
        const { props } = setup();
        const beside = document.createElement('button');
        document.body.appendChild(beside);
        vi.spyOn(screen.getByRole('dialog'), 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 0, 800, 600));
        vi.spyOn(beside, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 100, 100, 20));

        const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
        beside.dispatchEvent(space);
        expect(space.defaultPrevented).toBe(false);
        fireEvent.keyDown(beside, { key: 'ArrowRight' });
        expect(props.onNext).not.toHaveBeenCalled();
        beside.remove();
    });

    // A card behind the viewer can still get the focus by Tab. A Space it receives would open its image again.
    describe('with the focus on a button outside the viewer', () => {
        const focusOutsideButton = (container?: { name: string; value: string }) => {
            const parent = document.createElement('div');
            if (container) parent.setAttribute(container.name, container.value);
            const button = document.createElement('button');
            parent.appendChild(button);
            document.body.appendChild(parent);
            button.focus();
            return { button, remove: () => parent.remove() };
        };
        const pressSpace = (target: Element) => {
            const event = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
            target.dispatchEvent(event);
            return event;
        };

        it('plays, seeks and navigates instead of leaving the keys to the gallery card', async () => {
            const { props } = setup();
            const player = await waitFor(() => {
                const element = document.querySelector('video') as HTMLVideoElement | null;
                expect(element).not.toBeNull();
                return element as HTMLVideoElement;
            });
            const play = vi.spyOn(player, 'play').mockResolvedValue(undefined);
            Object.defineProperty(player, 'paused', { configurable: true, value: true });
            Object.defineProperty(player, 'duration', { configurable: true, value: 60 });
            player.currentTime = 30;
            const card = focusOutsideButton();

            expect(pressSpace(card.button).defaultPrevented).toBe(true);
            expect(play).toHaveBeenCalledOnce();
            fireEvent.keyDown(card.button, { key: 'l' });
            expect(player.currentTime).toBe(40);
            fireEvent.keyDown(card.button, { key: 'ArrowLeft' });
            fireEvent.keyDown(card.button, { key: 'ArrowRight' });
            expect(props.onPrev).toHaveBeenCalledOnce();
            expect(props.onNext).toHaveBeenCalledOnce();
            card.remove();
        });

        it.each([
            ['is hidden behind the privacy gate', true, {}],
            ['is missing its file', false, { isMissing: true }],
        ])('keeps Space from the gallery card when the video %s', (_state, isMasked, overrides) => {
            setup(isMasked, overrides);
            expect(document.querySelector('video')).toBeNull();
            const card = focusOutsideButton();
            expect(pressSpace(card.button).defaultPrevented).toBe(true);
            card.remove();
        });

        it.each([
            ['the activity dock', { name: 'data-activity-dock', value: '' }],
            ['a toast', { name: 'data-toasts', value: '' }],
            ['a dialog above the viewer', { name: 'role', value: 'dialog' }],
        ])('leaves the keys to a button on %s', async (_place, container) => {
            const { props } = setup();
            const player = await waitFor(() => {
                const element = document.querySelector('video') as HTMLVideoElement | null;
                expect(element).not.toBeNull();
                return element as HTMLVideoElement;
            });
            const play = vi.spyOn(player, 'play').mockResolvedValue(undefined);
            const front = focusOutsideButton(container);
            expect(pressSpace(front.button).defaultPrevented).toBe(false);
            fireEvent.keyDown(front.button, { key: 'ArrowRight' });
            expect(play).not.toHaveBeenCalled();
            expect(props.onNext).not.toHaveBeenCalled();
            front.remove();
        });
    });

    it('leaves playback, seeking and navigation keys to the workflow graph while it is open', async () => {
        const { props } = setup();
        const player = await waitFor(() => {
            const element = document.querySelector('video') as HTMLVideoElement | null;
            expect(element).not.toBeNull();
            return element as HTMLVideoElement;
        });
        Object.defineProperty(player, 'duration', { configurable: true, value: 60 });
        Object.defineProperty(player, 'paused', { configurable: true, value: true });
        player.currentTime = 30;
        const play = vi.spyOn(player, 'play').mockResolvedValue(undefined);

        useWorkflowGraphStore.setState({ open: true });
        try {
            for (const key of [' ', 'j', 'l', 'ArrowLeft', 'ArrowRight', 'Delete', 'f', 'Escape']) {
                fireEvent.keyDown(window, { key });
            }
        } finally {
            useWorkflowGraphStore.setState({ open: false });
        }

        expect(play).not.toHaveBeenCalled();
        expect(player.currentTime).toBe(30);
        expect(props.onPrev).not.toHaveBeenCalled();
        expect(props.onNext).not.toHaveBeenCalled();
        expect(props.onClose).not.toHaveBeenCalled();
    });

    it('closes from bare playback background but not from the player', async () => {
        const { props } = setup();
        const player = await waitFor(() => {
            const element = document.querySelector('video') as HTMLVideoElement | null;
            expect(element).not.toBeNull();
            return element as HTMLVideoElement;
        });

        fireEvent.click(player);
        expect(props.onClose).not.toHaveBeenCalled();

        fireEvent.click(player.parentElement as HTMLElement);
        expect(props.onClose).toHaveBeenCalledOnce();
    });

    it('does not seek from editable controls or without finite media duration', async () => {
        setup();
        const player = await waitFor(() => {
            const element = document.querySelector('video') as HTMLVideoElement | null;
            expect(element).not.toBeNull();
            return element as HTMLVideoElement;
        });
        Object.defineProperty(player, 'duration', { configurable: true, value: Number.NaN });
        player.currentTime = 4;
        fireEvent.keyDown(window, { key: 'l' });
        expect(player.currentTime).toBe(4);

        Object.defineProperty(player, 'duration', { configurable: true, value: 60 });
        fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
        const notes = screen.getByLabelText('Notes');
        fireEvent.keyDown(notes, { key: 'l' });
        expect(player.currentTime).toBe(4);

        const speed = screen.getByRole('combobox');
        fireEvent.keyDown(speed, { key: 'j' });
        expect(player.currentTime).toBe(4);
    });

    it('uses source-neutral wording when no trusted workflow is available', () => {
        setup();
        fireEvent.click(screen.getByRole('tab', { name: 'Workflow' }));

        expect(screen.getByText('No trusted workflow evidence was found for this video.')).toBeTruthy();
        expect(screen.queryByText(/ComfyUI workflow evidence/)).toBeNull();
    });
});

// #407: these resets happen during render, so no committed frame shows the previous state.
describe('VideoViewer first committed frame after a change', () => {
    const baseProps = (overrides: Partial<VideoAsset> = {}): React.ComponentProps<typeof VideoViewer> => ({
        video: { ...video, ...overrides },
        isMasked: false,
        onClose: vi.fn(),
        onNext: vi.fn(),
        onPrev: vi.fn(),
        onUpdateNotes: vi.fn(),
    });

    /** Renders the viewer in a Profiler and records `probe()` after every commit. */
    const renderWithCommitLog = <T,>(props: React.ComponentProps<typeof VideoViewer>, probe: () => T) => {
        const commits: T[] = [];
        const ui = (next: React.ComponentProps<typeof VideoViewer>) => (
            <React.Profiler id="video-viewer" onRender={() => commits.push(probe())}>
                <VideoViewer {...next} />
            </React.Profiler>
        );
        const view = render(ui(props));
        return { ...view, commits, rerenderWith: (next: React.ComponentProps<typeof VideoViewer>) => view.rerender(ui(next)) };
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getCollectionsForImage.mockResolvedValue([]);
        mocks.getImageWithFullMetadata.mockResolvedValue(video);
        mocks.prepareVideoPlayback.mockResolvedValue({ status: 'ok', data: 'C:/videos/clip.mp4' });
        mocks.settings.viewerPreferredTab = 'details';
        mocks.settingsListeners.clear();
    });

    it('gates a masked video in the first frame after its reveal grant is withdrawn', async () => {
        const props = { ...baseProps(), isMasked: true, initiallyRevealed: true };
        const view = renderWithCommitLog(props, () => screen.queryByRole('button', { name: 'Reveal video' }) === null);
        await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
        view.commits.length = 0;

        view.rerenderWith({ ...props, initiallyRevealed: false });

        expect(view.commits.length).toBeGreaterThan(0);
        expect(view.commits).not.toContain(true);
    });

    it('shows a changed playback status in the first frame', async () => {
        const props = baseProps({ playbackStatus: 'playable' });
        const view = renderWithCommitLog(props, () => screen.queryByText('Playback unavailable here') !== null);
        await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
        view.commits.length = 0;

        view.rerenderWith({ ...props, video: { ...props.video, playbackStatus: 'external_required' } });

        expect(view.commits[0]).toBe(true);
    });

    it('shows changed notes for the same video in the first frame', async () => {
        const props = baseProps({ notes: 'first notes' });
        const view = renderWithCommitLog(props, () => (screen.queryByLabelText('Notes') as HTMLTextAreaElement | null)?.value);
        await waitFor(() => expect(mocks.getImageWithFullMetadata).toHaveBeenCalled());
        view.commits.length = 0;

        view.rerenderWith({ ...props, video: { ...props.video, notes: 'saved notes' } });

        expect(view.commits[0]).toBe('saved notes');
    });

    it('drops full-record evidence in the first frame after the source goes missing', async () => {
        const props = baseProps({ metadata: { ...video.metadata, loras: [] } });
        mocks.getImageWithFullMetadata.mockResolvedValue({ ...video, metadata: { ...video.metadata, loras: ['full-evidence-lora'] } });
        mocks.settings.viewerPreferredTab = 'metadata';
        const view = renderWithCommitLog(props, () => screen.queryByText('full-evidence-lora') !== null);
        expect(screen.getByRole('tab', { name: 'Metadata' }).getAttribute('aria-selected')).toBe('true');
        await waitFor(() => expect(screen.getByText('full-evidence-lora')).toBeTruthy());
        view.commits.length = 0;

        view.rerenderWith({ ...props, video: { ...props.video, isMissing: true } });

        expect(view.commits.length).toBeGreaterThan(0);
        expect(view.commits).not.toContain(true);
    });
});
