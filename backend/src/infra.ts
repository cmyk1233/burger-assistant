import { createHash } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const day = 86_400_000;
export const mib = 1024 ** 2;
export const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const fileBytes = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
export const normalize = (text: string) => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ').replace(/[?!]+$/, '');

export function writable(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 4_000, enableForeignKeyConstraints: true });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON; PRAGMA cache_size=-16000;');
  return db;
}

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function migrate(db: DatabaseSync, scripts: string[]) {
  transaction(db, () => {
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
    if (version > scripts.length) throw new Error('This database requires a newer Burger build.');
    for (let i = version; i < scripts.length; i++) {
      db.exec(scripts[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    }
  });
}

export class ByteLRU<T> {
  #items = new Map<string, { value: T; size: number; expires: number }>();
  bytes = 0;

  constructor(public limit: number) {}

  get(key: string) {
    const item = this.#items.get(key);
    if (!item) return;
    this.delete(key);
    if (item.expires <= Date.now()) return;
    this.#items.set(key, item);
    this.bytes += item.size;
    return item.value;
  }

  set(key: string, value: T, expires = Date.now() + 5 * 60_000) {
    this.delete(key);
    const size = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(value)) + 96;
    if (size > this.limit) return;
    this.#items.set(key, { value, size, expires });
    this.bytes += size;
    this.#evict();
  }

  delete(key: string) {
    const item = this.#items.get(key);
    if (item) this.bytes -= item.size;
    this.#items.delete(key);
  }

  trim() {
    for (const [key, item] of this.#items) if (item.expires <= Date.now()) this.delete(key);
    this.#evict();
  }

  #evict() {
    while (this.bytes > this.limit) this.delete(this.#items.keys().next().value!);
  }

  clear() { this.#items.clear(); this.bytes = 0; }
}
