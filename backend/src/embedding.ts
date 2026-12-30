import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Candidate, Catalog } from './catalog.js';
import type { Library } from './library.js';
import { ByteLRU, mib, sha, transaction } from './infra.js';
import { loopbackPort } from './model.js';

export interface EmbeddingModel {
  readonly id: string;
  embed(text: string[], query: boolean, signal?: AbortSignal): Promise<number[][]>;
}

export class Nomic implements EmbeddingModel {
  readonly id = 'nomic-v1.5-Q4_K_M-d4e38889-256-v1';
  readonly runner: string;
  readonly model: string;
  readonly token = randomBytes(24).toString('hex');
  #child?: ChildProcess;
  #endpoint?: Promise<string>;
  #queue: Promise<unknown> = Promise.resolve();
  #idle?: ReturnType<typeof setTimeout>;

  constructor(directory: string, runtimeDirectory = directory) {
    this.runner = join(runtimeDirectory,'model','runtime',process.platform==='win32'?'llama-server.exe':'llama-server');
    this.model = join(runtimeDirectory,'model','nomic-embed-text-v1.5.Q4_K_M.gguf');
  }
  get installed() { return existsSync(this.runner) && existsSync(this.model); }

  async #start(layers: string) {
    if (!this.installed) throw new Error('The local embedding model is unavailable.');
    const port = await loopbackPort();
    const url = `http://127.0.0.1:${port}`;
    const child = spawn(this.runner,['--model',this.model,'--host','127.0.0.1','--port',String(port),
      '--api-key',this.token,'--embedding','--pooling','mean','--ctx-size','4096','--batch-size','4096',
      '--ubatch-size','4096','--parallel','1','--threads','2','--n-gpu-layers',layers,'--no-webui'],
      {windowsHide:true,stdio:'ignore'});
    this.#child = child;
    let failed = false;
    child.once('error',() => { failed = true; });
    try {
      for (let i=0;i<100;i++) {
        if (failed || child.exitCode !== null || this.#child !== child) throw new Error('The embedding model exited.');
        const result = await fetch(`${url}/health`,{ signal:AbortSignal.timeout(500),redirect:'error' }).catch(() => undefined);
        if (result?.ok) return url;
        await delay(180);
      }
      throw new Error('The embedding model did not start.');
    } catch (error) {
      child.kill();
      if(this.#child===child)this.#child=undefined;
      throw error;
    }
  }

  embed(text: string[], query: boolean, signal?: AbortSignal) {
    if (!text.length || text.length>12) throw new Error('Embedding batches hold between 1 and 12 passages.');
    const operation = this.#queue.catch(() => undefined).then(async () => {
      signal?.throwIfAborted();
      clearTimeout(this.#idle);
      this.#endpoint ??= this.#start('99').catch(()=>this.#start('0'));
      try {
        const url = await this.#endpoint;
        const response = await fetch(`${url}/v1/embeddings`,{
          method:'POST',redirect:'error',headers:{'Content-Type':'application/json',Authorization:`Bearer ${this.token}`},
          signal:AbortSignal.any([AbortSignal.timeout(35_000),...(signal ? [signal] : [])]),
          body:JSON.stringify({input:text.map(value => `${query ? 'search_query' : 'search_document'}: ${value.slice(0,1000)}`)}),
        });
        if (!response.ok) throw new Error('The local embedding model did not return vectors.');
        const result = await response.json() as {data?: {embedding:number[];index:number}[] };
        if (result.data?.length !== text.length) throw new Error('The local embedding response was incomplete.');
        return result.data.sort((a,b) => a.index-b.index).map(row => row.embedding);
      } catch(error) {
        this.close();
        throw error;
      } finally {
        this.#idle = setTimeout(() => this.close(),120_000);
        this.#idle.unref();
      }
    });
    this.#queue = operation;
    return operation;
  }

  close() {
    clearTimeout(this.#idle);
    this.#child?.kill();
    this.#child = undefined;
    this.#endpoint = undefined;
  }
}

const dimensions = 256;
const bandCount = 8;
const bandWidth = 11;

function quantize(values: number[]) {
  const reduced = values.slice(0,dimensions);
  if (reduced.length !== dimensions || reduced.some(value => !Number.isFinite(value))) throw new Error('Invalid local embedding.');
  const mean = reduced.reduce((sum,v) => sum+v,0)/dimensions;
  const centered = reduced.map(value => value-mean);
  const scale = Math.max(...centered.map(Math.abs));
  if (!scale) throw new Error('Empty local embedding.');
  const data = Int8Array.from(centered.map(value => Math.round(value*127/scale)));
  return {data, weight:Math.sqrt(data.reduce((sum,value) => sum+value*value,0))};
}

const planes = (() => {
  let seed = 0x92ae3b51;
  function sample() {
    seed ^= seed<<13; seed ^= seed>>>17; seed ^= seed<<5;
    return (seed>>>0)/2**32;
  }
  return Array.from({length:bandCount*bandWidth},() => Array.from({length:dimensions},() => sample()>0.5 ? 1 : -1));
})();

function bucket(vector: Int8Array, band: number) {
  let code = 0;
  for (let i=0;i<bandWidth;i++) {
    const plane = planes[band*bandWidth+i];
    let dot = 0;
    for (let j=0;j<dimensions;j++) dot += vector[j]*plane[j];
    if (dot>=0) code |= 1<<i;
  }
  return code;
}

export class VectorIndex {
  #queries = new ByteLRU<number[]>(2*mib);
  constructor(readonly catalog: Catalog, readonly legacy: Library) {}

