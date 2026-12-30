import Database from '@tauri-apps/plugin-sql';
import { commands } from '../../bindings';
import { unwrap } from '../../utils/spectaUtils';
import { measureStartupPhase, startupDiagnostics } from '../../utils/startupDiagnostics';
import { UpgradeBackupError } from './upgradeBackupError';

let db: Database | null = null;
let dbInitialized = false;
let dbInitializationPromise: Promise<Database> | null = null;
let dbUrlPromise: Promise<string> | null = null;
const SLOW_STARTUP_PHASE_MS = 1000;

export type StartupDbPhase =
    | 'Preparing library database'
    | 'Opening library'
    | 'Backing up library'
    | 'Updating database schema'
    | 'Optimizing database'
    | 'Loading library';

interface GetDbOptions {
    onPhase?: (phase: StartupDbPhase) => void;
    /** Upgrade the library even though it could not be backed up. Only the user decides this. */
    withoutUpgradeBackup?: boolean;
}

const logStartupDbPhase = (phase: string, startedAt: number) => {
    const elapsed = Math.round(performance.now() - startedAt);
    const message = `[Startup DB] ${phase} completed in ${elapsed}ms`;
    if (elapsed >= SLOW_STARTUP_PHASE_MS) {
        console.warn(message);
    } else {
        console.info(message);
    }
};

// Simple Mutex to prevent concurrent write transactions
export class Mutex {
    private mutex = Promise.resolve();
    lock(): Promise<() => void> {
        return new Promise((resolve) => {
            this.mutex = this.mutex.then(() => {
                return new Promise<void>((unlock) => {
                    resolve(unlock);
                });
            });
        });
    }

    async dispatch<T>(fn: (() => T) | (() => PromiseLike<T>)): Promise<T> {
        const unlock = await this.lock();
        try {
            return await Promise.resolve(fn());
        } finally {
            unlock();
        }
    }
}

export const dbMutex = new Mutex();

const getMainDatabaseUrl = () => {
    if (!dbUrlPromise) {
        dbUrlPromise = unwrap(commands.getMainDatabaseUrl()).catch((error) => {
            dbUrlPromise = null;
            throw error;
        });
    }
    return dbUrlPromise;
};

// The copy only. A failed check reports the neutral phase and never decides
// whether `Database.load` runs its migrations.
const getOpeningPhase = async (): Promise<StartupDbPhase> => {
    try {
        const pending = await unwrap(commands.getPendingMigrationCount());
        return pending > 0 ? 'Updating database schema' : 'Opening library';
    } catch (error) {
        console.warn('[Startup DB] Could not check pending migrations', error);
        return 'Opening library';
    }
};

// `Database.load` upgrades the library, and earlier versions cannot open it afterwards. The
// backend decides whether an upgrade is due, so this runs before every first load.
const backUpBeforeUpgrade = async () => {
    try {
        await unwrap(commands.backUpBeforeUpgrade());
    } catch (error) {
        throw new UpgradeBackupError(error instanceof Error ? error.message : String(error));
    }
};

// A reload keeps this process's plugin pool, which `Database.load` (and so the migrations)
// already opened for this URL. Loading again would wait for every query the previous page left
// running, minutes on a large library (#431). A first start has no pool and always loads.
const REUSE_RETRY_DELAY_MS = 250;
// Each timed-out probe already waited the pool's 30 s acquire timeout, so this is about two minutes.
const REUSE_MAX_TIMEOUTS = 4;
// sqlx's `Error::PoolTimedOut`: the pool exists, but the previous page's queries hold every connection.
const POOL_ACQUIRE_TIMEOUT = 'pool timed out while waiting for an open connection';
const reuseLoadedDatabase = async (databaseUrl: string): Promise<Database | null> => {
    const loaded = Database.get(databaseUrl);
    for (let attempt = 1; ; attempt += 1) {
        try {
            await loaded.select('SELECT 1');
            return loaded;
        } catch (error) {
            // Only an acquire timeout is worth waiting out: a load would only queue behind those
            // queries. "Not loaded" means this process has no pool yet. Any other failure, or a
            // pool still busy after the cap, goes to the load, which migrates or reports the error.
            if (!String(error).includes(POOL_ACQUIRE_TIMEOUT)) return null;
            if (attempt >= REUSE_MAX_TIMEOUTS) {
                console.warn('[Startup DB] The open database pool stayed busy; loading it again', error);
                return null;
            }
            if (attempt === 1) console.warn('[Startup DB] Waiting for the open database pool', error);
            await new Promise((resolve) => setTimeout(resolve, REUSE_RETRY_DELAY_MS));
        }
    }
};

