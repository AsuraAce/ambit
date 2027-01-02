import * as React from 'react';
import { fireEvent, render, screen } from '../../../../test/testUtils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GeneratorTool, type AIImage, type VideoAsset } from '../../../../types';
import { ImageCard } from '../ImageCard';

const smartImageMocks = vi.hoisted(() => ({ props: [] as Array<Record<string, unknown>> }));
vi.mock('../SmartImage', () => ({
    SmartImage: (props: Record<string, unknown>) => {
        smartImageMocks.props.push(props);
        return (
            <img
                src={String(props.src)}
                alt={String(props.alt)}
                className={String(props.className)}
                onError={() => (props.onImageError as (() => void) | undefined)?.()}
            />
        );
    },
}));

const image = (overrides: Partial<AIImage> = {}): AIImage => ({
    id: 'image-1',
    url: 'source.png',
    thumbnailUrl: 'thumb.png',
    microThumbnail: 'micro',
    filename: 'image.png',
    timestamp: 1,
    width: 1024,
    height: 768,
    isFavorite: false,
    isPinned: false,
    metadata: {
        tool: GeneratorTool.COMFYUI,
        model: 'flux_dev',
        seed: 1,
        steps: 20,
        cfg: 7,
        sampler: 'Euler',
        positivePrompt: '',
        negativePrompt: '',
    },
    ...overrides,
});

const setup = (overrides: Partial<React.ComponentProps<typeof ImageCard>> = {}) => {
    const props: React.ComponentProps<typeof ImageCard> = {
        image: image(),
        isSelected: false,
        onClick: vi.fn(),
        onToggleSelection: vi.fn(),
        onToggleFavorite: vi.fn(),
        onTogglePin: vi.fn(),
        onContextMenu: vi.fn(),
        onDragStart: vi.fn(),
        onDrag: vi.fn(),
        onDragEnd: vi.fn(),
        onMouseDown: vi.fn(),
        onImageError: vi.fn(),
        ...overrides,
    };
    const result = render(<ImageCard {...props} />);
    return { ...result, props };
};

const video = (overrides: Partial<VideoAsset> = {}): VideoAsset => ({
    ...image({ id: 'video-1', url: 'source.mp4', thumbnailUrl: 'source.mp4', filename: 'source.mp4' }),
    mediaType: 'video',
    durationMs: 12_000,
    videoCodec: 'AVC',
    audioPresent: true,
    rotationDegrees: 0,
    probeStatus: 'ready',
    playbackStatus: 'unknown',
    ...overrides,
});

