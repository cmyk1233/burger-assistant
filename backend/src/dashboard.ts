import { existsSync } from 'node:fs';
import { mkdir,readdir,realpath,rename,writeFile } from 'node:fs/promises';
import { isAbsolute,join,resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Catalog,EntryInput } from './catalog.js';
import { categories } from './catalog.js';
import { approved } from './datasets.js';
import type { Jobs } from './jobs.js';
import type { Library } from './library.js';
import type { Profile } from './profile.js';
import { containsSecret } from './profile.js';
import type { Retrieval } from './retrieval.js';
import type { Nomic,VectorIndex } from './embedding.js';
import type { Settings,SystemSnapshot } from './contracts.js';
import type { Hardware,Ollama } from './ollama.js';
import { contextPlan } from './query.js';
import { fileBytes } from './infra.js';
import { commandRegistry } from './desktop.js';

type Params = Record<string,unknown>;
const licensedHosts=new Set(['en.wikipedia.org','www.wikidata.org','docs.python.org','developer.mozilla.org','github.com',
  'doc.rust-lang.org','www.fueleconomy.gov','www.auto-brochures.com','astronomy.stackexchange.com','superuser.com','askubuntu.com']);
const value=(params:Params,key:string,fallback='')=>typeof params[key]==='string'?params[key] as string:fallback;

export class Dashboard {
  #stats?:{until:number;values:Record<string,unknown>};
  #ollama?:{until:number;names:string[]|null};
  constructor(readonly home:string,readonly directory:string,readonly profile:Profile,readonly catalog:Catalog,
    readonly legacy:Library,readonly retrieval:Retrieval,readonly jobs:Jobs,readonly nomic:Nomic,readonly vectors:VectorIndex,
    readonly ollama:Ollama,readonly hardware:()=>Promise<Hardware>,readonly system:()=>SystemSnapshot,readonly reset:()=>void) {}

