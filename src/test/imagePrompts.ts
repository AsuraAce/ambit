import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

const migration = readFileSync(new URL('../../src-tauri/src/db/migrations/m88_image_prompts.rs', import.meta.url), 'utf8');
const sql = /sql: r#"([\s\S]*?)"#/.exec(migration)?.[1];
if (!sql) throw new Error('The image_prompts migration was not found');

/** Adds the table that prompt searches read, with the app's own upgrade: `images` must exist, filled or not. */
export const createImagePrompts = (db: DatabaseSync): void => db.exec(sql);
