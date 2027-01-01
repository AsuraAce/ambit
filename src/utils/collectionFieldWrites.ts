import type * as React from 'react';
import type { Collection } from '../types';

interface PendingPatch {
    patch: Partial<Collection>;
    status: 'pending' | 'succeeded' | 'failed';
}

// Every unsettled write per collection and set of fields, in the order they were issued; the database
// applies them in that order, so the latest one that does not fail is what it ends up holding.
const chains = new Map<string, { base: Partial<Collection>; writes: PendingPatch[] }>();

const pickFields = (collection: Collection, fields: (keyof Collection)[]): Partial<Collection> =>
    Object.fromEntries(fields.map((field) => [field, collection[field]]));

/**
 * Shows a change to some fields of a collection before the database confirms it. Fields changed together
 * are put back together. Call `landed` or `rollBack` once the write has ended; only the first call counts.
 *
 * `rollBack` leaves the fields alone when a later write to them has not failed. Otherwise it shows the latest
 * earlier write that did not fail, or the values from before the first of them (as `imageFieldWrites` does).
 */
export const showCollectionFieldWrite = (
    setAllCollections: React.Dispatch<React.SetStateAction<Collection[]>>,
    previous: Collection,
    patch: Partial<Collection>
) => {
    const { id } = previous;
    const show = (values: Partial<Collection>) =>
        setAllCollections((prev) => prev.map((collection) => (collection.id === id ? { ...collection, ...values } : collection)));
    show(patch);

    const fields = Object.keys(patch).sort() as (keyof Collection)[];
    const key = `${fields.join()}:${id}`;
    const chain = chains.get(key) ?? { base: pickFields(previous, fields), writes: [] };
    const entry: PendingPatch = { patch, status: 'pending' };
    chain.writes.push(entry);
    chains.set(key, chain);

    const settle = (status: 'succeeded' | 'failed') => {
        if (entry.status !== 'pending') return;
        entry.status = status;
        if (chain.writes.every((write) => write.status !== 'pending')) chains.delete(key);
        if (status === 'succeeded') return;

        const index = chain.writes.indexOf(entry);
        if (chain.writes.slice(index + 1).some((write) => write.status !== 'failed')) return;
        const earlier = chain.writes
            .slice(0, index)
            .reverse()
            .find((write) => write.status !== 'failed');
        show(earlier ? earlier.patch : chain.base);
    };
    return { landed: () => settle('succeeded'), rollBack: () => settle('failed') };
};

/** For tests only: forgets every unsettled write, so one test's pending writes cannot reach the next. */
export const resetCollectionFieldWritesForTests = (): void => chains.clear();