  async #status() {
    const settings=this.profile.settings();
    if(!this.#stats || this.#stats.until<Date.now()) {
      const library=this.legacy.stats();
      const catalog=this.catalog.stats();
      const primary=['knowledge.sqlite','catalog.sqlite','profile.sqlite','answers.sqlite'];
      const bytes=primary.reduce((sum,file)=>sum+fileBytes(join(this.directory,file))+fileBytes(join(this.directory,file+'-wal')),0);
      const modelBytes=['Qwen3-4B-Q4_K_M.gguf','nomic-embed-text-v1.5.Q4_K_M.gguf']
        .reduce((sum,file)=>sum+fileBytes(join(this.home,'model',file)),0);
      const managedIndexBytes=(()=>{try{return Number(this.catalog.db.prepare(`SELECT coalesce(sum(pgsize),0) AS bytes FROM dbstat
        WHERE name LIKE 'section_fts%' OR name LIKE 'sqlite_autoindex_vector%' OR name='vector_buckets'`).get()!.bytes);}
      catch{return null;}})();
      const records=library.articles+library.questions;
      this.#stats={until:Date.now()+6000,values:{...catalog,bytes,modelBytes,managedIndexBytes,
        legacyBytes:library.bytes,articles:library.articles,questions:library.questions,
        documents:records+Number(catalog.entries),indexed:records+Number(catalog.passages),
        archivedSources:library.collections,...this.jobs.disk()}};
    }
    if(settings.ollama && (!this.#ollama || this.#ollama.until<Date.now())) {
      const models=await this.ollama.models();
      this.#ollama={until:Date.now()+20_000,names:models?.map(model=>model.name)??null};
    }
    const health=JSON.parse(String(this.catalog.db.prepare('SELECT value FROM checkpoints WHERE key=?').get('health')?.value??'null'));
    return { storage:this.#stats.values,activity:this.profile.stats(),system:this.system(),hardware:await this.hardware(),
      jobs:this.jobs.list(),settings,health,directory:this.directory,model:{nomic:this.nomic.installed,
        ollama:settings.ollama?this.#ollama?.names??null:null},sources:approved,commands:commandRegistry };
  }

  async call(params:Params) {
    const action=value(params,'action');
    const id=value(params,'id').slice(0,200);
    switch(action) {
      case 'status': return this.#status();
      case 'browse': {
        const category=value(params,'category') || undefined;
        const query=value(params,'query').trim().slice(0,500);
        const cursor=typeof params.cursor==='number' && Number.isFinite(params.cursor)?Math.max(0,Math.trunc(params.cursor)):undefined;
        if(query) {
          const plan=contextPlan(query);
          const results=await this.retrieval.search(plan,{category,model:this.nomic.installed&&!this.profile.settings().lowResource?this.nomic:undefined,
            private:this.profile.settings().private});
          return {matches:results};
        }
        return {managed:this.catalog.browse(cursor,category),archive:category || params.partition==='managed' ? [] : this.legacy.browse(cursor??0)};
      }
      case 'categories': return this.catalog.db.prepare('SELECT name FROM categories ORDER BY name').all().map(row=>String(row.name));
      case 'detail': return id.startsWith('l:') ? this.legacy.candidate(Number(id.slice(2))) : this.catalog.detail(id);
      case 'version': return this.catalog.previous(id,Number(params.version));
      case 'put': {
        const input=params.entry as EntryInput | undefined;
        if(!input || typeof input.title!=='string'||typeof input.text!=='string' || containsSecret(JSON.stringify(input)))
          throw new Error('Provide knowledge text without credentials.');
        const source = value(params,'url') || input.url;
        return this.catalog.put({...input,url:source || undefined,origin:'manual',factKey:undefined,
          verified:undefined,confidence:0.65},id||undefined);
      }
      case 'delete':
        if(id.startsWith('l:')) {
          const entry=this.legacy.candidate(Number(id.slice(2)));
          if(entry) this.catalog.hide(entry.source.url);
        } else this.catalog.remove(id);
        return;
      case 'feedback': return this.catalog.mark(id,params.helpful===true?1:-1);
      case 'configure': {
        if(params.settings && typeof params.settings==='object') {
          const changes=params.settings as Partial<Settings>;
          if(changes.private!==undefined) this.reset();
          if(changes.folder) {
            if(!isAbsolute(changes.folder)) throw new Error('Use an absolute document folder path.');
            await readdir(changes.folder);
            changes.folder=await realpath(changes.folder);
          }
          return this.profile.configure(changes);
        }
        return this.profile.settings();
      }
      case 'clear':
        if(value(params,'layer')==='embedding-memory') this.vectors.clearMemory();
        if(value(params,'layer')==='documents') this.catalog.documents.clear();
        if(value(params,'layer')==='vectors') {
          if(this.jobs.list().some(job=>job.kind==='embed'&&job.state==='running')) throw new Error('Pause embedding before clearing the vector index.');
          this.catalog.db.exec('DELETE FROM vectors;');
          this.vectors.clearMemory();
        }
        this.profile.clear(value(params,'layer'));
        return;
      case 'memories': return this.profile.memories(150,typeof params.cursor==='number'?params.cursor:undefined);
      case 'memory-put': return this.profile.memoryPut({id:id||undefined,kind:value(params,'kind'),title:value(params,'title'),text:value(params,'text')},true);
      case 'memory-delete': return this.profile.memoryDelete(id);
      case 'memory-export': {
        const result=[];
        let before=Number.MAX_SAFE_INTEGER;
        while(true) {
          const page=await this.profile.memories(200,before);
          result.push(...page);
          if(page.length<200) break;
          before=page.at(-1)!.updated;
        }
        return result;
      }
      case 'job': {
        const kind=value(params,'kind');
        const path=value(params,'path');
        const destination=value(params,'destination');
        if(kind==='library-pack') return this.jobs.enqueue(kind,'Install the full offline library',{path,source:params.download===true?'release':undefined});
        if(kind==='dataset') {
          const source=approved.find(item=>item.id===id);
          if(!source) throw new Error('Unknown approved dataset.');
          return this.jobs.enqueue('dataset',source.label,{source:id,size:typeof params.size==='number'?params.size:undefined,automatic:params.retry===true});
        }
        if(kind==='document') {
          if(!isAbsolute(path)) throw new Error('Use an absolute path below the allowed documents folder.');
          return this.jobs.enqueue('document','Import local document',{path});
        }
        if(kind==='website') return this.jobs.enqueue(kind,'Import approved website',{path});
        if(kind==='embed') return this.jobs.enqueue(kind,params.managed?'Index managed passages':'Build local semantic index',
          {source:params.managed?'managed':'mixed',limit:params.managed?100000:typeof params.limit==='number'?params.limit:2500});
        if(kind==='backup') return this.jobs.enqueue(kind,'Create SQLite backup',{destination,includeLegacy:params.full===true});
        if(kind==='restore') return this.jobs.enqueue(kind,'Restore backup to a separate folder',{path,destination});
        if(['verify','verify-full','rebuild','optimize'].includes(kind)) return this.jobs.enqueue(kind,
          {verify:'Check managed database integrity','verify-full':'Check full database integrity',rebuild:'Rebuild managed search index',optimize:'Optimize and remove orphaned data'}[kind]!);
        throw new Error('Unknown background task.');
      }
      case 'job-control': return this.jobs.control(id,value(params,'command'));
      case 'location': {
        const path=value(params,'path');
        if(!isAbsolute(path)) throw new Error('Use an absolute database location.');
        const chosen=resolve(path);
        await mkdir(chosen,{recursive:true});
        for(const filename of ['knowledge.sqlite','catalog.sqlite','profile.sqlite']) {
          const file=join(chosen,filename);
          if(!existsSync(file)) continue;
          const db=new DatabaseSync(file,{readOnly:true,timeout:1500});
          try { db.prepare('SELECT count(*) FROM sqlite_master').get(); } finally {db.close();}
        }
        const temp=join(this.home,'location.json.part');
        await writeFile(temp,JSON.stringify({directory:chosen}),'utf8');
        await rename(temp,join(this.home,'location.json'));
        return 'Data location saved. Restart Burger to open it. Existing files remain in their current folder.';
      }
      case 'verify-source': {
        const settings=this.profile.settings();
        if(!settings.online||settings.mode==='offline'||settings.mode==='local-only') throw new Error('Enable online access in a connected mode to verify a source link.');
        const url=new URL(value(params,'url'));
        if(url.protocol!=='https:'||!licensedHosts.has(url.hostname)||url.username||url.password || url.port) throw new Error('This source is outside the approved source hosts.');
        const result=await fetch(url,{method:'HEAD',redirect:'manual',signal:AbortSignal.timeout(9000),
          headers:{'User-Agent':'BurgerLocalKnowledge/0.3 (individual desktop knowledge assistant)'}});
        if(result.status===405) throw new Error('This server does not support link verification.');
        const data={checked:Date.now(),http:result.status,available:result.ok};
        this.catalog.db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?)').run(`source-check:${url.href}`,JSON.stringify(data));
        return data;
      }
      default: throw new Error('Unknown Knowledge dashboard action.');
    }
  }
}
