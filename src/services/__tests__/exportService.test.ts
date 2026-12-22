import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from '@tauri-apps/api/path';
import { exists, writeFile } from '@tauri-apps/plugin-fs';
import { GeneratorTool, type AIImage, type VideoAsset } from '../../types';
import { exportImagesToZip } from '../exportService';
import { readLibraryFile } from '../assetScope';

// #415: originals come from Rust, which reads only granted files; the webview has
// no fs-plugin access to library folders.
vi.mock('@tauri-apps/plugin-fs', () => ({ exists: vi.fn(), writeFile: vi.fn() }));
vi.mock('../assetScope', () => ({ readLibraryFile: vi.fn() }));
vi.mock('@tauri-apps/api/path', () => ({ join: vi.fn() }));

const mockedReadFile = vi.mocked(readLibraryFile);
const mockedExists = vi.mocked(exists);
const mockedWriteFile = vi.mocked(writeFile);
const mockedJoin = vi.mocked(join);

const image = (overrides: Partial<AIImage> = {}): AIImage => ({
    id: 'C:/images/photo.png',
    url: 'asset://C:/images/photo.png',
    thumbnailUrl: 'asset://C:/thumbs/photo.webp',
    filename: 'photo.png',
    timestamp: 1,
    width: 512,
    height: 512,
    isFavorite: false,
    notes: 'keeper',
    metadata: {
        tool: GeneratorTool.COMFYUI,
        model: 'flux',
        steps: 20,
        cfg: 7,
        sampler: 'Euler',
        positivePrompt: 'portrait',
        negativePrompt: '',
    },
    ...overrides,
});

const writtenZip = async () => {
    const bytes = mockedWriteFile.mock.calls[0][1];
    if (!(bytes instanceof Uint8Array)) {
        throw new Error('Expected exportService to write ZIP bytes');
    }
    return JSZip.loadAsync(bytes);
};

