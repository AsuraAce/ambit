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

    // Generators reuse file names across folders, so a selection can hold the same name twice.
    it('keeps every item when names repeat, each with its own metadata', async () => {
        const items = [
            image({ id: 'C:/a/same.png', filename: 'same.png', notes: 'first' }),
            image({ id: 'C:/b/same.png', filename: 'same.png', notes: 'second' }),
            image({ id: 'C:/c/SAME.PNG', filename: 'SAME.PNG', notes: 'third' }),
            image({ id: 'C:/d/same-2.png', filename: 'same-2.png', notes: 'fourth' }),
        ].map((item, index) => ({ ...item, metadata: { ...item.metadata, positivePrompt: `prompt ${index}` } }));
        // The first item finishes last: names follow the selection, not the read order.
        mockedReadFile.mockImplementation(async (id) => {
            const index = items.findIndex((item) => item.id === id);
            if (index === 0) await new Promise((resolve) => setTimeout(resolve, 5));
            return new Uint8Array([index]);
        });

        await exportImagesToZip(items, 'C:/exports', 'library');

        // same-2.png is a real file, so the repeats skip that number.
        const names = ['same.png', 'same-3.png', 'SAME-4.PNG', 'same-2.png'];
        const zip = await writtenZip();
        const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
        expect(manifest.map((entry: { filename: string }) => entry.filename)).toEqual(names);
        expect(manifest.map((entry: { notes: string }) => entry.notes)).toEqual(['first', 'second', 'third', 'fourth']);
        for (const [index, name] of names.entries()) {
            expect(await zip.file(name)?.async('uint8array')).toEqual(new Uint8Array([index]));
            expect(JSON.parse(await zip.file(`metadata/${name}.json`)!.async('string'))).toEqual(items[index].metadata);
        }
    });

    it('keeps an error file for every unreadable item when names repeat', async () => {
        mockedReadFile.mockRejectedValue(new Error('read denied'));

        await exportImagesToZip(
            [image({ id: 'C:/a/same.png', filename: 'same.png' }), image({ id: 'C:/b/same.png', filename: 'same.png' })],
            'C:/exports',
            'errors'
        );

        const zip = await writtenZip();
        expect(await zip.file('same.png.error.txt')?.async('string')).toBe('Failed to read local file: C:/a/same.png');
        expect(await zip.file('same-2.png.error.txt')?.async('string')).toBe('Failed to read local file: C:/b/same.png');
    });

    it('keeps every item fetched as a fallback when names repeat', async () => {
        mockedReadFile.mockRejectedValue(new Error('not a local file'));
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string) => {
                if (url.includes('offline')) throw new Error('offline');
                return { blob: async () => new Blob([url]) };
            })
        );
        const remote = (url: string, filename: string) => image({ id: url, url, filename });

        await exportImagesToZip(
            [
                remote('https://example.test/a', 'same.png'),
                remote('https://example.test/b', 'same.png'),
                remote('https://offline.test/a', 'lost.png'),
                remote('https://offline.test/b', 'lost.png'),
            ],
            'C:/exports',
            'remote'
        );

        const zip = await writtenZip();
        const read = async (name: string) => zip.file(name)?.async('string');
        expect.soft(await read('same.png')).toBe('https://example.test/a');
        expect.soft(await read('same-2.png')).toBe('https://example.test/b');
        expect.soft(await read('lost.png.error.txt')).toBe('Failed to download source item: https://offline.test/a');
        expect.soft(await read('lost-2.png.error.txt')).toBe('Failed to download source item: https://offline.test/b');
    });

    it('never lets an item replace the manifest', async () => {
        mockedReadFile.mockResolvedValue(new Uint8Array([1]));

        await exportImagesToZip([image({ filename: 'Manifest.json' })], 'C:/exports', 'library');

        const zip = await writtenZip();
        expect(JSON.parse(await zip.file('manifest.json')!.async('string'))[0].filename).toBe('Manifest-2.json');
        expect(zip.file('Manifest-2.json')).not.toBeNull();
        expect(zip.file('Manifest.json')).toBeNull();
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