  async index(candidates: Candidate[],model: EmbeddingModel,signal?: AbortSignal) {
    const db = this.catalog.db;
    const payload = new Map<string,{text:string;refs:Candidate[]}>();
    for (const candidate of candidates) {
      const text = `${candidate.source.title}\n${candidate.text}`.slice(0,1000);
      const hash = sha(text);
      const existing = payload.get(hash);
      if (existing) existing.refs.push(candidate);
      else payload.set(hash,{text,refs:[candidate]});
    }
    const cached = db.prepare('SELECT 1 FROM vectors WHERE model=? AND hash=?');
    const missing = [...payload].filter(([hash]) => !cached.get(model.id,hash));
    let added = 0;
    for (let offset=0;offset<missing.length;offset+=8) {
      signal?.throwIfAborted();
      const batch = missing.slice(offset,offset+8);
      const vectors = await model.embed(batch.map(([,row]) => row.text),false,signal);
      signal?.throwIfAborted();
      transaction(db,() => {
        const vector = db.prepare('INSERT OR IGNORE INTO vectors VALUES(?,?,?,?)');
        const entry = db.prepare('INSERT OR IGNORE INTO vector_buckets VALUES(?,?,?,?)');
        batch.forEach(([hash],i) => {
          const {data,weight} = quantize(vectors[i]);
          if (vector.run(model.id,hash,data,weight).changes) added++;
          for (let band=0;band<bandCount;band++) entry.run(model.id,band,bucket(data,band),hash);
        });
      });
    }
    transaction(db,() => {
      const link = db.prepare('INSERT OR IGNORE INTO vector_refs VALUES(?,?,?,?)');
      const valid = db.prepare('SELECT 1 FROM sections WHERE rid=?');
      for (const [hash,group] of payload) {
        for (const ref of group.refs) {
          if (ref.key.startsWith('m:') && !valid.get(Number(ref.key.split(':').at(-1)))) continue;
          link.run(model.id,hash,ref.key,ref.key.startsWith('m:') ? 'managed' : 'legacy');
        }
      }
    });
    return added;
  }

  async search(text: string,model: EmbeddingModel,signal?: AbortSignal,cache = true) {
    if (!this.catalog.db.prepare('SELECT 1 FROM vectors WHERE model=? LIMIT 1').get(model.id)) return [];
    const key = `${model.id}:${sha(text)}`;
    let embedding = cache ? this.#queries.get(key) : undefined;
    if (!embedding) {
      [embedding] = await model.embed([text],true,signal);
      if (cache) this.#queries.set(key,embedding);
    }
    const query = quantize(embedding);
    const db = this.catalog.db;
    const larger=db.prepare('SELECT 1 FROM vectors WHERE model=? LIMIT 1 OFFSET 12000').get(model.id);
    let rows;
    if (!larger) rows=db.prepare('SELECT hash,vector,weight FROM vectors WHERE model=? LIMIT 12000').all(model.id);
    else {
      const probe = db.prepare('SELECT hash FROM vector_buckets WHERE model=? AND band=? AND code=? LIMIT ?');
      const counts = new Map<string,number>();
      for (let band=0;band<bandCount;band++) {
        const main = bucket(query.data,band);
        const codes = [main,...Array.from({length:bandWidth},(_,bit) => main^(1<<bit))];
        for (const [index,code] of codes.entries()) {
          const hits = probe.all(model.id,band,code,index===0 ? 90 : 15);
          for (const row of hits) {
            const hash = String(row.hash);
            counts.set(hash,(counts.get(hash) ?? 0)+(index===0 ? 2 : 1));
          }
        }
      }
      const vector=db.prepare('SELECT hash,vector,weight FROM vectors WHERE model=? AND hash=?');
      rows=[...counts].sort((a,b)=>b[1]-a[1]).slice(0,700).map(([hash])=>vector.get(model.id,hash)).filter(row=>row!==undefined);
    }
    const scores: {hash:string;score:number}[] = [];
    for (const row of rows) {
      const bytes = row.vector as Uint8Array;
      const data = new Int8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      let dot = 0;
      for (let i=0;i<dimensions;i++) dot += data[i]*query.data[i];
      const score = dot/(query.weight*Number(row.weight));
      if (score>=0.39) scores.push({hash:String(row.hash),score});
    }
    const ref = db.prepare('SELECT key,kind FROM vector_refs WHERE model=? AND hash=? LIMIT 3');
    const candidates: (Candidate & { similarity:number })[] = [];
    const seen = new Set<string>();
    for (const score of scores.sort((a,b) => b.score-a.score).slice(0,80)) {
      for (const row of ref.all(model.id,score.hash)) {
        const id = Number(String(row.key).split(':').at(-1));
        const candidate = row.kind==='managed' ? this.catalog.section(id) : this.legacy.candidate(id);
        if (candidate) {
          const key = candidate.source.url || candidate.id || candidate.key;
          if (seen.has(key)) continue;
          seen.add(key);
          candidates.push({...candidate,similarity:score.score});
          if(candidates.length>=25)return candidates;
        }
      }
    }
    return candidates;
  }

  clearMemory() { this.#queries.clear(); }
}
