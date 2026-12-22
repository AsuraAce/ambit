import JSZip from 'jszip';
import { AIImage, isVideoAsset } from '../types';
import { exists, writeFile } from '@tauri-apps/plugin-fs';
import { join } from '@tauri-apps/api/path';
import { readLibraryFile } from './assetScope';

/** Returns the saved file's name, which gets a number when the requested name is taken. */
export const exportImagesToZip = async (
    images: AIImage[],
    destinationFolder: string,
    zipFilename: string,
    onProgress?: (current: number, total: number) => void
): Promise<string> => {
    const zip = new JSZip();
    const metadataFolder = zip.folder('metadata')!;

    // Create a global manifest
    const manifest = images.map((img) => ({
        filename: img.filename,
        mediaType: img.mediaType ?? 'image',
        metadata: img.metadata,
        notes: img.notes,
        ...(isVideoAsset(img)
            ? {
                  video: {
                      container: img.mediaContainer,
                      mimeType: img.mediaMimeType,
                      durationMs: img.durationMs,
                      videoCodec: img.videoCodec,
                      videoProfile: img.videoProfile,
                      audioPresent: img.audioPresent,
                      audioCodec: img.audioCodec,
                      frameRateNum: img.frameRateNum,
                      frameRateDen: img.frameRateDen,
                      rotationDegrees: img.rotationDegrees,
                      probeStatus: img.probeStatus,
                      playbackStatus: img.playbackStatus,
                  },
              }
            : {}),
    }));
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));

    const total = images.length;
    let count = 0;

    // Process library items. Raw reads are binary-safe for images and videos.
    const processItem = async (img: AIImage) => {
        try {
            // Rust reads the original; the webview has no fs access to library folders.
            const data = await readLibraryFile(img.id);

            // Add the original media file to the root of the ZIP.
            zip.file(img.filename, data);

            // Add individual metadata file
            metadataFolder.file(`${img.filename}.json`, JSON.stringify(img.metadata, null, 2));
        } catch (err) {
            console.error(`Failed to read file ${img.filename}`, err);
            // Fallback: try fetching if URL is http/blob (unlikely for local files but safe)
            if (img.url.startsWith('http') || img.url.startsWith('blob:') || img.url.startsWith('data:')) {
                try {
                    const response = await fetch(img.url);
                    const blob = await response.blob();
                    zip.file(img.filename, blob);
                } catch {
                    zip.file(`${img.filename}.error.txt`, `Failed to download source item: ${img.url}`);
                }
            } else {
                zip.file(`${img.filename}.error.txt`, `Failed to read local file: ${img.id}`);
            }
        } finally {
            count++;
            if (onProgress) onProgress(count, total);
        }
    };

    let nextIndex = 0;
    const workerCount = Math.min(4, total);
    await Promise.all(
        Array.from({ length: workerCount }, async () => {
            while (nextIndex < total) {
                const index = nextIndex;
                nextIndex += 1;
                await processItem(images[index]);
            }
        })
    );

    // Generate ZIP content as Uint8Array
    const content = await zip.generateAsync({ type: 'uint8array' });

    // Save natively using Tauri
    const baseName = zipFilename.endsWith('.zip') ? zipFilename.slice(0, -'.zip'.length) : zipFilename;
    let savedName = `${baseName}.zip`;
    let finalPath = await join(destinationFolder, savedName);
    for (let suffix = 2; await exists(finalPath); suffix++) {
        savedName = `${baseName}-${suffix}.zip`;
        finalPath = await join(destinationFolder, savedName);
    }
    // createNew fails the export instead of replacing a file created since the check.
    await writeFile(finalPath, content, { createNew: true });
    return savedName;
};
