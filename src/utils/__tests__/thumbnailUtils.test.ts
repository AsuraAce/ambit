import { describe, expect, it } from 'vitest';
import { AIImage, Collection } from '../../types';
import { urlToPath } from '../pathUtils';
import { getThumbnailSrc, isCollectionThumbnailImage } from '../thumbnailUtils';

const image = (overrides: Partial<AIImage> = {}): AIImage => ({
    id: 'img1',
    url: 'asset://C:/images/img1.png',
    thumbnailUrl: 'asset://C:/thumbs/img1.webp',
    filename: 'img1.png',
    timestamp: 1,
    width: 512,
    height: 512,
    isFavorite: false,
    metadata: {
        tool: 'Unknown' as AIImage['metadata']['tool'],
        model: '',
        seed: 0,
        steps: 0,
        cfg: 0,
        sampler: '',
        positivePrompt: '',
        negativePrompt: '',
    },
    ...overrides,
});

const collection = (overrides: Partial<Collection>): Collection => ({
    id: 'c1',
    name: 'Collection',
    imageIds: [],
    createdAt: 1,
    source: 'ambit',
    ...overrides,
});

describe('getThumbnailSrc', () => {
    // #627: thumbnails alternate between two file names, so an image overwritten twice comes back to
    // a URL the webview has already cached and would never read again.
    it.each(['http://asset.localhost/C%3A/thumbs/a.webp', 'https://asset.localhost/C%3A/thumbs/a.webp', 'asset://localhost/thumbs/a.webp'])(
        'gives an overwritten image a new URL for the same thumbnail file (%s)',
        (thumbnailUrl) => {
            const before = getThumbnailSrc(image({ thumbnailUrl, timestamp: 1000, fileSize: 10 }));

            expect(before.startsWith(`${thumbnailUrl}?`)).toBe(true);
            expect(getThumbnailSrc(image({ thumbnailUrl, timestamp: 9000, fileSize: 10 }))).not.toBe(before);
            expect(getThumbnailSrc(image({ thumbnailUrl, timestamp: 1000, fileSize: 11 }))).not.toBe(before);
            // An unchanged image keeps its URL, so scrolling still uses the cache.
            expect(getThumbnailSrc(image({ thumbnailUrl, timestamp: 1000, fileSize: 10 }))).toBe(before);
        }
    );

    it.each(['data:image/webp;base64,abc', 'blob:http://localhost/1', '/branding/icon.png', ''])(
        'leaves a source that is not a Tauri asset as it is (%s)',
        (thumbnailUrl) => {
            expect(getThumbnailSrc(image({ thumbnailUrl }))).toBe(thumbnailUrl);
        }
    );

    it('leaves a video poster as it is, because its file name already follows its content', () => {
        const thumbnailUrl = 'asset://localhost/posters/a.webp';
        expect(getThumbnailSrc({ ...image({ thumbnailUrl }), mediaType: 'video' } as AIImage)).toBe(thumbnailUrl);
    });

    it('never changes the stored URL, which is saved and compared as a path', () => {
        const thumbnailUrl = 'asset://localhost/thumbs/a.webp';
        const subject = image({ thumbnailUrl });
        getThumbnailSrc(subject);
        expect(subject.thumbnailUrl).toBe(thumbnailUrl);
        expect(urlToPath(subject.thumbnailUrl)).not.toContain('?');
    });
});

describe('isCollectionThumbnailImage', () => {
    it('rejects absent collections and absent thumbnail identities', () => {
        expect(isCollectionThumbnailImage(image(), null)).toBe(false);
        expect(isCollectionThumbnailImage(image(), collection({}))).toBe(false);
    });

    it('matches only the custom selected image when a custom thumbnail exists', () => {
        const active = collection({
            customThumbnail: 'img2',
            thumbnail: 'asset://C:/thumbs/img1.webp',
            thumbnailSourceKind: 'customImage',
        });

        expect(isCollectionThumbnailImage(image({ id: 'img1' }), active)).toBe(false);
        expect(isCollectionThumbnailImage(image({ id: 'img2', thumbnailUrl: 'asset://C:/thumbs/img2.webp' }), active)).toBe(true);
    });

    it('uses resolved thumbnail urls for dynamic thumbnails', () => {
        const active = collection({
            thumbnail: 'asset://C:/thumbs/img1.webp',
            thumbnailSourceKind: 'dynamic',
        });

        expect(isCollectionThumbnailImage(image(), active)).toBe(true);
        expect(isCollectionThumbnailImage(image({ id: 'img2', thumbnailUrl: 'asset://C:/thumbs/img2.webp' }), active)).toBe(false);
    });

    it('does not fall back to a stale thumbnail for custom-image collections', () => {
        expect(
            isCollectionThumbnailImage(
                image(),
                collection({
                    thumbnail: image().thumbnailUrl,
                    thumbnailSourceKind: 'customImage',
                })
            )
        ).toBe(false);
    });
});
