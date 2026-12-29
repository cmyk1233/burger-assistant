import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { ByteLRU, migrate, normalize, sha, transaction, writable, day, mib } from './infra.js';
import type { SourceLink } from './contracts.js';

export const categories = [
  'General knowledge', 'Mathematics', 'Science', 'Physics', 'Chemistry', 'Biology', 'History',
  'Geography', 'Technology', 'Computer hardware', 'Software', 'Windows', 'Programming',
  'Artificial intelligence', 'Automotive repair', 'Automotive engineering', 'Education',
  'Languages', 'Translation', 'Grammar', 'Religion', 'Philosophy', 'Literature', 'Business',
  'Economics', 'Careers', 'Fitness', 'Nutrition', 'Health information', 'Cooking', 'Sports',
  'Entertainment', 'Video games', 'Roblox development', 'Unity development', 'Blender',
  'Graphic design', 'Troubleshooting', 'Everyday questions', 'How-to guides', 'Unit conversions',
  'Definitions', 'Frequently asked questions',
];

export function categoryFor(text: string, collection = '') {
  const value = `${text} ${collection}`.toLowerCase();
  const rules: [RegExp, string][] = [
    [/\broblox\b/, 'Roblox development'], [/\bunity(?: engine)?\b/, 'Unity development'],
    [/\bblender\b/, 'Blender'], [/\bwindows\b/, 'Windows'],
    [/programming|stack overflow|\bpython\b|javascript|rust reference|mdn|github/, 'Programming'],
    [/artificial intelligence|neural network|machine learning/, 'Artificial intelligence'],
    [/vehicle|ford taurus|automotive|engine displacement/, 'Automotive engineering'],
    [/cooking|recipe|kitchen/, 'Cooking'], [/physics|electromagnet|astronomy|cosmolog/, 'Physics'],
    [/biology|photosynthesis|ecology/, 'Biology'], [/chemistry|chemical compound/, 'Chemistry'],
    [/earthscience|geography|capital city|wikidata/, 'Geography'], [/gaming|video game/, 'Video games'],
    [/mathematics|algebra|theorem|calculus/, 'Mathematics'], [/grammar|etymology|wiktionary/, 'Grammar'],
    [/medical|disease|symptom|medicine/, 'Health information'], [/history|historical|ancient/, 'History'],
    [/economics|monetar|inflation/, 'Economics'], [/artwork|typography|graphic design/, 'Graphic design'],
    [/wikibooks|education|curriculum/, 'Education'], [/diy|troubleshoot|superuser|askubuntu/, 'Troubleshooting'],
    [/fitness|workout|exercise/, 'Fitness'], [/religion|theology/, 'Religion'],
    [/novel|poetry|literature/, 'Literature'],
  ];
  return rules.find(([pattern]) => pattern.test(value))?.[1] ?? 'General knowledge';
}

export type EntryInput = {
  title: string; text: string; url?: string; collection?: string; license?: string; question?: string;
  aliases?: string[]; shortAnswer?: string; explanation?: string; category?: string; subcategory?: string;
  keywords?: string[]; related?: string[]; published?: string; verified?: number; expires?: number;
  reliability?: number; confidence?: number; language?: string; origin?: 'manual' | 'dataset' | 'document' | 'curated';
  factKey?: string;
};

export type CatalogEntry = {
  id: string; title: string; question: string | null; shortAnswer: string | null; category: string;
  subcategory: string | null; url: string | null; collection: string; license: string; hash: string;
  version: number; verified: number | null; expires: number | null; reliability: number;
  confidence: number; published: string | null; collected: number; language: string; keywords: string[];
  related: string[]; retrievals: number; feedback: number; origin: string; factKey: string | null;
};

export type Candidate = { key: string; text: string; source: SourceLink; category: string; reliability: number;
  verified: number | null; expires: number | null; id?: string; heading?: string; contentHash?: string };

