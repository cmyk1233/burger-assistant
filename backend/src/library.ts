import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Answer, SourceLink, SystemSnapshot } from './contracts.js';
import { categoryFor } from './catalog.js';
import type { Candidate } from './catalog.js';

interface DocumentRow {
  id?: number;
  title: string;
  body: string;
  url: string;
  collection: string;
  kind: 'article' | 'qa';
  license: string;
  question_url: string | null;
}

export interface Passage {
  text: string;
  source: SourceLink;
}

const stopWords = new Set([
  'a', 'an', 'about', 'and', 'are', 'at', 'be', 'can', 'could', 'describe', 'did', 'do', 'does',
  'explain', 'for', 'from', 'how', 'i', 'in', 'is', 'it', 'me', 'of', 'on', 'or', 'please',
  'tell', 'that', 'the', 'to', 'was', 'were', 'what', 'when', 'which', 'who', 'why', 'with', 'you',
]);

export function questionKey(text: string) {
  return text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.?!]+$/, '');
}

function topicKey(key: string) {
  return key.replace(/^(?:(?:what|who) (?:is|was)|tell me about|give me an overview of|explain|define)\s+/u, '').trim();
}

function termsFor(text: string) {
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter((word) => !stopWords.has(word) && word.length < 45))].slice(0, 9);
}

function sourceLink(row: DocumentRow): SourceLink {
  return { title: row.title, url: row.url, collection: row.collection, license: row.license,
    ...(row.collection === 'English Wikipedia' ? { collected: Date.UTC(2023,10,1) } : {}),
    ...(row.question_url ? { questionUrl: row.question_url } : {}) };
}

function excerpt(text: string, limit: number) {
  const clean = text.trim().replace(/\n{3,}/g, '\n\n');
  if (clean.length <= limit) return clean;
  const sentence = clean.lastIndexOf('. ', limit);
  return sentence > limit * 0.65 ? clean.slice(0, sentence + 1) : `${clean.slice(0, limit).trimEnd()}…`;
}

function directAnswer(row: DocumentRow): Answer {
  const boundary = row.kind === 'qa' ? row.body.indexOf('\n\nAnswer:\n') : -1;
  const content = boundary >= 0 ? row.body.slice(boundary + '\n\nAnswer:\n'.length) : row.body;
  return { text: excerpt(content, row.kind === 'qa' ? 2300 : 1050), origin: 'library', sources: [sourceLink(row)] };
}

function cacheable(question: string) {
  return !/\b(?:today|tonight|tomorrow|yesterday|latest|current|currently|weather|right now|this (?:week|month|year))\b/iu.test(question);
}

export class Library {
  readonly #path: string;
  readonly #cache: DatabaseSync;
  #database?: DatabaseSync;

  constructor(directory: string) {
    this.#path = join(directory, 'knowledge.sqlite');
    this.#cache = new DatabaseSync(join(directory, 'answers.sqlite'), { timeout: 4000 });
    this.#cache.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS answers (
        question TEXT PRIMARY KEY,
        answer TEXT NOT NULL,
        expires INTEGER NOT NULL
      );
    `);
  }

  #reader() {
    if (!this.#database && existsSync(this.#path)) {
      const db = new DatabaseSync(this.#path, { readOnly: true, timeout: 3500 });
      const schema = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'documents_fts'").get();
      if (!schema) {
        db.close();
        return;
      }
      db.exec('PRAGMA query_only = ON; PRAGMA cache_size = -40000;');
      this.#database = db;
    }
    return this.#database;
  }

  saved(question: string): Answer | undefined {
    if (!cacheable(question)) return;
    const row = this.#cache.prepare('SELECT answer FROM answers WHERE question = ? AND expires > ?')
      .get(questionKey(question), Date.now()) as { answer: string } | undefined;
    if (!row) return;
    return JSON.parse(row.answer) as Answer;
  }

  save(question: string, answer: Answer) {
    if (!cacheable(question) || (answer.origin !== 'library' && answer.origin !== 'local-model')) return;
    const days = answer.origin === 'library' ? 90 : 7;
    this.#cache.prepare('INSERT OR REPLACE INTO answers(question, answer, expires) VALUES (?, ?, ?)')
      .run(questionKey(question), JSON.stringify(answer), Date.now() + days * 86_400_000);
  }

  direct(question: string): Answer | undefined {
    const db = this.#reader();
    if (!db) return;

    const key = questionKey(question);
    const topic = topicKey(key);
    const fields = 'd.title, d.body, d.url, d.collection, d.kind, d.license, d.question_url';
    const exact = db.prepare(`
      SELECT ${fields} FROM documents d
      WHERE d.title_key IN (?, ?, ?, ?) AND (d.kind = 'qa' OR length(d.body) >= 85)
      ORDER BY (d.title_key = ?) DESC, (d.kind = 'qa') DESC, d.id LIMIT 1
    `).get(key, `${key}?`, topic, topic.startsWith('the ') ? topic.slice(4) : topic, key) as unknown as DocumentRow | undefined;

    if (exact && !/\b(?:current|latest|today|now)\b/iu.test(key)) {
      return directAnswer(exact);
    }
  }

  lookup(question: string): { answer?: Answer; passages: Passage[] } {
    const db = this.#reader();
    if (!db) return { passages: [] };
    const answer = this.direct(question);
    if (answer) return { answer, passages: [] };
    const topic = topicKey(questionKey(question));
    const fields = 'd.title, d.body, d.url, d.collection, d.kind, d.license, d.question_url';
    const words = termsFor(topic);
    if (!words.length) return { passages: [] };
    const tokens = words.map((word) => `"${word}"`);
    const search = db.prepare(`
      SELECT d.title, d.url, d.collection, d.kind, d.license, d.question_url,
             snippet(documents_fts, 1, '', '', ' … ', 85) AS body
      FROM documents_fts JOIN documents d ON d.id = documents_fts.rowid
      WHERE documents_fts MATCH ? AND rank MATCH 'bm25(8.0, 1.0)'
      ORDER BY rank LIMIT 4
    `);
    const query = tokens.length === 1 ? `title:${tokens[0]}` : tokens.join(' AND ');
    let rows = search.all(query) as unknown as DocumentRow[];
    if (!rows.length && tokens.length > 3) {
      rows = search.all(`title:(${tokens.slice(0, 3).join(' OR ')}) AND ${tokens.slice(0, 3).join(' AND ')}`) as unknown as DocumentRow[];
    }
    return { passages: rows.map((row) => ({ text: excerpt(row.body, 1400), source: sourceLink(row) })) };
  }

  stats(): SystemSnapshot['library'] {
    const data = this.#reader()?.prepare(`
      SELECT coalesce(sum(CASE WHEN collection = 'English Wikipedia' THEN documents ELSE 0 END), 0) AS articles,
             coalesce(sum(CASE WHEN collection != 'English Wikipedia' THEN documents ELSE 0 END), 0) AS questions,
             count(DISTINCT CASE WHEN documents > 0 THEN collection END) AS collections FROM imports
    `).get() as Omit<SystemSnapshot['library'], 'bytes'> | undefined;
    const bytes = statSync(this.#path, { throwIfNoEntry: false })?.size ?? 0;
    return { bytes, articles: data?.articles ?? 0, questions: data?.questions ?? 0, collections: data?.collections ?? 0 };
  }

  revision() {
    const file=statSync(this.#path,{throwIfNoEntry:false});
    return `${file?.mtimeMs??0}:${this.#reader()?.prepare('PRAGMA data_version').get()?.data_version??0}`;
  }

