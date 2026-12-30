import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { ByteLRU, day, migrate, mib, normalize, sha, transaction, writable } from './infra.js';
import type { Answer, MemoryRecord, Settings } from './contracts.js';

export const defaults: Settings = {
  mode: 'balanced', online: true, ollama: false, model: '', context: 4096, cacheMiB: 16,
  storageGiB: 100, bandwidthKiB: 5000, background: true, lowResource: false, private: false,
  folder: '', dailyBackup: false, maxLocalTokens: 2400, saveHistory:false,
};
const kinds = new Set(['personal','preference','project','computer','automation','conversation','recent']);
export const containsSecret = (text: string) => /\b(?:password|passphrase|api[\s_-]*key|access[\s_-]*token|secret[\s_-]*key|credit[\s_-]*card|cvv|recovery[\s_-]*code)\s*(?::|=|\bis\b)|\b(?:AIza[\w-]{25,}|sk[-_][\w-]{16,}|gh[pousr]_[\w]{18,}|github_pat_[\w]{20,}|xox[baprs]-[\w-]{15,}|Bearer\s+[\w.=-]{18,})\b|\b(?:\d[ -]?){12,18}\d\b/i.test(text);

function dpapi(value: string, protect: boolean) {
  if (process.platform !== 'win32') throw new Error('Windows user encryption is required to save personal memory.');
  const program = [
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;",
    '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd());',
    `$result=[Security.Cryptography.ProtectedData]::${protect ? 'Protect' : 'Unprotect'}($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);`,
    '[Console]::Write([Convert]::ToBase64String($result));',
  ].join(' ');
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  return new Promise<string>((resolve,reject) => {
    const child = spawn(powershell,['-NoProfile','-NonInteractive','-Command',program],
      { windowsHide:true, stdio:['pipe','pipe','ignore'], signal:AbortSignal.timeout(10_000) });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stdin.on('error', reject);
    child.once('error',reject);
    child.once('close',code => code === 0 && output ? resolve(output) : reject(new Error('Windows user encryption is unavailable.')));
    child.stdin.end(value);
  });
}

const schema = `
  CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT NOT NULL);
  CREATE TABLE answers(cache_key TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('public','conversation')),
    scope TEXT NOT NULL, semantic TEXT, revision TEXT NOT NULL, payload BLOB NOT NULL,
    created INTEGER NOT NULL, expires INTEGER NOT NULL, accessed INTEGER NOT NULL, verified INTEGER NOT NULL,
    model TEXT, input_tokens INTEGER, output_tokens INTEGER, cost_micros INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX answer_expiry ON answers(expires);
  CREATE INDEX semantic_answers ON answers(scope,semantic,revision) WHERE verified=1;
  CREATE INDEX cache_access ON answers(accessed);
  CREATE TABLE search_cache(key TEXT PRIMARY KEY, revision TEXT NOT NULL, payload TEXT NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE memory(id TEXT PRIMARY KEY, kind TEXT NOT NULL, fingerprint TEXT NOT NULL,
    payload BLOB NOT NULL, updated INTEGER NOT NULL, review INTEGER NOT NULL CHECK(review IN (0,1)),
    UNIQUE(kind,fingerprint));
  CREATE INDEX memory_recent ON memory(updated DESC);
  CREATE TABLE usage(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, route TEXT NOT NULL,
    retrieval_ms REAL, generation_ms REAL, input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, cost_micros INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX usage_at ON usage(at);
`;

export class Profile {
  readonly path: string;
  readonly db;
  readonly ram = new ByteLRU<Answer>(defaults.cacheMiB * mib);
  #key?: Promise<Buffer>;
  #settings?: Settings;
  constructor(directory: string) {
    this.path = join(directory,'profile.sqlite');
    this.db = writable(this.path);
    migrate(this.db,[schema]);
  }