const migration = `
  CREATE TABLE revisions(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL);
  INSERT INTO revisions VALUES(1, 1);
  CREATE TABLE categories(name TEXT PRIMARY KEY);
  CREATE TABLE sources(id INTEGER PRIMARY KEY, collection TEXT NOT NULL, host TEXT NOT NULL,
    license TEXT NOT NULL, UNIQUE(collection,host,license));
  CREATE TABLE content(hash TEXT PRIMARY KEY, codec TEXT NOT NULL CHECK(codec='zstd'),
    bytes BLOB NOT NULL, raw_bytes INTEGER NOT NULL CHECK(raw_bytes>0));
  CREATE TABLE entries(
    rid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, title TEXT NOT NULL, title_key TEXT NOT NULL,
    question TEXT, short_answer TEXT, explanation TEXT, category TEXT NOT NULL REFERENCES categories(name),
    subcategory TEXT, keywords TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(keywords)),
    related TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(related)),
    source INTEGER NOT NULL REFERENCES sources(id), url TEXT,
    published TEXT, collected INTEGER NOT NULL, verified INTEGER, expires INTEGER,
    reliability REAL NOT NULL CHECK(reliability BETWEEN 0 AND 1),
    confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),
    language TEXT NOT NULL, content_hash TEXT NOT NULL, version INTEGER NOT NULL,
    retrievals INTEGER NOT NULL DEFAULT 0 CHECK(retrievals>=0), feedback INTEGER NOT NULL DEFAULT 0,
    origin TEXT NOT NULL CHECK(origin IN ('manual','dataset','document','curated')), fact_key TEXT UNIQUE);
  CREATE UNIQUE INDEX entries_url ON entries(url) WHERE url IS NOT NULL AND fact_key IS NULL;
  CREATE INDEX entries_title ON entries(title_key,rid);
  CREATE INDEX entries_category ON entries(category,rid DESC);
  CREATE INDEX entries_content ON entries(content_hash);
  CREATE TABLE aliases(key TEXT NOT NULL, entry TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    phrase TEXT NOT NULL, PRIMARY KEY(key,entry)) WITHOUT ROWID;
  CREATE TABLE sections(rid INTEGER PRIMARY KEY, entry TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL, heading TEXT NOT NULL, hash TEXT NOT NULL REFERENCES content(hash), UNIQUE(entry,ordinal));
  CREATE INDEX sections_hash ON sections(hash);
  CREATE VIRTUAL TABLE section_fts USING fts5(title,body,content='',contentless_delete=1,tokenize='porter unicode61 remove_diacritics 2');
  CREATE TRIGGER remove_section AFTER DELETE ON sections BEGIN DELETE FROM section_fts WHERE rowid=old.rid; END;
  CREATE TABLE versions(entry TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE, version INTEGER NOT NULL,
    created INTEGER NOT NULL, metadata TEXT NOT NULL CHECK(json_valid(metadata)), PRIMARY KEY(entry,version));
  CREATE TABLE version_content(entry TEXT NOT NULL, version INTEGER NOT NULL, ordinal INTEGER NOT NULL,
    hash TEXT NOT NULL REFERENCES content(hash), PRIMARY KEY(entry,version,ordinal),
    FOREIGN KEY(entry,version) REFERENCES versions(entry,version) ON DELETE CASCADE);
  CREATE INDEX version_hash ON version_content(hash);
  CREATE TABLE hidden_legacy(url TEXT PRIMARY KEY);
  CREATE TABLE imports(id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)), state TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0,
    total INTEGER, message TEXT, updated INTEGER NOT NULL, created INTEGER NOT NULL);
  CREATE INDEX import_queue ON imports(state,created);
  CREATE TABLE ingestion(key TEXT PRIMARY KEY, version TEXT NOT NULL, imported INTEGER NOT NULL, id TEXT REFERENCES entries(id) ON DELETE SET NULL);
  CREATE TABLE vectors(model TEXT NOT NULL, hash TEXT NOT NULL, vector BLOB NOT NULL, weight REAL NOT NULL,
    PRIMARY KEY(model,hash)) WITHOUT ROWID;
  CREATE TABLE vector_buckets(model TEXT NOT NULL, band INTEGER NOT NULL, code INTEGER NOT NULL, hash TEXT NOT NULL,
    PRIMARY KEY(model,band,code,hash), FOREIGN KEY(model,hash) REFERENCES vectors(model,hash) ON DELETE CASCADE) WITHOUT ROWID;
  CREATE TABLE vector_refs(model TEXT NOT NULL, hash TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL,
    PRIMARY KEY(model,hash,key), FOREIGN KEY(model,hash) REFERENCES vectors(model,hash) ON DELETE CASCADE) WITHOUT ROWID;
  CREATE INDEX vector_ref_key ON vector_refs(key);
  CREATE TABLE checkpoints(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

const columns = `e.id,e.title,e.question,e.short_answer AS shortAnswer,e.category,e.subcategory,e.url,s.collection,
  s.license,e.content_hash AS hash,e.version,e.verified,e.expires,e.reliability,e.confidence,e.published,
  e.collected,e.language,e.keywords,e.related,e.retrievals,e.feedback,e.origin,e.fact_key AS factKey`;

function parseEntry(row: Record<string, unknown>) {
  return { ...row, keywords: JSON.parse(String(row.keywords)), related: JSON.parse(String(row.related)) } as CatalogEntry;
}

export function cleanText(input: string) {
  return input.normalize('NFKC').replace(/\r\n?/g, '\n').replace(/\0/g, '')
    .replace(/<\s*(script|style|iframe|object)\b[^>]*>[\s\S]*?<\s*\/\1\s*>/gi, '')
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/\n{3,}/g, '\n\n').trim();
}

export function sections(text: string) {
  const result: { heading: string; text: string }[] = [];
  let heading = 'Overview';
  let active = '';
  function flush() {
    if (active.trim()) result.push({ heading, text: active.trim() });
    active = '';
  }
  for (const part of cleanText(text).split(/\n\s*\n/)) {
    const header = part.match(/^#{1,6}\s+([^\n]+)/);
    if (header) {
      flush();
      heading = header[1].trim().slice(0, 180);
    }
    for (let offset = 0; offset < part.length; offset += 1450) {
      const chunk = part.slice(offset, offset + 1450);
      if (active.length && active.length + chunk.length > 1600) flush();
      active += (active ? '\n\n' : '') + chunk;
    }
  }
  flush();
  return result;
}

export function sourceOf(entry: CatalogEntry): SourceLink {
  return { title: entry.title, url: entry.url ?? '', collection: entry.collection, license: entry.license,
    collected: entry.collected, verified: entry.verified ?? undefined, published: entry.published ?? undefined };
}

function validUrl(value?: string) {
  if (!value) return null;
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('Use an HTTPS source address.');
  parsed.hash = '';
  return parsed.href;
}

export class Catalog {
  readonly path: string;
  readonly db: DatabaseSync;
  readonly documents = new ByteLRU<string>(8 * mib);

  constructor(directory: string) {
    this.path = join(directory, 'catalog.sqlite');
    this.db = writable(this.path);
    migrate(this.db, [migration,`CREATE TABLE duplicate_sources(
      url TEXT PRIMARY KEY, entry TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      collection TEXT NOT NULL, license TEXT NOT NULL, collected INTEGER NOT NULL);
      CREATE INDEX duplicate_sources_entry ON duplicate_sources(entry);`]);
    const insert = this.db.prepare('INSERT OR IGNORE INTO categories VALUES(?)');
    transaction(this.db, () => { for (const category of categories) insert.run(category); });
  }

  revision() { return Number(this.db.prepare('SELECT version FROM revisions WHERE id=1').get()!.version); }

  advance() { this.db.exec('UPDATE revisions SET version=version+1 WHERE id=1'); }

  put(input: EntryInput, editId?: string) {
    const title = cleanText(input.title).slice(0, 240);
    const text = cleanText(input.text);
    if (!title || !text || Buffer.byteLength(text) > 4 * mib) throw new Error('Provide a title and up to 4 MiB of text.');
    const url = validUrl(input.url);
    const category = (input.category?.trim() || categoryFor(title, input.collection)).slice(0, 100);
    const collection = (input.collection || 'Local documents').slice(0, 150);
    const license = (input.license || (url ? 'Source terms apply' : 'Private local content')).slice(0, 150);
    const origin = input.origin ?? 'manual';
    const chunks = sections(text);
    const contentHash = sha(text);
    return transaction(this.db, () => {
      const prior = (editId ? this.db.prepare('SELECT id,version,url,content_hash FROM entries WHERE id=?').get(editId)
        : input.factKey ? this.db.prepare('SELECT id,version,url,content_hash FROM entries WHERE fact_key=?').get(input.factKey)
          : url ? this.db.prepare('SELECT id,version,url,content_hash FROM entries WHERE url=? AND fact_key IS NULL').get(url) : undefined);
      if (editId && !prior) throw new Error('Entry does not exist.');
      if (prior && origin==='dataset' && prior.content_hash===contentHash && input.expires) {
        this.db.prepare('UPDATE entries SET collected=?,expires=? WHERE id=?').run(Date.now(),input.expires,prior.id);
        this.advance();
        return {id:String(prior.id),duplicate:true};
      }
      if (!prior) {
        const duplicate = this.db.prepare('SELECT id FROM entries WHERE content_hash=? LIMIT 1').get(contentHash);
        if (duplicate) {
          if(url)this.db.prepare('INSERT OR IGNORE INTO duplicate_sources VALUES(?,?,?,?,?)')
            .run(url,duplicate.id,collection,license,Date.now());
          return { id: String(duplicate.id), duplicate: true };
        }
      }
      const id = prior ? String(prior.id) : randomUUID();
      const version = prior ? Number(prior.version) + 1 : 1;
      const now = Date.now();
      this.db.prepare('INSERT OR IGNORE INTO categories VALUES(?)').run(category);
      const host = url ? new URL(url).hostname : '';
      this.db.prepare('INSERT OR IGNORE INTO sources(collection,host,license) VALUES(?,?,?)').run(collection,host,license);
      const source = Number(this.db.prepare('SELECT id FROM sources WHERE collection=? AND host=? AND license=?')
        .get(collection,host,license)!.id);
      this.db.prepare(`INSERT INTO entries(id,title,title_key,question,short_answer,explanation,category,subcategory,
        keywords,related,source,url,published,collected,verified,expires,reliability,confidence,language,content_hash,version,origin,fact_key)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,title_key=excluded.title_key,question=excluded.question,
        short_answer=excluded.short_answer,explanation=excluded.explanation,category=excluded.category,
        subcategory=excluded.subcategory,keywords=excluded.keywords,related=excluded.related,source=excluded.source,
        url=excluded.url,published=excluded.published,collected=excluded.collected,verified=excluded.verified,
        expires=excluded.expires,reliability=excluded.reliability,confidence=excluded.confidence,language=excluded.language,
        content_hash=excluded.content_hash,version=excluded.version,origin=excluded.origin,fact_key=excluded.fact_key`)
        .run(id,title,normalize(title),input.question ?? null,input.shortAnswer ?? null,input.explanation ?? null,category,
          input.subcategory ?? null,JSON.stringify(input.keywords ?? []),JSON.stringify(input.related ?? []),source,url,
          input.published ?? null,now,input.verified ?? null,input.expires ?? null,input.reliability ?? (url ? 0.65 : 0.5),
          input.confidence ?? 0.7,input.language ?? 'en',contentHash,version,origin,input.factKey ?? null);
      this.db.prepare('DELETE FROM sections WHERE entry=?').run(id);
      this.db.prepare('DELETE FROM aliases WHERE entry=?').run(id);
      this.db.prepare('DELETE FROM vector_refs WHERE key LIKE ?').run(`m:${id}:%`);
      const aliases = new Set([title, ...(input.question ? [input.question] : []), ...(input.aliases ?? []).slice(0, 64)]);
      const alias = this.db.prepare('INSERT OR IGNORE INTO aliases(key,entry,phrase) VALUES(?,?,?)');
      for (const phrase of aliases) if (normalize(phrase)) alias.run(normalize(phrase),id,phrase.slice(0,350));
      const { text: _content, ...metadata } = input;
      this.db.prepare('INSERT INTO versions VALUES(?,?,?,?)').run(id,version,now,JSON.stringify(metadata));
      const existing = this.db.prepare('SELECT 1 FROM content WHERE hash=?');
      const insertContent = this.db.prepare("INSERT INTO content VALUES(?,'zstd',?,?)");
      const section = this.db.prepare('INSERT INTO sections(entry,ordinal,heading,hash) VALUES(?,?,?,?)');
      const index = this.db.prepare('INSERT INTO section_fts(rowid,title,body) VALUES(?,?,?)');
      const history = this.db.prepare('INSERT INTO version_content VALUES(?,?,?,?)');
      for (const [ordinal, chunk] of chunks.entries()) {
        const raw = Buffer.from(chunk.text);
        const hash = sha(raw);
        if (!existing.get(hash)) insertContent.run(hash,zstdCompressSync(raw),raw.length);
        const row = section.run(id,ordinal,chunk.heading,hash);
        index.run(row.lastInsertRowid,`${title} ${[...aliases].join(' ')} ${chunk.heading}`,chunk.text);
        history.run(id,version,ordinal,hash);
      }
      if (url && origin === 'manual') this.db.prepare('INSERT OR IGNORE INTO hidden_legacy VALUES(?)').run(url);
      this.advance();
      return { id, duplicate: false };
    });
  }

  exact(keys: string[], category?: string) {
    if (!keys.length) return [];
    return this.db.prepare(`SELECT DISTINCT ${columns} FROM aliases a JOIN entries e ON e.id=a.entry
      JOIN sources s ON s.id=e.source WHERE a.key IN (${keys.map(() => '?').join(',')})
      AND (? IS NULL OR e.category=?) AND (e.expires IS NULL OR e.expires>?)
      ORDER BY e.reliability DESC,e.collected DESC LIMIT 12`)
      .all(...keys,category ?? null,category ?? null,Date.now()).map(parseEntry);
  }

  fact(key: string) {
    const row = this.db.prepare(`SELECT ${columns} FROM entries e JOIN sources s ON s.id=e.source
      WHERE e.fact_key=? AND (e.expires IS NULL OR e.expires>?)`).get(key,Date.now());
    return row ? parseEntry(row) : undefined;
  }

  get(id: string) {
    const row = this.db.prepare(`SELECT ${columns} FROM entries e JOIN sources s ON s.id=e.source WHERE e.id=?`).get(id);
    return row ? parseEntry(row) : undefined;
  }

  detail(id: string) {
    const entry = this.get(id);
    if (!entry) return;
    const parts = this.db.prepare('SELECT hash FROM sections WHERE entry=? ORDER BY ordinal').all(id);
    const aliases = this.db.prepare('SELECT phrase FROM aliases WHERE entry=? ORDER BY phrase').all(id).map(row => String(row.phrase));
    const versions = this.db.prepare('SELECT version,created FROM versions WHERE entry=? ORDER BY version DESC LIMIT 100').all(id);
    const meta = this.db.prepare('SELECT explanation FROM entries WHERE id=?').get(id);
    const duplicates=this.db.prepare('SELECT url,collection,license,collected FROM duplicate_sources WHERE entry=? LIMIT 40').all(id);
    return { ...entry, text: parts.map(row => this.read(String(row.hash))).join('\n\n'), aliases, versions,
      explanation: meta?.explanation,duplicates };
  }

  previous(id:string,version:number) {
    const row=this.db.prepare('SELECT metadata,created FROM versions WHERE entry=? AND version=?').get(id,version);
    if(!row)return;
    const sections=this.db.prepare('SELECT hash FROM version_content WHERE entry=? AND version=? ORDER BY ordinal').all(id,version);
    return {created:Number(row.created),metadata:JSON.parse(String(row.metadata)),
      text:sections.map(section=>this.read(String(section.hash))).join('\n\n')};
  }

  read(hash: string) {
    const cached = this.documents.get(hash);
    if (cached !== undefined) return cached;
    const row = this.db.prepare('SELECT bytes,raw_bytes FROM content WHERE hash=?').get(hash);
    if (!row) return '';
    const decoded = zstdDecompressSync(row.bytes as Uint8Array, { maxOutputLength: Number(row.raw_bytes) });
    const text = decoded.toString('utf8');
    this.documents.set(hash, text);
    return text;
  }

  candidate(row: Record<string, unknown>): Candidate {
    const entry = parseEntry(row);
    return { key: `m:${entry.id}:${row.sectionId}`, id: entry.id,
      text: this.read(String(row.sectionHash)), source: sourceOf(entry), category: entry.category,
      reliability: entry.reliability, verified: entry.verified, expires: entry.expires,
      heading: String(row.heading), contentHash: String(row.sectionHash) };
  }

  search(match: string, category?: string, limit = 16) {
    if (!match) return [];
    return this.db.prepare(`SELECT ${columns},p.rid AS sectionId,p.hash AS sectionHash,p.heading
      FROM section_fts JOIN sections p ON p.rid=section_fts.rowid JOIN entries e ON e.id=p.entry
      JOIN sources s ON s.id=e.source WHERE section_fts MATCH ? AND rank MATCH 'bm25(8.0,1.0)'
      AND (? IS NULL OR e.category=?) AND (e.expires IS NULL OR e.expires>?)
      ORDER BY rank LIMIT ?`).all(match,category ?? null,category ?? null,Date.now(),limit).map(row => this.candidate(row));
  }

  section(id: number) {
    const row = this.db.prepare(`SELECT ${columns},p.rid AS sectionId,p.hash AS sectionHash,p.heading
      FROM sections p JOIN entries e ON e.id=p.entry JOIN sources s ON s.id=e.source WHERE p.rid=?
      AND (e.expires IS NULL OR e.expires>?)`).get(id,Date.now());
    return row ? this.candidate(row) : undefined;
  }

  browse(before = Number.MAX_SAFE_INTEGER, category?: string, limit = 30) {
    const rows = this.db.prepare(`SELECT e.rid AS cursor,${columns} FROM entries e JOIN sources s ON s.id=e.source
      WHERE e.rid<? AND (? IS NULL OR e.category=?) ORDER BY e.rid DESC LIMIT ?`)
      .all(before,category ?? null,category ?? null,limit);
    return rows.map(row => ({ ...parseEntry(row), cursor: Number(row.cursor) }));
  }

  isHidden(url: string) { return Boolean(this.db.prepare('SELECT 1 FROM hidden_legacy WHERE url=?').get(url)); }

  remove(id: string) {
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM vector_refs WHERE key LIKE ?').run(`m:${id}:%`);
      if (this.db.prepare('DELETE FROM entries WHERE id=?').run(id).changes) this.advance();
    });
  }

  hide(url: string) {
    if (!validUrl(url)) throw new Error('A source address is required.');
    transaction(this.db, () => {
      if (this.db.prepare('INSERT OR IGNORE INTO hidden_legacy VALUES(?)').run(url).changes) this.advance();
    });
  }

  mark(id: string, feedback?: number) {
    if (feedback !== undefined) this.db.prepare('UPDATE entries SET feedback=feedback+? WHERE id=?').run(feedback,id);
    else this.db.prepare('UPDATE entries SET retrievals=retrievals+1 WHERE id=?').run(id);
  }

  stats() {
    return this.db.prepare(`SELECT (SELECT count(*) FROM entries) AS entries,(SELECT count(*) FROM sections) AS passages,
      (SELECT count(*) FROM vectors) AS embeddings,(SELECT count(*) FROM sources WHERE id IN (SELECT source FROM entries)) AS sources,
      (SELECT count(DISTINCT category) FROM entries) AS categories,(SELECT count(*) FROM content) AS blobs,
      (SELECT coalesce(sum(raw_bytes),0) FROM content) AS rawBytes,
      (SELECT coalesce(sum(length(bytes)),0) FROM content) AS compressedBytes,
      (SELECT coalesce(sum(length(vector)),0) FROM vectors) AS vectorBytes`).get()!;
  }

  maintenance() {
    transaction(this.db, () => {
      this.db.exec(`DELETE FROM vectors WHERE NOT EXISTS(SELECT 1 FROM vector_refs r WHERE r.model=vectors.model AND r.hash=vectors.hash);
        DELETE FROM content WHERE NOT EXISTS(SELECT 1 FROM sections WHERE hash=content.hash)
        AND NOT EXISTS(SELECT 1 FROM version_content WHERE hash=content.hash);`);
    });
    this.db.exec("INSERT INTO section_fts(section_fts) VALUES('optimize'); PRAGMA optimize; PRAGMA wal_checkpoint(PASSIVE);");
    this.documents.trim();
    this.db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?)').run('maintenance',String(Date.now()));
  }
}

export function expiryFor(category: string, now = Date.now()) {
  if (/weather/i.test(category)) return now + 10 * 60_000;
  if (/news|price/i.test(category)) return now + 2 * 60 * 60_000;
  if (/medical|health|regulation/i.test(category)) return now + 7 * day;
  if (/software|programming|windows/i.test(category)) return now + 90 * day;
  if (/math|unit conversion/i.test(category)) return null;
  return now + 365 * day;
}