  #candidate(row: DocumentRow): Candidate {
    return { key: `l:${row.id}`, text: excerpt(row.body, 1600), source: sourceLink(row),
      category: categoryFor(row.title,row.collection), reliability: row.kind === 'qa' ? 0.58 : 0.68,
      verified: null, expires: null };
  }

  ranked(match: string, limit = 20) {
    if (!match) return [];
    const rows = this.#reader()?.prepare(`SELECT d.id,d.title,d.url,d.collection,d.kind,d.license,d.question_url,
      snippet(documents_fts,1,'','',' … ',95) AS body FROM documents_fts JOIN documents d ON d.id=documents_fts.rowid
      WHERE documents_fts MATCH ? AND rank MATCH 'bm25(8.0,1.0)' ORDER BY rank LIMIT ?`)
      .all(match,limit) as unknown as DocumentRow[] | undefined;
    return rows?.map(row => this.#candidate(row)) ?? [];
  }

  fuzzy(title: string) {
    const db=this.#reader();
    const key=questionKey(title).replace(/[.!?]+$/,'');
    if(!db || key.length<4||key.length>105) return [];
    const alternatives=new Set<string>();
    for(let i=0;i<key.length-1 && alternatives.size<115;i++) {
      if(!/[a-z]/.test(key[i])) continue;
      alternatives.add(key.slice(0,i)+key.slice(i+1));
      if(/[a-z]/.test(key[i+1])) alternatives.add(key.slice(0,i)+key[i+1]+key[i]+key.slice(i+2));
    }
    if(!alternatives.size)return [];
    const values=[...alternatives];
    const rows=db.prepare(`SELECT id,title,url,collection,kind,license,question_url,substr(body,1,1800) AS body
      FROM documents WHERE title_key IN (${values.map(()=>'?').join(',')}) ORDER BY id LIMIT 8`)
      .all(...values) as unknown as DocumentRow[];
    return rows.map(row=>this.#candidate(row));
  }

  candidate(id: number) {
    const row = this.#reader()?.prepare('SELECT id,title,url,collection,kind,license,question_url,substr(body,1,2000) AS body FROM documents WHERE id=?')
      .get(id) as unknown as DocumentRow | undefined;
    return row ? this.#candidate(row) : undefined;
  }

  browse(after = 0, limit = 30) {
    const rows = this.#reader()?.prepare('SELECT id,title,url,collection,kind,license,question_url,substr(body,1,1600) AS body FROM documents WHERE id>? ORDER BY id LIMIT ?')
      .all(after,limit) as unknown as DocumentRow[] | undefined;
    return rows?.map(row => ({ ...this.#candidate(row), cursor: row.id! })) ?? [];
  }

  maximumId() { return Number(this.#reader()?.prepare('SELECT coalesce(max(id),0) AS value FROM documents').get()?.value ?? 0); }

  titleSamples(ids: number[]) {
    const statement = this.#reader()?.prepare('SELECT id,title,url FROM documents WHERE id=? AND kind=?');
    return ids.map(id => statement?.get(id,'article')).filter(Boolean) as { id: number; title: string; url: string }[];
  }

  close() { this.#database?.close(); this.#cache.close(); }
}