  settings() {
    if (!this.#settings) this.#settings = { ...defaults, ...JSON.parse(this.config('settings') ?? '{}') } as Settings;
    return this.#settings;
  }
  config(key: string) { return this.db.prepare('SELECT value FROM config WHERE key=?').get(key)?.value as string | undefined; }
  setConfig(key: string,value: string) { this.db.prepare('INSERT OR REPLACE INTO config VALUES(?,?)').run(key,value); }

  configure(value: Partial<Settings>) {
    const updated = { ...this.settings() };
    const modes = ['offline','local-only','economy','balanced','maximum'];
    if (value.mode && modes.includes(value.mode)) updated.mode = value.mode;
    for (const key of ['online','ollama','background','lowResource','private','dailyBackup','saveHistory'] as const)
      if (typeof value[key] === 'boolean') updated[key] = value[key];
    for (const [key,min,max] of [['cacheMiB',1,128],['context',2048,8192],['storageGiB',25,4096],
      ['bandwidthKiB',64,200000],['maxLocalTokens',256,8192]] as const)
      if (typeof value[key] === 'number' && Number.isFinite(value[key])) updated[key] = Math.max(min,Math.min(max,Math.trunc(value[key])));
    if (typeof value.model === 'string' && /^[a-zA-Z0-9_.:-]{0,100}$/.test(value.model)) updated.model = value.model;
    if (typeof value.folder === 'string') updated.folder = value.folder.slice(0,500);
    this.#settings = updated;
    this.ram.limit = updated.cacheMiB * mib;
    this.ram.trim();
    this.setConfig('settings',JSON.stringify(updated));
    return updated;
  }

  async #master() {
    if (!this.#key) this.#key = (async () => {
      if (process.platform!=='win32') {
        const file=join(dirname(this.path),'profile-key');
        await writeFile(file,randomBytes(32),{mode:0o600,flag:'wx'}).catch(error=>{
          if(error.code!=='EEXIST')throw error;
        });
        const stat=await lstat(file);
        if(!stat.isFile() || stat.uid!==process.getuid?.() || stat.size!==32 || stat.nlink!==1 || (stat.mode&0o077)!==0)
          throw new Error('The local profile key must be owned by this account and readable only by its owner.');
        return readFile(file);
      }
      const saved = this.config('protected-profile-key');
      if (saved) return Buffer.from(await dpapi(saved,false),'base64');
      const key = randomBytes(32);
      const wrapped = await dpapi(key.toString('base64'),true);
      this.db.prepare('INSERT OR IGNORE INTO config VALUES(?,?)').run('protected-profile-key',wrapped);
      const active = this.config('protected-profile-key')!;
      return active === wrapped ? key : Buffer.from(await dpapi(active,false),'base64');
    })().catch(error => { this.#key = undefined; throw error; });
    return this.#key;
  }

  async #seal(value: unknown, scope: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm',await this.#master(),iv);
    cipher.setAAD(Buffer.from(scope));
    const data = Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),data]);
  }

  async #open<T>(value: Uint8Array,scope: string): Promise<T> {
    const bytes = Buffer.from(value);
    const decipher = createDecipheriv('aes-256-gcm',await this.#master(),bytes.subarray(0,12));
    decipher.setAAD(Buffer.from(scope));
    decipher.setAuthTag(bytes.subarray(12,28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString());
  }

  async memoryPut(input: { id?: string; kind: string; title: string; text: string }, explicit = false) {
    const kind = input.kind;
    const title = input.title.trim().slice(0,200);
    const text = input.text.trim().slice(0,16000);
    if (this.settings().private && !explicit) throw new Error('Private mode is active. Use the Memory dashboard to save an explicit memory.');
    if (!kinds.has(kind) || !title || !text || containsSecret(`${title} ${text}`)) throw new Error('Use a supported memory type and leave credentials out.');
    const key = await this.#master();
    const fingerprint = sha(Buffer.concat([key,Buffer.from(`${kind}\0${normalize(title)}`)]));
    const prior = input.id ? this.db.prepare('SELECT * FROM memory WHERE id=?').get(input.id)
      : this.db.prepare('SELECT * FROM memory WHERE kind=? AND fingerprint=?').get(kind,fingerprint);
    if (input.id && !prior) throw new Error('Memory does not exist.');
    const id = String(prior?.id ?? randomUUID());
    const old = prior ? await this.#open<{text:string}>(prior.payload as Uint8Array,`memory:${id}`) : undefined;
    const review = !input.id && old !== undefined && normalize(old.text) !== normalize(text);
    const payload = await this.#seal({title,text},`memory:${id}`);
    this.db.prepare(`INSERT INTO memory VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      kind=excluded.kind,fingerprint=excluded.fingerprint,payload=excluded.payload,updated=excluded.updated,review=excluded.review`)
      .run(id,kind,fingerprint,payload,Date.now(),review ? 1 : 0);
    return { id, review };
  }

  async memories(limit = 100, before = Number.MAX_SAFE_INTEGER) {
    const rows = this.db.prepare('SELECT * FROM memory WHERE updated<? ORDER BY updated DESC LIMIT ?').all(before,limit);
    return Promise.all(rows.map(async row => {
      const { title,text } = await this.#open<{ title:string;text:string }>(row.payload as Uint8Array,`memory:${row.id}`);
      return { id:String(row.id),kind:String(row.kind),title,text,updated:Number(row.updated),
        review:Boolean(row.review) || ((row.kind === 'computer' || row.kind === 'recent') && Number(row.updated) < Date.now()-180*day) } satisfies MemoryRecord;
    }));
  }

  memoryDelete(id: string) {
    this.db.prepare('DELETE FROM memory WHERE id=?').run(id);
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  }

  async getAnswer(key: string, scope: string, revision: string, semantic?: string) {
    const now = Date.now();
    const ramKey = `${scope}:${revision}:${key}`;
    if (!semantic) {
      const hit = this.ram.get(ramKey);
      if (hit) return { answer:hit, layer:'ram' as const };
    }
    const row = semantic
      ? this.db.prepare('SELECT * FROM answers WHERE scope=? AND semantic=? AND revision=? AND expires>? AND verified=1 ORDER BY created DESC LIMIT 1')
        .get(scope,semantic,revision,now)
      : this.db.prepare('SELECT * FROM answers WHERE cache_key=? AND scope=? AND revision=? AND expires>?').get(key,scope,revision,now);
    if (!row) return;
    const result = row.kind === 'conversation'
      ? await this.#open<{answer:Answer}>(row.payload as Uint8Array,`answer:${row.cache_key}${scope}`)
      : JSON.parse(Buffer.from(row.payload as Uint8Array).toString()) as {answer:Answer};
    this.db.prepare('UPDATE answers SET accessed=? WHERE cache_key=?').run(now,row.cache_key);
    if (!semantic) this.ram.set(ramKey,result.answer,Number(row.expires));
    return { answer:result.answer,layer:semantic ? 'semantic' as const : 'disk' as const };
  }

  async saveAnswer(key: string, question: string, scope: string, revision: string, answer: Answer,
    context: string, expires: number, semantic?: string) {
    if (containsSecret(question) || containsSecret(answer.text) || containsSecret(context)) return;
    const generated = answer.origin === 'local-model';
    if (generated && this.settings().private) return;
    if (!generated && !answer.verified) return;
    const kind = generated ? 'conversation' : 'public';
    const payload = { question, normalized:normalize(question), context, answer };
    const bytes = generated ? await this.#seal(payload,`answer:${key}${scope}`) : Buffer.from(JSON.stringify(payload));
    const now = Date.now();
    this.db.prepare(`INSERT OR REPLACE INTO answers
      (cache_key,kind,scope,semantic,revision,payload,created,expires,accessed,verified,model,input_tokens,output_tokens)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(key,kind,scope,semantic ?? null,revision,bytes,now,expires,now,
        answer.verified ? 1 : 0,answer.model ?? null,answer.inputTokens ?? null,answer.outputTokens ?? null);
    this.ram.set(`${scope}:${revision}:${key}`,answer,expires);
  }

  getSearch<T>(key: string,revision: string) {
    const row = this.db.prepare('SELECT payload FROM search_cache WHERE key=? AND expires>? AND revision=?').get(key,Date.now(),revision);
    return row ? JSON.parse(String(row.payload)) as T : undefined;
  }

  storeSearch(key: string,revision: string,value: unknown) {
    this.db.prepare('INSERT OR REPLACE INTO search_cache VALUES(?,?,?,?)').run(key,revision,JSON.stringify(value),Date.now()+4*60_000);
  }

  clear(layer: string) {
    this.ram.clear();
    if (layer === 'answers') this.db.exec('DELETE FROM answers;');
    if (layer === 'search') this.db.exec('DELETE FROM search_cache;');
    if (layer === 'generated') this.db.exec("DELETE FROM answers WHERE kind='conversation';");
  }

  usage(route: string, retrieval?: number, generation?: number, answer?: Answer) {
    this.db.prepare('INSERT INTO usage(at,route,retrieval_ms,generation_ms,input_tokens,output_tokens) VALUES(?,?,?,?,?,?)')
      .run(Date.now(),route,retrieval ?? null,generation ?? null,answer?.inputTokens ?? 0,answer?.outputTokens ?? 0);
  }

  stats() {
    const usage = this.db.prepare(`SELECT count(*) AS requests,
      coalesce(sum(route IN ('ram','disk','semantic')),0) AS hits,
      coalesce(sum(route IN ('ram','disk','semantic','library','tool','desktop','local-model')),0) AS local,
      coalesce(sum(route IN ('ram','disk','semantic','library','tool','desktop')),0) AS reused,
      avg(retrieval_ms) AS retrievalMs,avg(generation_ms) AS generationMs,
      coalesce(sum(input_tokens+output_tokens),0) AS tokens,coalesce(sum(paid),0) AS paid,
      coalesce(sum(cost_micros),0) AS costMicros FROM (SELECT * FROM usage ORDER BY id DESC LIMIT 100000)`).get()!;
    return { ...usage, answers:Number(this.db.prepare('SELECT count(*) AS n FROM answers WHERE expires>?').get(Date.now())!.n),
      memories:Number(this.db.prepare('SELECT count(*) AS n FROM memory').get()!.n), ramBytes:this.ram.bytes };
  }

  maintenance() {
    transaction(this.db,() => {
      this.db.prepare('DELETE FROM answers WHERE expires<=?').run(Date.now());
      this.db.prepare('DELETE FROM search_cache WHERE expires<=?').run(Date.now());
      this.db.exec('DELETE FROM answers WHERE cache_key IN (SELECT cache_key FROM answers ORDER BY accessed DESC LIMIT -1 OFFSET 30000);');
      this.db.exec('DELETE FROM search_cache WHERE key IN (SELECT key FROM search_cache ORDER BY expires DESC LIMIT -1 OFFSET 3000);');
    });
    this.ram.trim();
  }
}
