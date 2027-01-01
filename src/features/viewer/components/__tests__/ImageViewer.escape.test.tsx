import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '../../../../test/testUtils';
import { GeneratorTool, type AIImage } from '../../../../types';
import { ConfirmDialog } from '../../../../components/ui/ConfirmDialog';
import { InfoTooltip } from '../../../../components/ui/InfoTooltip';
import { ImageViewer } from '../ImageViewer';

// The toolbar and its tooltips are real here: #665 is about the two Escape listeners meeting.
const ai = vi.hoisted(() => ({
    modalOpen: false,
    modalType: 'analysis',
    result: null,
    isAnalyzing: false,
    closeModal: vi.fn(),
    openModal: vi.fn(),
    analyzePrompt: vi.fn(),
    generateVariations: vi.fn(),
}));

vi.mock('../../../../services/db/imageRepo', () => ({
    getImageWithFullMetadata: () => new Promise(() => undefined),
}));
vi.mock('../MetadataSidebar', () => ({
    MetadataSidebar: () => (
        <>
            <InfoTooltip label="About this field" content="Sidebar help." />
            <textarea aria-label="Notes" />
        </>
    ),
}));
vi.mock('../ImageCanvas', () => ({ ImageCanvas: () => <div /> }));
vi.mock('../../../../hooks/usePalette', () => ({ usePalette: () => ({ palette: [], isLoading: false }) }));
vi.mock('../../../../hooks/useImageAI', () => ({ useImageAI: () => ai }));
vi.mock('../../../../hooks/useToast', () => ({ useToast: () => ({ addToast: vi.fn() }) }));
vi.mock('../../../../stores/settingsStore', () => ({
    useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
        selector({
            settings: { enableAI: false, aiModel: 'gemini-3.1-flash-lite', aiThinkingMode: 'default' },
            isLoaded: true,
            setSettings: vi.fn(),
            privacyEnabled: false,
            privacyMaskIndexStatus: 'ready',
        }),
}));
vi.mock('../../../../stores/collectionStore', () => ({
    useCollectionStore: (selector: (state: { collections: never[] }) => unknown) => selector({ collections: [] }),
}));

const image: AIImage = {
    id: 'C:/library/image.png',
    url: 'asset://image.png',
    thumbnailUrl: 'asset://thumb.webp',
    filename: 'image.png',
    timestamp: 1,
    width: 100,
    height: 100,
    isFavorite: false,
    metadata: {
        tool: GeneratorTool.UNKNOWN,
        model: 'Unknown',
        seed: 0,
        steps: 0,
        cfg: 0,
        sampler: 'Unknown',
        positivePrompt: '',
        negativePrompt: '',
    },
};

const setup = (isShortcutBlocked = false, dialog: React.ReactNode = null) => {
    const onClose = vi.fn();
    render(
        <>
            <ImageViewer
                image={image}
                isOpen
                isShortcutBlocked={isShortcutBlocked}
                onClose={onClose}
                onNext={vi.fn()}
                onPrev={vi.fn()}
                onSearch={vi.fn()}
                onToggleFavorite={vi.fn()}
                onOpenSettings={vi.fn()}
                onSetCollectionMembership={vi.fn().mockResolvedValue(true)}
            />
            {dialog}
        </>
    );
    return { onClose };
};

const pressEscape = (target: Element = document.body) => fireEvent.keyDown(target, { key: 'Escape' });

describe('ImageViewer Escape with an open tooltip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        ai.modalOpen = false;
    });

    it.each(['Close Viewer (Esc)', 'About this field'])('closes the tooltip of "%s" and the viewer with one Escape', (name) => {
        const { onClose } = setup();
        fireEvent.mouseEnter(screen.getByRole('button', { name }));
        expect(screen.getByRole('tooltip')).toBeTruthy();

        pressEscape();

        expect(screen.queryByRole('tooltip')).toBeNull();
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('follows the same rule for a tooltip opened by keyboard focus and for a pinned one', () => {
        const { onClose } = setup();
        const closeButton = screen.getByRole('button', { name: 'Close Viewer (Esc)' });
        fireEvent.focus(closeButton);
        expect(screen.getByRole('tooltip')).toBeTruthy();
        pressEscape(closeButton);
        expect(onClose).toHaveBeenCalledTimes(1);

        const info = screen.getByRole('button', { name: 'About this field' });
        fireEvent.click(info);
        expect(screen.getByRole('tooltip')).toBeTruthy();
        pressEscape(info);
        expect(screen.queryByRole('tooltip')).toBeNull();
        expect(onClose).toHaveBeenCalledTimes(2);
    });

    it('takes one viewer step at a time: theater mode first, then the viewer', () => {
        const { onClose } = setup();
        fireEvent.keyDown(document.body, { key: 'z' });
        fireEvent.mouseEnter(screen.getByRole('button', { name: 'Exit Theater Mode (Z)' }));

        pressEscape();

        expect(screen.getByRole('button', { name: 'Enter Theater Mode (Z)' })).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
        pressEscape();
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('closes the AI result before the viewer', () => {
        ai.modalOpen = true;
        const { onClose } = setup();
        ai.closeModal.mockClear();
        fireEvent.mouseEnter(screen.getByRole('button', { name: 'Close Viewer (Esc)' }));

        pressEscape();

        expect(ai.closeModal).toHaveBeenCalledOnce();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('keeps the viewer open when Escape is pressed in a sidebar text field', () => {
        const { onClose } = setup();
        fireEvent.mouseEnter(screen.getByRole('button', { name: 'Close Viewer (Esc)' }));

        pressEscape(screen.getByRole('textbox', { name: 'Notes' }));

        expect(screen.queryByRole('tooltip')).toBeNull();
        expect(onClose).not.toHaveBeenCalled();
    });

    // The mouse can still rest on the viewer's button when a key opens a dialog above it.
    it('closes only the dialog above the viewer', () => {
        const onCancel = vi.fn();
        const { onClose } = setup(false, <ConfirmDialog isOpen title="Remove?" message="Sure?" onConfirm={vi.fn()} onCancel={onCancel} />);
        fireEvent.mouseEnter(screen.getByRole('button', { name: 'Close Viewer (Esc)' }));

        pressEscape();

        expect(onCancel).toHaveBeenCalledOnce();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('leaves the viewer open behind a modal that blocks its shortcuts', () => {
        const { onClose } = setup(true);
        fireEvent.mouseEnter(screen.getByRole('button', { name: 'Close Viewer (Esc)' }));

        pressEscape();

        expect(screen.queryByRole('tooltip')).toBeNull();
        expect(onClose).not.toHaveBeenCalled();
    });
});