export const getDb = async (options: GetDbOptions = {}) => {
    if (!dbInitialized) {
        const loadStartedAt = performance.now();
        if (!dbInitializationPromise) {
            dbInitializationPromise = (async () => {
                if (!db) {
                    const databaseUrl = await getMainDatabaseUrl();
                    const reused = await reuseLoadedDatabase(databaseUrl);
                    if (reused) {
                        options.onPhase?.('Opening library');
                        db = reused;
                        logStartupDbPhase('Database reuse', loadStartedAt);
                    } else {
                        const openingPhase = await getOpeningPhase();
                        if (!options.withoutUpgradeBackup) {
                            if (openingPhase === 'Updating database schema') options.onPhase?.('Backing up library');
                            await backUpBeforeUpgrade();
                        }
                        options.onPhase?.(openingPhase);
                        db = await measureStartupPhase('database-schema', () => Database.load(databaseUrl));
                        logStartupDbPhase('Database.load', loadStartedAt);
                    }
                }

                const activeDb = db;
                if (!activeDb) throw new Error('Database connection was not initialized.');
                const finishOptimization = startupDiagnostics.start('database-optimization');
                options.onPhase?.('Optimizing database');
                let optimizationError: unknown;

                const pragmaStartedAt = performance.now();
                const finishPragmas = startupDiagnostics.start('database-pragmas');
                try {
                    // Retain the measured legacy policy on one pooled connection.
                    // Applying these settings to every physical connection was rejected
                    // after synthetic latency and memory regressions.
                    await activeDb.execute('PRAGMA journal_mode=WAL');
                    await activeDb.execute('PRAGMA synchronous=NORMAL');
                    await activeDb.execute('PRAGMA busy_timeout=60000');
                    await activeDb.execute('PRAGMA cache_size=-64000');
                    await activeDb.execute('PRAGMA temp_store=MEMORY');
                    await activeDb.execute('PRAGMA mmap_size=268435456');
                    logStartupDbPhase('Performance PRAGMAs', pragmaStartedAt);
                    finishPragmas();
                } catch (error) {
                    optimizationError = error;
                    finishPragmas('failed', error);
                    console.error('[DB] Failed to set optional PRAGMAs', error);
                }

                const indexStartedAt = performance.now();
                const finishIndexes = startupDiagnostics.start('database-indexes');
                try {
                    await activeDb.execute(
                        'CREATE INDEX IF NOT EXISTS idx_images_fast_sort_v3 ON images(is_deleted, IFNULL(is_intermediate_gen, 0), IFNULL(is_grid_gen, 0), timestamp DESC, id DESC)'
                    );
                    await activeDb.execute(
                        'CREATE INDEX IF NOT EXISTS idx_images_model_stats_v2 ON images(is_deleted, IFNULL(is_intermediate_gen, 0), IFNULL(is_grid_gen, 0), resolved_model_name, model_name)'
                    );
                    await activeDb.execute(
                        'CREATE INDEX IF NOT EXISTS idx_images_privacy_fast_sort_v1 ON images(is_deleted, IFNULL(is_intermediate_gen, 0), IFNULL(is_grid_gen, 0), privacy_hidden, timestamp DESC, id DESC)'
                    );
                    await activeDb.execute(
                        'CREATE INDEX IF NOT EXISTS idx_images_privacy_model_stats_v1 ON images(is_deleted, IFNULL(is_intermediate_gen, 0), IFNULL(is_grid_gen, 0), privacy_hidden, resolved_model_name, model_name)'
                    );
                    await activeDb.execute(
                        'CREATE INDEX IF NOT EXISTS idx_images_name_sort_v1 ON images(is_deleted, IFNULL(is_intermediate_gen, 0), IFNULL(is_grid_gen, 0), path ASC, id ASC)'
                    );
                    await activeDb.execute(
                        'CREATE INDEX IF NOT EXISTS idx_images_size_sort_v1 ON images(is_deleted, IFNULL(is_intermediate_gen, 0), IFNULL(is_grid_gen, 0), file_size DESC, id DESC)'
                    );
                    logStartupDbPhase('Frontend covering indexes', indexStartedAt);
                    finishIndexes();
                } catch (error) {
                    optimizationError ??= error;
                    finishIndexes('failed', error);
                    console.error('[DB] Failed to create optional indexes', error);
                }

                // Optional setup must never discard a database that loaded successfully.
                dbInitialized = true;
                if (optimizationError) finishOptimization('failed', optimizationError);
                else finishOptimization();
                return activeDb;
            })().catch((error) => {
                dbInitializationPromise = null;
                throw error;
            });
        }
        await dbInitializationPromise;
    }
    options.onPhase?.('Loading library');
    return db!;
};