describe('exportImagesToZip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mockedJoin.mockImplementation(async (...parts) => parts.join('/'));
        mockedExists.mockResolvedValue(false);
        mockedWriteFile.mockResolvedValue(undefined);
    });

    it('archives local images, metadata, and a manifest while reporting progress', async () => {
        mockedReadFile.mockResolvedValueOnce(new Uint8Array([1, 2, 3]));
        const onProgress = vi.fn();

        await exportImagesToZip([image()], 'C:/exports', 'library', onProgress);

        expect(mockedJoin).toHaveBeenCalledWith('C:/exports', 'library.zip');
        expect(onProgress).toHaveBeenCalledWith(1, 1);
        const zip = await writtenZip();
        expect(await zip.file('photo.png')?.async('uint8array')).toEqual(new Uint8Array([1, 2, 3]));
        expect(JSON.parse(await zip.file('metadata/photo.png.json')!.async('string'))).toEqual(image().metadata);
        expect(JSON.parse(await zip.file('manifest.json')!.async('string'))).toEqual([
            {
                filename: 'photo.png',
                mediaType: 'image',
                metadata: image().metadata,
                notes: 'keeper',
            },
        ]);
    });

    // #628: a second export with the same name silently replaced the first zip.
    it('keeps every earlier zip when exports share a name and folder', async () => {
        const disk = new Map<string, unknown>();
        mockedExists.mockImplementation(async (path) => disk.has(String(path)));
        mockedWriteFile.mockImplementation(async (path, data) => {
            disk.set(String(path), data);
        });
        mockedReadFile.mockResolvedValue(new Uint8Array([1]));

        const names = [
            await exportImagesToZip([image()], 'C:/exports', 'library'),
            await exportImagesToZip([image()], 'C:/exports', 'library.zip'),
            await exportImagesToZip([image()], 'C:/exports', 'library'),
        ];

        expect([...disk.keys()]).toEqual(['C:/exports/library.zip', 'C:/exports/library-2.zip', 'C:/exports/library-3.zip']);
        expect(names).toEqual(['library.zip', 'library-2.zip', 'library-3.zip']);
    });

    it('refuses to replace a file that appears after the name was checked', async () => {
        mockedReadFile.mockResolvedValue(new Uint8Array([1]));

        await exportImagesToZip([image()], 'C:/exports', 'library');

        expect(mockedWriteFile).toHaveBeenCalledWith('C:/exports/library.zip', expect.any(Uint8Array), { createNew: true });
    });

    it('archives original video bytes alongside images', async () => {
        const videoBytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
        mockedReadFile.mockResolvedValueOnce(videoBytes);
        const clip: VideoAsset = {
            ...image(),
            id: 'C:/videos/clip.mp4',
            url: 'asset://C:/videos/clip.mp4',
            filename: 'clip.mp4',
            mediaType: 'video',
            durationMs: 2500,
            videoCodec: 'h264',
            audioPresent: true,
            rotationDegrees: 0,
            probeStatus: 'ready',
            playbackStatus: 'playable',
        };

        await exportImagesToZip([clip], 'C:/exports', 'videos');

        const zip = await writtenZip();
        expect(await zip.file('clip.mp4')?.async('uint8array')).toEqual(videoBytes);
        expect(JSON.parse(await zip.file('manifest.json')!.async('string'))[0]).toMatchObject({
            filename: 'clip.mp4',
            mediaType: 'video',
            video: {
                durationMs: 2500,
                videoCodec: 'h264',
                audioPresent: true,
                playbackStatus: 'playable',
            },
        });
    });

    it('bounds concurrent source reads for large mixed selections', async () => {
        type FileBytes = Awaited<ReturnType<typeof readLibraryFile>>;
        const resolvers: Array<(value: FileBytes) => void> = [];
        const reads = Array.from({ length: 6 }, () => new Promise<FileBytes>((resolve) => resolvers.push(resolve)));
        let readIndex = 0;
        mockedReadFile.mockImplementation(() => reads[readIndex++]);
        const items = Array.from({ length: 6 }, (_, index) =>
            image({
                id: `C:/library/item-${index}.mp4`,
                filename: `item-${index}.mp4`,
                mediaType: 'video',
            })
        );

        const exportPromise = exportImagesToZip(items, 'C:/exports', 'bounded');
        await vi.waitFor(() => expect(mockedReadFile).toHaveBeenCalledTimes(4));
        resolvers.slice(0, 4).forEach((resolve) => resolve(new Uint8Array([1])));
        await vi.waitFor(() => expect(mockedReadFile).toHaveBeenCalledTimes(6));
        resolvers.slice(4).forEach((resolve) => resolve(new Uint8Array([2])));

        await exportPromise;
    });

    it('falls back to fetch for supported remote and data URLs', async () => {
        const images = [
            image({ id: 'http', url: 'https://example.test/a.png', filename: 'a.png' }),
            image({ id: 'blob', url: 'blob:ambit-image', filename: 'b.png' }),
            image({ id: 'data', url: 'data:image/png;base64,AQ==', filename: 'c.png' }),
        ];
        mockedReadFile.mockRejectedValue(new Error('not a local file'));
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => ({ blob: async () => new Blob(['remote']) }))
        );

        await exportImagesToZip(images, 'C:/exports', 'remote.zip');

        expect(fetch).toHaveBeenCalledTimes(3);
        expect(mockedJoin).toHaveBeenCalledWith('C:/exports', 'remote.zip');
        const zip = await writtenZip();
        expect(zip.file('a.png')).not.toBeNull();
        expect(zip.file('b.png')).not.toBeNull();
        expect(zip.file('c.png')).not.toBeNull();
    });

    it('records readable error files for local and failed remote sources', async () => {
        mockedReadFile.mockRejectedValue(new Error('read denied'));
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));

        await exportImagesToZip(
            [
                image({ id: 'C:/missing.png', url: 'asset://C:/missing.png', filename: 'local.png' }),
                image({ id: 'remote', url: 'https://example.test/missing.png', filename: 'remote.png' }),
            ],
            'C:/exports',
            'errors'
        );

        const zip = await writtenZip();
        expect(await zip.file('local.png.error.txt')!.async('string')).toBe('Failed to read local file: C:/missing.png');
        expect(await zip.file('remote.png.error.txt')!.async('string')).toBe(
            'Failed to download source item: https://example.test/missing.png'
        );
    });
});
