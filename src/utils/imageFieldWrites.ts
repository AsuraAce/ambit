import type { AIImage, ImageMetadata } from '../types';
import { changeImages, recordForRunningReads, type ListChange } from './runningReads';

/** The metadata fields a user can edit in the viewer. */
export type MetadataEditField = 'positivePrompt' | 'negativePrompt' | 'overrideModel' | 'tool' | 'generationMode';

/** What one metadata edit sets, or puts back: its metadata keys and where they came from. */
export interface MetadataEditValue {
    metadata: Partial<ImageMetadata>;
    fieldSources: NonNullable<ImageMetadata['fieldSources']>;
}

type ImageWriteValues = Pick<AIImage, 'isFavorite' | 'isPinned' | 'userMasked' | 'notes' | 'originalMetadata'> &
    Record<MetadataEditField, MetadataEditValue>;

/** The image fields an optimistic write changes on screen before the database confirms it. */
export type ImageWriteField = keyof ImageWriteValues;

export interface ImageFieldChange<F extends ImageWriteField> {
    id: string;
    previous: ImageWriteValues[F];
    next: ImageWriteValues[F];
}

export interface ImageFieldWrite<F extends ImageWriteField> {
    /**
     * Records how the write ended; call it once, on success and on failure. Returns, for each failed
     * image whose field no later write has taken over, the value to show again: the latest earlier
     * write to that field that did not fail, or the value before the first of them.
     */
    settle: (failedIds?: Iterable<string>) => Map<string, Pick<ImageWriteValues, F>>;
}

interface PendingValue {
    value: ImageWriteValues[ImageWriteField];
    status: 'pending' | 'succeeded' | 'failed';
}

// Every unsettled write per image field, in the order they were issued; the database applies
// them in that order, so the latest one that does not fail is what it ends up holding.
const chains = new Map<string, { field: ImageWriteField; id: string; base: ImageWriteValues[ImageWriteField]; writes: PendingValue[] }>();
const chainKey = (field: ImageWriteField, id: string) => `${field}:${id}`;

export const beginImageFieldWrite = <F extends ImageWriteField>(field: F, changes: readonly ImageFieldChange<F>[]): ImageFieldWrite<F> => {
    const entries = new Map<string, PendingValue>();
    for (const { id, previous, next } of changes) {
        const key = chainKey(field, id);
        const chain = chains.get(key) ?? { field, id, base: previous, writes: [] };
        const entry: PendingValue = { value: next, status: 'pending' };
        chain.writes.push(entry);
        chains.set(key, chain);
        entries.set(id, entry);
    }
    recordForRunningReads((images) =>
        changeImages(images, (image) => {
            const entry = entries.get(image.id);
            return entry ? applyWrite(image, field, entry) : image;
        })
    );

    let settled = false;
    return {
        settle: (failedIds = []) => {
            const reverts = new Map<string, Pick<ImageWriteValues, F>>();
            if (settled) return reverts;
            settled = true;

            const failed = new Set(failedIds);
            entries.forEach((entry, id) => {
                const key = chainKey(field, id);
                const chain = chains.get(key);
                if (!chain) return;
                entry.status = failed.has(id) ? 'failed' : 'succeeded';

                const index = chain.writes.indexOf(entry);
                const superseded = chain.writes.slice(index + 1).some((write) => write.status !== 'failed');
                if (entry.status === 'failed' && !superseded) {
                    const earlier = chain.writes
                        .slice(0, index)
                        .reverse()
                        .find((write) => write.status !== 'failed');
                    reverts.set(id, { [field]: earlier ? earlier.value : chain.base } as Pick<ImageWriteValues, F>);
                }
                if (chain.writes.every((write) => write.status !== 'pending')) chains.delete(key);
            });
            return reverts;
        },
    };
};

// An undefined value removes its key: the viewers let a key on the gallery row, even an undefined one,
// hide the value in the full record.
const patchKeys = <T extends object>(target: T | undefined, patch: Partial<T>): T => {
    const patched = { ...target, ...patch } as T;
    for (const key of Object.keys(patch) as (keyof T)[]) {
        if (patch[key] === undefined) Reflect.deleteProperty(patched, key);
    }
    return patched;
};

/** The image with one metadata edit set, or put back. */
export const applyMetadataEdit = (image: AIImage, value: MetadataEditValue): AIImage => {
    const metadata = patchKeys(image.metadata, value.metadata);
    if (Object.keys(value.fieldSources).length > 0) {
        metadata.fieldSources = patchKeys(metadata.fieldSources, value.fieldSources);
        if (Object.keys(metadata.fieldSources).length === 0) delete metadata.fieldSources;
    }
    return { ...image, metadata };
};

const isMetadataEditValue = (value: ImageWriteValues[ImageWriteField]): value is MetadataEditValue =>
    typeof value === 'object' && value !== null && 'fieldSources' in value && 'metadata' in value;

/** The image as the database has it once this write lands. A write that failed by now changes nothing. */
const applyWrite = (image: AIImage, field: ImageWriteField, { value, status }: PendingValue): AIImage => {
    if (status === 'failed') return image;
    if (isMetadataEditValue(value)) return applyMetadataEdit(image, value);
    // The database keeps the original it already has.
    if (field === 'originalMetadata' && image.originalMetadata) return image;
    return { ...image, [field]: value };
};

/**
 * Every write that is unsettled now, as a change to a list. A database read that starts now may still
 * miss them. Whether a write failed is looked up when the change is made.
 */
export const pendingImageFieldChange = (): ListChange => {
    const pending = new Map<string, { field: ImageWriteField; write: PendingValue }[]>();
    chains.forEach(({ field, id, writes }) => {
        pending.set(id, [...(pending.get(id) ?? []), ...writes.map((write) => ({ field, write }))]);
    });
    return (images) =>
        changeImages(images, (image) =>
            (pending.get(image.id) ?? []).reduce((current, { field, write }) => applyWrite(current, field, write), image)
        );
};

/** For tests only: the number of image fields with an unsettled write. */
export const countPendingImageFieldWritesForTests = (): number => chains.size;

/** For tests only: forgets every unsettled write, so one test's pending writes cannot reach the next. */
export const resetImageFieldWritesForTests = (): void => chains.clear();
