// @vitest-environment node
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getUnoptimizedImageEntries, getUnoptimizedImages, getUnoptimizedImagesCount } from '../maintenanceRepo';
import { getImageFieldsLight } from '../repoUtils';

const mocks = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('../connection', () => ({ getDb: mocks.getDb, dbMutex: {} }));
vi.mock('../../runtime', () => ({ isBrowserMockMode: () => false, isTauriRuntime: () => true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => path }));

// Versions up to 0.4 marked an image corrupt for good after one failed thumbnail (#620). The native repair
// takes such images again, so the Maintenance scan has to count and submit them too.
describe('thumbnail repair candidates over SQLite', () => {
    let db: DatabaseSync;

    beforeEach(() => {
        db = new DatabaseSync(':memory:');
        const columns = [...getImageFieldsLight('').split(','), 'invoke_scope_hidden'].map((column) => column.trim());
        // Stands in for the view of the same name, which the Rust migration tests cover.
        db.exec(`CREATE TABLE thumbnail_repair_required (${columns.join(',')})`);
        const insert = db.prepare(
            `INSERT INTO thumbnail_repair_required (id, path, timestamp, media_type, invoke_scope_hidden, is_deleted, is_missing, is_corrupt)
             VALUES (?, ?, ?, 'image', 0, ?, 0, ?)`
        );
        insert.run('marked', 'C:/library/marked.png', 3, 0, 1);
        insert.run('plain', 'C:/library/plain.png', 2, 0, 0);
        insert.run('deleted', 'C:/library/deleted.png', 1, 1, 0);
        mocks.getDb.mockResolvedValue({
            select: async (sql: string, params: SQLInputValue[] = []) => db.prepare(sql).all(...params),
        });
    });
    afterEach(() => db?.close());

    it('includes images that an old version marked corrupt', async () => {
        await expect(getUnoptimizedImagesCount()).resolves.toBe(2);
        expect((await getUnoptimizedImageEntries(null, 10)).map(({ id }) => id)).toEqual(['marked', 'plain']);
        expect((await getUnoptimizedImages()).map(({ id }) => id)).toEqual(['marked', 'plain']);
    });
});