describe('ImageCard', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        smartImageMocks.props.length = 0;
    });

    it('renders image metadata and routes card, selection, drag, and image events', () => {
        const { container, props } = setup();
        const root = container.firstElementChild as HTMLElement;
        const renderedImage = screen.getByAltText('image.png');

        expect(root.draggable).toBe(true);
        expect(root.dataset.dragSource).toBe('true');
        expect(screen.getByText('flux_dev')).toBeTruthy();
        expect(screen.getByText('1024x768')).toBeTruthy();
        expect(smartImageMocks.props[0]).toMatchObject({
            src: 'thumb.png',
            fallbackSrc: 'source.png',
            microSrc: 'micro',
            loading: 'eager',
        });

        fireEvent.mouseDown(root);
        fireEvent.click(screen.getByRole('button', { name: /Open image\.png/ }));
        fireEvent.contextMenu(root);
        fireEvent.dragStart(root);
        fireEvent.drag(root);
        fireEvent.dragEnd(root);
        fireEvent.error(renderedImage);
        expect(props.onMouseDown).toHaveBeenCalledTimes(1);
        expect(props.onClick).toHaveBeenCalledTimes(1);
        expect(props.onContextMenu).toHaveBeenCalledTimes(1);
        expect(props.onDragStart).toHaveBeenCalledWith(expect.anything(), 'image-1');
        expect(props.onDrag).toHaveBeenCalledTimes(1);
        expect(props.onDragEnd).toHaveBeenCalledTimes(1);
        expect(props.onImageError).toHaveBeenCalledTimes(1);

        fireEvent.click(container.querySelector('.absolute.top-2.left-2') as HTMLElement);
        fireEvent.click(screen.getByRole('button', { name: 'Add to Favorites' }));
        fireEvent.click(screen.getByRole('button', { name: 'Pin to Top' }));
        expect(props.onToggleSelection).toHaveBeenCalledTimes(1);
        expect(props.onToggleFavorite).toHaveBeenCalledTimes(1);
        expect(props.onTogglePin).toHaveBeenCalledTimes(1);
        expect(props.onClick).toHaveBeenCalledTimes(1);
    });

    // #590: VirtualGrid mounts a tile only when it is on screen or inside its scroll buffer, so the
    // mount is the visibility check. A lazy image lets the browser hold the request until its own
    // visibility check reruns, which a composited transform animation can skip; the tile then stays
    // grey until a hover changes its style. jsdom cannot model that timing, so this pins the
    // loading mode. #621: a tile without its own thumbnail shows its original and stalled the same
    // way while it stayed lazy, so no tile kind may depend on the browser's lazy trigger.
    it('loads every tile eagerly, because VirtualGrid already limits mounted tiles', () => {
        const { unmount } = setup({ image: image({ url: 'source.png', thumbnailUrl: 'source.png' }) });
        expect(smartImageMocks.props.at(-1)?.loading).toBe('eager');
        unmount();

        setup({ image: image({ url: 'source.png', thumbnailUrl: 'thumb.png' }) });
        expect(smartImageMocks.props.at(-1)?.loading).toBe('eager');
    });

    it('opens missing originals for cached inspection and forwards modifier selection', () => {
        const { container, props } = setup({ image: image({ isMissing: true }) });
        const openButton = screen.getByRole('button', { name: /Open image\.png/ });

        fireEvent.click(openButton);
        expect(props.onClick).toHaveBeenNthCalledWith(1, expect.anything(), false);
        fireEvent.click(openButton, { ctrlKey: true });
        expect(props.onClick).toHaveBeenNthCalledWith(2, expect.objectContaining({ ctrlKey: true }), false);
        fireEvent.click(openButton, { shiftKey: true });
        expect(props.onClick).toHaveBeenNthCalledWith(3, expect.objectContaining({ shiftKey: true }), false);
        expect((container.firstElementChild as HTMLElement).draggable).toBe(false);
        expect(smartImageMocks.props[0]).toMatchObject({ src: 'thumb.png' });
    });

    it('reveals masked content and automatically hides it after leaving', () => {
        const { container, props } = setup({ isMasked: true, isSelected: true });
        const root = container.firstElementChild as HTMLElement;
        const mediaClip = container.querySelector('[data-media-clip]') as HTMLElement;
        const renderedImage = screen.getByAltText('image.png');
        expect(screen.getByText('Hidden Content')).toBeTruthy();
        expect(mediaClip.contains(renderedImage)).toBe(true);
        expect(mediaClip.contains(screen.getByText('Hidden Content'))).toBe(true);
        expect(mediaClip.className).toContain('overflow-hidden');
        expect(mediaClip.className).toContain('rounded-2xl');
        expect(mediaClip.className).toContain('[clip-path:inset(0_round_1rem)]');
        expect(screen.queryByRole('button', { name: 'Hide Content' })).toBeNull();
        fireEvent.mouseLeave(root);
        expect(screen.getByText('Hidden Content')).toBeTruthy();

        fireEvent.click(screen.getByText('Reveal'));
        expect(screen.queryByText('Hidden Content')).toBeNull();
        expect(screen.getByRole('button', { name: 'Hide Content' })).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: /Open image\.png/ }));
        expect(props.onClick).toHaveBeenCalledWith(expect.anything(), true);
        expect(root.className).toContain('border-sage-500');

        fireEvent.click(screen.getByRole('button', { name: 'Hide Content' }));
        expect(screen.getByText('Hidden Content')).toBeTruthy();
        fireEvent.click(screen.getByText('Reveal'));
        fireEvent.mouseLeave(root);
        expect(screen.getByText('Hidden Content')).toBeTruthy();
        expect(props.onClick).toHaveBeenCalledOnce();
    });

    // A blur that animates in leaves the picture recognisable for its first frames (#802).
    it('hides a picture at once when it becomes masked, and may animate only the reveal', () => {
        const { container } = setup({ isMasked: true });
        const picture = screen.getByAltText('image.png');
        const expectHiddenAtOnce = () => {
            expect(picture.className).toContain('blur-xl');
            expect(picture.className).not.toContain('transition');
            expect(screen.getByText('Hidden Content').parentElement?.className).not.toMatch(/animate-in|fade-in|transition/);
        };
        expectHiddenAtOnce();

        fireEvent.click(screen.getByText('Reveal'));
        expect(picture.className).not.toContain('blur-xl');
        expect(picture.className).toContain('transition-all');

        fireEvent.mouseLeave(container.firstElementChild as HTMLElement);
        expectHiddenAtOnce();
    });

    it('never assigns a posterless video to an image element and requires a revealed card before opening', () => {
        const { container, props } = setup({ image: video(), isMasked: true });
        const mediaClip = container.querySelector('[data-media-clip]') as HTMLElement;

        expect(smartImageMocks.props).toHaveLength(0);
        expect(screen.getByText('Hidden Content')).toBeTruthy();
        expect(mediaClip.contains(screen.getByText('Hidden Content'))).toBe(true);
        expect(mediaClip.className).toContain('[clip-path:inset(0_round_1rem)]');
        fireEvent.mouseEnter(container.firstElementChild as HTMLElement);
        expect(screen.getByText('Hidden Content')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Reveal' }));
        expect(props.onClick).not.toHaveBeenCalled();
        expect(screen.queryByText('Hidden Content')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: /Open source\.mp4, Video/ }));
        expect(props.onClick).toHaveBeenCalledWith(expect.anything(), true);
        expect(screen.getByText('AVC')).toBeTruthy();
        expect(screen.getByText('1024x768 · 0:12')).toBeTruthy();
    });

    // #627: the file name of a thumbnail is reused, and the webview never reads a known URL again.
    it('loads the thumbnail from a new URL once the image was overwritten', () => {
        const thumbnailUrl = 'http://asset.localhost/C%3A/thumbs/a.webp';
        setup({ image: image({ thumbnailUrl, timestamp: 1000, fileSize: 10 }) });
        setup({ image: image({ thumbnailUrl, timestamp: 9000, fileSize: 12 }) });

        const [before, after] = smartImageMocks.props.map((props) => String(props.src));
        expect(before).toContain(thumbnailUrl);
        expect(after).toContain(thumbnailUrl);
        expect(after).not.toBe(before);
    });

    it('does not fall back to the file the tile already shows', () => {
        // Without a thumbnail the tile shows the original. Trying it again under another URL would
        // only delay the missing-file check.
        const url = 'http://asset.localhost/C%3A/library/a.png';
        setup({ image: image({ url, thumbnailUrl: url }) });

        expect(smartImageMocks.props[0].fallbackSrc).toBeUndefined();
    });

    it('uses only an Ambit poster for video cards and has no source-video fallback', () => {
        setup({
            image: video({
                thumbnailUrl: 'poster.webp',
                thumbnailSource: 'ambit-video-v1',
            }),
        });

        expect(smartImageMocks.props[0]).toMatchObject({ src: 'poster.webp', fallbackSrc: undefined });
    });

    it('disables unavailable actions and shows missing, deleted, thumbnail, pin, and favorite states', () => {
        const favorite = vi.fn();
        const { container, rerender } = setup({
            image: image({ isMissing: true, isDeleted: true, isPinned: true, isFavorite: true }),
            isMasked: true,
            isThumbnail: true,
            onTogglePin: undefined,
            onDragStart: undefined,
            onToggleFavorite: favorite,
        });
        const root = container.firstElementChild as HTMLElement;
        expect(root.draggable).toBe(false);
        expect(root.className).toContain('cursor-pointer');
        expect(screen.getByTitle('Source file not found')).toBeTruthy();
        expect(screen.queryByText('Trash')).toBeNull();
        expect(screen.queryByText('Hidden Content')).toBeNull();
        expect(screen.queryByTitle('Pinned')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Remove from Favorites' })).toBeNull();
        expect(screen.queryByTitle('Collection Thumbnail')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Pin to Top' })).toBeNull();
        fireEvent.dragStart(root);

        rerender(
            <ImageCard
                image={image({ isDeleted: true, isPinned: true, isFavorite: true })}
                isSelected={false}
                isThumbnail
                onClick={vi.fn()}
                onToggleSelection={vi.fn()}
                onToggleFavorite={favorite}
                onTogglePin={vi.fn()}
            />
        );
        expect(screen.getByText('Trash')).toBeTruthy();
        expect(screen.getByTitle('Pinned')).toBeTruthy();
        expect(screen.getByRole('img', { name: 'Favorite' })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Remove from Favorites' })).toBeTruthy();
        expect(screen.getByTitle('Collection Thumbnail')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Unpin' })).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Remove from Favorites' }));
        expect(favorite).toHaveBeenCalledOnce();
    });

    it('uses override, object, hash, and generic model labels in priority order', () => {
        const callbacks = { onClick: vi.fn(), onToggleSelection: vi.fn(), onToggleFavorite: vi.fn() };
        const { rerender } = render(
            <ImageCard
                image={image({ metadata: { ...image().metadata, overrideModel: 'override_model' } })}
                isSelected={false}
                {...callbacks}
            />
        );
        expect(screen.getByText('override_model')).toBeTruthy();

        rerender(
            <ImageCard
                image={image({ metadata: { ...image().metadata, model: { name: 'object-model' } as unknown as string } })}
                isSelected={false}
                {...callbacks}
            />
        );
        expect(screen.getByText('object-model')).toBeTruthy();

        rerender(
            <ImageCard
                image={image({ metadata: { ...image().metadata, model: 'Unknown', modelHash: '1234567890abcdef' } })}
                isSelected={false}
                {...callbacks}
            />
        );
        expect(screen.getByText('Hash: 12345678')).toBeTruthy();

        rerender(
            <ImageCard
                image={image({ metadata: { ...image().metadata, model: { name: '' } as unknown as string } })}
                isSelected={false}
                {...callbacks}
            />
        );
        expect(screen.getByText('Model')).toBeTruthy();

        rerender(
            <ImageCard
                image={image({ metadata: { ...image().metadata, model: { name: { key: 'abc' } } as unknown as string } })}
                isSelected={false}
                {...callbacks}
            />
        );
        expect(screen.getByText('Model')).toBeTruthy();
        expect(screen.queryByText(/object Object/)).toBeNull();

        rerender(
            <ImageCard
                image={image({ metadata: { ...image().metadata, model: null as unknown as string } })}
                isSelected={false}
                {...callbacks}
            />
        );
        expect(screen.getByText('Model')).toBeTruthy();
    });

    it('labels only known InvokeAI image asset categories', () => {
        const callbacks = { onClick: vi.fn(), onToggleSelection: vi.fn(), onToggleFavorite: vi.fn() };
        const { rerender } = render(<ImageCard image={image({ invokeImageCategory: ' CONTROL ' })} isSelected={false} {...callbacks} />);

        const marker = screen.getByText('Asset · Control');
        expect(marker.getAttribute('title')).toBe('InvokeAI image asset category: Control');
        expect(marker.getAttribute('aria-label')).toBe('InvokeAI image asset category: Control');
        expect(marker.className).toContain('top-2');
        expect(marker.className).toContain('left-1/2');
        expect(marker.className).toContain('-translate-x-1/2');

        rerender(<ImageCard image={image({ invokeImageCategory: 'general' })} isSelected={false} {...callbacks} />);
        expect(screen.queryByText('Asset · Control')).toBeNull();
        expect(screen.queryByText('General')).toBeNull();

        rerender(<ImageCard image={image({ invokeImageCategory: 'future-category' })} isSelected={false} {...callbacks} />);
        expect(screen.queryByText('future-category')).toBeNull();
    });
});
