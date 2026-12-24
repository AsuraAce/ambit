import type { AIImage, ImageMetadata, VideoMetadataField } from '../types';
import { beginImageFieldWrite, type MetadataEditField, type MetadataEditValue } from '../utils/imageFieldWrites';
import { updateLoadedImage } from '../utils/loadedImages';
import { getImagesByIds, revertImageMetadata, updateImageMetadataFields } from './db/imageRepo';

type AddToast = (message: string, type: 'success' | 'error' | 'warning') => void;

interface MetadataEdit {
    updates: Partial<ImageMetadata>;
    /** The fields marked as set by the user. */
    sourceFields: VideoMetadataField[];
    /** Whether the edit keeps the metadata it started from for "Revert to original". */
    keepsOriginal?: boolean;
    savedMessage?: string;
    failedMessage: string;
}

/** The metadata edits and reverts of one image that are still running. */
interface MetadataWrites {
    running: number;
    /** Counts every write started, so a read can tell that a newer one overtook it. */
    started: number;
    /** A revert landed and the image has not been read back since. */
    reverted: boolean;
}

// An undefined value removes its key: the viewers let a key on the gallery row, even an undefined one,
// hide the value in the full record.
const patchKeys = <T extends object>(target: T | undefined, patch: Partial<T>): T => {
    const patched = { ...target, ...patch } as T;
    for (const key of Object.keys(patch) as (keyof T)[]) {
        if (patch[key] === undefined) Reflect.deleteProperty(patched, key);
    }
    return patched;
};

const applyMetadataEdit = (image: AIImage, value: MetadataEditValue): AIImage => {
    const metadata = patchKeys(image.metadata, value.metadata);
    if (Object.keys(value.fieldSources).length > 0) {
        metadata.fieldSources = patchKeys(metadata.fieldSources, value.fieldSources);
        if (Object.keys(metadata.fieldSources).length === 0) delete metadata.fieldSources;
    }
    return { ...image, metadata };
};

const metadataWrites = new Map<string, MetadataWrites>();

const runMetadataWrite = async (id: string, write: () => Promise<void>, isRevert = false): Promise<void> => {
    const writes = metadataWrites.get(id) ?? { running: 0, started: 0, reverted: false };
    metadataWrites.set(id, writes);
    writes.running += 1;
    writes.started += 1;
    try {
        await write();
        if (isRevert) writes.reverted = true;
    } finally {
        writes.running -= 1;
        if (writes.running === 0 && !writes.reverted) metadataWrites.delete(id);
    }
};

// A revert replaces every metadata field, so the screen cannot tell what an edit that overlapped it left
// behind. The last of them to end reads the image back instead (#672). Returns false if that read failed.
const showRevertedImage = async (id: string, addToast: AddToast): Promise<boolean> => {
    const writes = metadataWrites.get(id);
    if (!writes?.reverted || writes.running > 0) return true;

    const { started } = writes;
    const revertedImage = await getImagesByIds([id]).then(
        ([image]) => image,
        (error) => {
            console.error('[Metadata] Failed to read the reverted image', error);
            return undefined;
        }
    );
    if (writes.started !== started) return true;
    metadataWrites.delete(id);
    if (!revertedImage) {
        addToast('Metadata reverted, but the image could not be refreshed.', 'warning');
        return false;
    }

    // Only what a revert changes: a change to another field may still be on its way to the database.
    const { metadata, originalMetadata } = revertedImage;
    updateLoadedImage(id, (current) => ({ ...current, metadata, originalMetadata }));
    return true;
};

/**
 * Shows a metadata edit at once in every open view and saves it. A failed save puts back only what this
 * edit changed (#498). Returns whether it was saved.
 */
export const saveMetadataEdit = async (
    img: AIImage,
    field: MetadataEditField,
    addToast: AddToast,
    { updates, sourceFields, keepsOriginal = true, savedMessage = 'Updated', failedMessage }: MetadataEdit
): Promise<boolean> => {
    const { id, metadata } = img;
    const next: MetadataEditValue = {
        metadata: updates,
        fieldSources: Object.fromEntries(sourceFields.map((key) => [key, 'user_override'])),
    };
    const previous: MetadataEditValue = {
        metadata: Object.fromEntries(Object.keys(updates).map((key) => [key, metadata[key as keyof ImageMetadata]])),
        fieldSources: Object.fromEntries(sourceFields.map((key) => [key, metadata.fieldSources?.[key]])),
    };
    const originalMetadata = img.originalMetadata || { ...metadata };

    updateLoadedImage(id, (current) => ({
        ...applyMetadataEdit(current, next),
        ...(keepsOriginal ? { originalMetadata: current.originalMetadata || originalMetadata } : {}),
    }));
    // Recorded after the optimistic update, so a throw there leaves no unsettled write behind.
    const write = beginImageFieldWrite(field, [{ id, previous, next }]);
    const originalWrite = beginImageFieldWrite(
        'originalMetadata',
        keepsOriginal ? [{ id, previous: img.originalMetadata, next: originalMetadata }] : []
    );
    try {
        await runMetadataWrite(id, () => updateImageMetadataFields(id, { ...updates }));
    } catch (error) {
        console.error(`[Metadata] ${failedMessage}`, error);
        const revert = write.settle([id]).get(id);
        const originalRevert = originalWrite.settle([id]).get(id);
        if (revert || originalRevert) {
            updateLoadedImage(id, (current) => ({
                ...(revert ? applyMetadataEdit(current, revert[field]) : current),
                ...originalRevert,
            }));
        }
        addToast(failedMessage, 'error');
        await showRevertedImage(id, addToast);
        return false;
    }
    write.settle();
    originalWrite.settle();
    addToast(savedMessage, 'success');
    await showRevertedImage(id, addToast);
    return true;
};

/** Puts back the original metadata and shows it in every open view. Returns false when either step failed. */
export const revertMetadata = async (id: string, addToast: AddToast): Promise<boolean> => {
    try {
        await runMetadataWrite(id, () => revertImageMetadata(id), true);
    } catch (error) {
        console.error('[Metadata] Failed to revert to the original', error);
        addToast('Failed to revert to the original', 'error');
        // An earlier revert may have landed and left the reading back to this one.
        await showRevertedImage(id, addToast);
        return false;
    }
    return showRevertedImage(id, addToast);
};
