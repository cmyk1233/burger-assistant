import { randomUUID } from 'node:crypto';
import { createReadStream,createWriteStream,existsSync } from 'node:fs';
import { mkdir,readFile,rename,rm,rmdir,writeFile } from 'node:fs/promises';
import { basename,dirname,isAbsolute,join,resolve } from 'node:path';
import { backup,DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import type { Candidate, Catalog } from './catalog.js';
import type { Job } from './contracts.js';
import { archivePath,capacity,checkCapacity,datasets,downloadArchive,foundationRecords,hashFile,processRun,readDocument,tarDocuments,websiteDocument } from './datasets.js';
import type { Library } from './library.js';
import type { Profile } from './profile.js';
import { containsSecret } from './profile.js';
import type { Nomic,VectorIndex } from './embedding.js';
import { day,fileBytes,mib,sha,transaction } from './infra.js';
import { installLibrary,partName,partSize,releaseManifest } from './library-pack.js';

type Payload = {source?:string;path?:string;size?:number;limit?:number;includeLegacy?:boolean;destination?:string;automatic?:boolean};
type Task = Job & {payload:string;created:number};

export class Jobs {
  #timer?: ReturnType<typeof setInterval>;
  #active?: {id:string;controller:AbortController};
  #closed=false;
  #lastMaintenance=0;
  #priority=0;
  #heartbeat=0;
  constructor(readonly directory:string,readonly home:string,readonly catalog:Catalog,readonly legacy:Library,
    readonly profile:Profile,readonly nomic:Nomic,readonly vectors:VectorIndex) {}

  start() {
    if(this.#timer) return;
    this.#timer=setInterval(()=>{void this.pump().catch(()=>{});},1800);
    this.#timer.unref();
  }
  close() {
    this.#closed=true;
    clearInterval(this.#timer);
    this.#active?.controller.abort();
  }
  foreground() { this.#priority=Date.now()+1800; }

  list():Job[] {
    return this.catalog.db.prepare(`SELECT id,kind,label,state,completed,total,message,updated FROM imports
      ORDER BY CASE state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,created DESC LIMIT 40`).all() as unknown as Job[];
  }
  enqueue(kind:string,label:string,payload:Payload={}) {
    const string=JSON.stringify(payload);
    const existing=this.catalog.db.prepare("SELECT id FROM imports WHERE kind=? AND payload=? AND state IN ('queued','running','paused') LIMIT 1").get(kind,string);
    if(existing) return String(existing.id);
    const id=randomUUID(), now=Date.now();
    this.catalog.db.prepare('INSERT INTO imports(id,kind,label,payload,state,updated,created) VALUES(?,?,?,?,?,?,?)')
      .run(id,kind,label.slice(0,180),string,'queued',now,now);
    return id;
  }
  control(id:string,command:string) {
    if(command==='pause') {
      this.catalog.db.prepare("UPDATE imports SET state='paused',updated=? WHERE id=? AND state IN ('running','queued')").run(Date.now(),id);
      if(this.#active?.id===id) this.#active.controller.abort();
    } else if(command==='resume') {
      this.catalog.db.prepare("UPDATE imports SET state='queued',message=NULL,updated=? WHERE id=? AND state IN ('paused','failed')").run(Date.now(),id);
    } else throw new Error('Unknown job action.');
  }
  #progress(id:string,completed:number,total:number|null,message:string) {
    this.catalog.db.prepare('UPDATE imports SET completed=?,total=?,message=?,updated=? WHERE id=?')
      .run(completed,total,message.slice(0,350),Date.now(),id);
  }

  async pump() {
    if(this.#closed) return;
    const settings=this.profile.settings();
    const db=this.catalog.db;
    const now=Date.now();
    if(now-this.#heartbeat>=6000) {
      const claimed=transaction(db,()=>{
        const previous=String(db.prepare('SELECT value FROM checkpoints WHERE key=?').get('job-owner')?.value??'0:0');
        const [owner,stamp=0]=previous.split(':').map(Number);
        if(owner && owner!==process.pid && now-stamp<45000) {
          try {process.kill(owner,0);return false;} catch {}
        }
        db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?)').run('job-owner',`${process.pid}:${now}`);
        db.prepare('INSERT OR IGNORE INTO checkpoints VALUES(?,?)').run('maintenance',String(now));
        if(owner!==process.pid)db.prepare("UPDATE imports SET state='queued' WHERE state='running'").run();
        return true;
      });
      if(!claimed)return;
      this.#heartbeat=now;
    }
    if(this.#active || now<this.#priority) return;
    if(Date.now()-this.#lastMaintenance>60_000) {
      this.#lastMaintenance=Date.now();
      this.profile.maintenance();
      const prior=Number(db.prepare('SELECT value FROM checkpoints WHERE key=?').get('scheduled-backup')?.value??0);
      if (settings.dailyBackup && Date.now()-prior>day) this.enqueue('backup','Scheduled catalog and profile backup',{automatic:true});
      const maintenance=Number(db.prepare('SELECT value FROM checkpoints WHERE key=?').get('maintenance')?.value??Date.now());
      if (settings.background && !settings.lowResource && Date.now()-maintenance>day) this.enqueue('optimize','Scheduled managed index maintenance',{automatic:true});
      const refresh=Number(db.prepare('SELECT value FROM checkpoints WHERE key=?').get('source-refresh')?.value??0);
      if(settings.background && settings.online && !settings.lowResource && !['offline','local-only'].includes(settings.mode)
        && Date.now()-refresh>day) {
        const stale=db.prepare(`SELECT url FROM entries WHERE origin='dataset' AND expires<? AND url IS NOT NULL
          ORDER BY expires LIMIT 3`).all(Date.now());
        for(const row of stale) this.enqueue('website','Refresh an expired source page',{path:String(row.url),automatic:true});
        db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?)').run('source-refresh',String(Date.now()));
      }
    }
    const job=db.prepare("SELECT * FROM imports WHERE state='queued' ORDER BY CASE WHEN kind='embed' THEN 1 ELSE 0 END,created LIMIT 1").get() as unknown as Task|undefined;
    if(!job) return;
    const jobPayload=JSON.parse(job.payload) as Payload;
    if((job.kind==='embed' || jobPayload.automatic && job.kind==='optimize') && (!settings.background || settings.lowResource)) return;
    const controller=new AbortController();
    this.#active={id:job.id,controller};
    db.prepare("UPDATE imports SET state='running',updated=? WHERE id=?").run(Date.now(),job.id);
    try {
      const message=await this.#execute(job,jobPayload,controller.signal);
      db.prepare("UPDATE imports SET state='done',message=?,updated=? WHERE id=? AND state='running'").run(message,Date.now(),job.id);
    } catch(error) {
      const message=error instanceof Error?error.message:'The background job failed.';
      db.prepare("UPDATE imports SET state=?,message=?,updated=? WHERE id=? AND state='running'")
        .run(controller.signal.aborted?'queued':'failed',message.slice(0,400),Date.now(),job.id);
    } finally {this.#active=undefined;}
  }

  async #execute(job:Task,payload:Payload,signal:AbortSignal) {
    switch(job.kind) {
      case 'library-pack': {
        const remote=payload.source==='release';
        const path=payload.path??'';
        if(!remote && (!isAbsolute(path) || !path.toLowerCase().endsWith('.zst')))
          throw new Error('Choose the knowledge.sqlite.zst file from the full download.');
        if(existsSync(join(this.directory,'knowledge.sqlite')))throw new Error('This data location already has a knowledge library.');
        const pack=await releaseManifest();
        await rm(join(this.directory,'knowledge.sqlite.release-part'),{force:true});
        this.#room(pack.bytes);
        const parts=remote?await this.#releaseParts(job,pack.compressedBytes??0,pack.bytes,signal):[];
        const compressed=parts.length?Readable.from((async function*(){for(const part of parts)yield* createReadStream(part);})()):path;
        this.#progress(job.id,0,pack.bytes,'Expanding the offline library');
        try {
          await installLibrary(compressed,this.directory,pack,signal,
            bytes=>this.#progress(job.id,bytes,pack.bytes,'Expanding and verifying the offline library'));
        } catch(error) {
          if(!signal.aborted && error instanceof Error && /verification failed|ZSTD/i.test(error.message))
            for(const part of parts)await rm(part,{force:true});
          throw error;
        }
        for(const part of parts)await rm(part,{force:true});
        return 'The offline knowledge library is ready.';
      }
      case 'dataset': return payload.source==='bulk' ? this.#bulk(job,payload,signal) : this.#dataset(job,payload,signal);
      case 'document': return this.#document(job,payload,signal);
      case 'website': {
        this.#online();this.#room(8*mib);
        const entry=await websiteDocument(payload.path??'',signal);
        signal.throwIfAborted();
        this.catalog.put(entry);
        this.#progress(job.id,1,1,'Indexed approved source page');
        this.enqueue('embed','Index managed passages',{source:'managed',limit:100000});
        return `Imported ${entry.title}.`;
      }
      case 'embed': return this.#embed(job,payload,signal);
      case 'backup': return this.#backup(job,payload,signal);
      case 'restore': return this.#restore(job,payload,signal);
      case 'verify': case 'verify-full': case 'rebuild': case 'optimize':
        return this.#maintenance(job.kind,signal);
      default: throw new Error('Unknown background job.');
    }
  }

  #online() {
    const settings=this.profile.settings();
    if(!settings.online || settings.mode==='offline' || settings.mode==='local-only') throw new Error('Enable online access in a connected mode to download approved sources.');
    return settings;
  }

  async #releaseParts(job:Task,total:number,expanded:number,signal:AbortSignal) {
    const settings=this.#online();
    if(!Number.isSafeInteger(total)||total<=0)throw new Error('This build has no release library download.');
    const root=join(this.directory,'release-download');
    await mkdir(root,{recursive:true});
    const parts=Array.from({length:Math.ceil(total/partSize)},(_,index)=>join(root,partName(index)));
    checkCapacity(this.directory,expanded+Math.max(0,total-parts.reduce((sum,part)=>sum+fileBytes(part),0)));
    for(const [index,part] of parts.entries()) {
      const expected=Math.min(partSize,total-index*partSize);
      if(fileBytes(part)===expected)continue;
      if(fileBytes(part)>expected)await rm(part,{force:true});
      const url='https://github.com/cmyk1233/burger-assistant/releases/download/library-2023.11/'+partName(index);
      const timer=setInterval(()=>this.#progress(job.id,index*partSize+fileBytes(part),total,'Downloading the offline library'),1500);
      try {
        const response=await processRun(process.platform==='win32'?'curl.exe':'curl',
          ['--fail','--silent','--show-error','--location','--proto','=https','--proto-redir','=https','--connect-timeout','20',
            '--speed-limit','1024','--speed-time','35','--limit-rate',`${settings.bandwidthKiB}k`,'--max-filesize',String(expected),
            '--continue-at','-','--output',part,url],{signal});
        if(response.code!==0 || fileBytes(part)!==expected)throw new Error('A library part is unavailable or the download was interrupted. Resume to continue.');
      } finally {clearInterval(timer);}
    }
    return parts;
  }

  #room(bytes:number) {
    const used=['knowledge.sqlite','catalog.sqlite','catalog.sqlite-wal','profile.sqlite']
      .reduce((sum,file)=>sum+fileBytes(join(this.directory,file)),0);
    if(used+bytes>this.profile.settings().storageGiB*1024**3) throw new Error('This job reached the configured storage limit.');
    checkCapacity(this.directory,bytes);
  }

  async #dataset(job:Task,payload:Payload,signal:AbortSignal) {
    const dataset=datasets.find(value=>value.id===payload.source);
    if(!dataset) throw new Error('Select a dataset from the approved source list.');
    const settings=existsSync(archivePath(dataset,this.directory))?this.profile.settings():this.#online();
    this.#room(dataset.archiveLimit*2);
    const file=await downloadArchive(dataset,this.directory,settings.bandwidthKiB,signal,
      bytes=>this.#progress(job.id,bytes,null,`Downloaded ${Math.round(bytes/mib)} MiB`));
    const digest=await hashFile(file);
    if(dataset.format==='usda-zip') {
      const records=await foundationRecords(file,dataset,signal);
      let changes=0;
      for(const [index,{key,entry}] of records.entries()) {
        signal.throwIfAborted();
        const stamp=`usda:${key}`;
        const version=sha(entry.text);
        const previous=this.catalog.db.prepare('SELECT version,id FROM ingestion WHERE key=?').get(stamp);
        if(previous?.version!==version) {
          const item=this.catalog.put(entry,previous?.id?String(previous.id):undefined);
          this.catalog.db.prepare('INSERT OR REPLACE INTO ingestion VALUES(?,?,?,?)').run(stamp,version,Date.now(),item.id);
          if(!item.duplicate) changes++;
        }
        if(index%15===0) {this.#progress(job.id,index+1,records.length,'Indexing USDA nutrient records');await delay(8,undefined,{signal});}
      }
      this.catalog.db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?)').run('dataset-digest:usda',digest);
      this.#progress(job.id,records.length,records.length,'USDA Foundation Foods indexed');
      this.enqueue('embed','Index managed passages',{source:'managed',limit:100000});
      return `Processed ${records.length} USDA food records. ${changes} were new or updated.`;
    }
    const stableOffset=Number(this.catalog.db.prepare('SELECT value FROM checkpoints WHERE key=?').get(`archive:${job.id}`)?.value??0);
    let seen=0,inserted=0;
    for await(const item of tarDocuments(file,dataset.path,signal)) {
      if(++seen<=stableOffset) continue;
      if(seen%20===0) this.#room(8*mib);
      const record=dataset.entry!(item.name,item.text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,''));
      const key=`${dataset.id}:${item.name.split('/').slice(1).join('/')}`;
      const before=this.catalog.db.prepare('SELECT version,id FROM ingestion WHERE key=?').get(key);
      const version=sha(item.text);
      if(record.text.trim() && version!==before?.version) {
        const result=this.catalog.put(record,before?.id ? String(before.id) : undefined);
        this.catalog.db.prepare('INSERT OR REPLACE INTO ingestion VALUES(?,?,?,?)').run(key,version,Date.now(),result.id);
        if(!result.duplicate) inserted++;
      }
      if(seen%12===0) {
        this.catalog.db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?)').run(`archive:${job.id}`,String(seen));
        this.#progress(job.id,seen,null,`Indexed ${seen} source documents`);
        await delay(12,undefined,{signal});
      }
    }
    if(!seen) throw new Error('The approved archive contained no matching documents.');
    this.catalog.db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?)').run(`dataset-digest:${dataset.id}`,digest);
    this.#progress(job.id,seen,seen,`Processed ${seen} source documents`);
    this.enqueue('embed','Index managed passages',{source:'managed',limit:100000});
    return `${seen} source files checked, ${inserted} new or revised in this run.`;
  }

  async #document(job:Task,payload:Payload,signal:AbortSignal) {
    const records=await readDocument(payload.path??'',this.profile.settings().folder);
    let saved=0;
    for(const [index,record] of records.entries()) {
      signal.throwIfAborted();
      if(index%18===0) {this.#room(4*mib);await delay(10,undefined,{signal});}
      if(!containsSecret(record.text) && !this.catalog.put(record).duplicate) saved++;
      this.#progress(job.id,index+1,records.length,`Imported ${saved} unique entries`);
    }
    this.enqueue('embed','Index managed passages',{source:'managed',limit:100000});
    return `Imported ${saved} unique entries.`;
  }

  async #bulk(job:Task,payload:Payload,signal:AbortSignal) {
    const settings=this.#online();
    const target=Math.max(25,Math.min(settings.storageGiB-1,payload.size??25));
    const needed=Math.max(0,target*1024**3-fileBytes(join(this.directory,'knowledge.sqlite')));
    checkCapacity(this.directory,needed+3*1024**3);
    const script=join(this.home,'..','backend','knowledge','import_library.py');
    const bundled=resolve(dirname(process.argv[1]),'../knowledge/import_library.py');
    const importer=existsSync(script)?script:bundled;
    if(!existsSync(importer)) throw new Error('The bulk installer files are missing from this Burger build.');
    const tools=join(this.home,'tools');
    const python=join(tools,'python');
    await mkdir(tools,{recursive:true});
    const env={...process.env,PYTHONPATH:python,Path:`${tools};${process.env.Path??''}`};
    if(!existsSync(join(python,'pyarrow'))) {
      const install=await processRun('py.exe',['-3.10','-m','pip','install','--disable-pip-version-check','--target',python,'pyarrow==23.0.1'],{env,signal});
      if(install.code!==0) throw new Error('The bulk importer needs Python 3.10 with PyArrow installed.');
    }
    if(!existsSync(join(tools,'7zr.exe'))) {
      const result=await processRun('curl.exe',['-fsS','--proto','=https','--max-time','60','-o',join(tools,'7zr.exe.part'),
        'https://www.7-zip.org/a/7zr.exe'],{signal});
      if(result.code!==0) throw new Error('Could not download the official 7-Zip reader.');
      await rename(join(tools,'7zr.exe.part'),join(tools,'7zr.exe'));
    }
    const pause=join(this.directory,`bulk-${job.id}.pause`);
    await rm(pause,{force:true});
    const stop=()=>{void writeFile(pause,'pause').catch(()=>{});};
    signal.addEventListener('abort',stop,{once:true});
    try {
      const result=await processRun('py.exe',['-3.10','-u',importer,'--directory',this.directory,'--target-gib',String(target),
        '--workers',settings.lowResource?'2':'3','--bandwidth-kib',String(settings.bandwidthKiB),'--pause-file',pause,
        ...(payload.automatic?['--all','--max-gib',String(settings.storageGiB-1)]:[])],{env,output:text=>{
        const line=text.trim().split('\n').at(-1)?.trim()||'Working';
        this.#progress(job.id,fileBytes(join(this.directory,'knowledge.sqlite')),Math.round(target*1024**3),line);
      }});
      signal.throwIfAborted();
      if(result.code!==0) throw new Error(result.stderr || 'Bulk import paused or could not reach the requested size.');
      return 'Bulk SQLite import finished. Completed input files and rows are checkpointed.';
    } finally {signal.removeEventListener('abort',stop);await rm(pause,{force:true});}
  }

  async #embed(job:Task,payload:Payload,signal:AbortSignal) {
    if(!this.nomic.installed) throw new Error('Install the local Nomic model to build a vector index.');
    const max=this.legacy.maximumId();
    const source=payload.source??'mixed';
    const cap=Math.min(100000,Math.max(1,payload.limit??1400));
    const unindexed=source==='managed' ? Number(this.catalog.db.prepare(`SELECT count(*) AS n FROM sections p
      WHERE NOT EXISTS(SELECT 1 FROM vector_refs v WHERE v.key='m:'||p.entry||':'||p.rid AND v.model=?)`).get(this.nomic.id)!.n) : cap;
    const desired=job.total??Math.min(cap,job.completed+unindexed);
    let done=job.completed,managedCursor=0;
    const prefix=`embedding:${job.id}`;
    managedCursor=Number(this.catalog.db.prepare('SELECT value FROM checkpoints WHERE key=?').get(prefix)?.value??0);
    while(done<desired) {
      signal.throwIfAborted();
      const settings=this.profile.settings();
      if(!settings.background || settings.lowResource) {
        this.catalog.db.prepare("UPDATE imports SET state='queued' WHERE id=?").run(job.id);
        return 'Indexing will continue when background resource settings permit it.';
      }
      if(Date.now()<this.#priority) {await delay(300,undefined,{signal});continue;}
      if(done%64===0) this.#room(2*mib);
      const batch:Candidate[]=[];
      let read=0;
      if(source==='managed'||source==='mixed') {
        const sections=this.catalog.db.prepare(`SELECT p.rid FROM sections p WHERE p.rid>?
          AND NOT EXISTS(SELECT 1 FROM vector_refs v WHERE v.key='m:'||p.entry||':'||p.rid AND v.model=?)
          ORDER BY p.rid LIMIT ?`).all(managedCursor,this.nomic.id,Math.min(desired-done,source==='mixed'?4:8));
        for(const row of sections) {
          managedCursor=Number(row.rid);
          const entry=this.catalog.section(managedCursor);
          if(entry) batch.push(entry);
          read++;
        }
      }
      if(source!=='managed'&&max>0) {
        const spread=Math.max(1,Math.floor(max/desired));
        const count=Math.min(desired-done,8-read);
        for(let i=0;i<count;i++) {
          const id=((done+i)*spread+97)%max+1;
          const item=this.legacy.candidate(id);
          if(item?.text && !this.catalog.isHidden(item.source.url)) batch.push(item);
        }
        read+=count;
      }
      if(!read) break;
      if(batch.length) await this.vectors.index(batch,this.nomic,signal);
      done+=read;
      this.catalog.db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?)').run(prefix,String(managedCursor));
      this.#progress(job.id,done,desired,`Processed ${done} passages with local embeddings`);
      await delay(25,undefined,{signal});
    }
    this.#progress(job.id,done,done,`Processed ${done} passages with local embeddings`);
    return `Processed ${done} passages with content-hash deduplication.`;
  }

  async #backup(job:Task,payload:Payload,signal:AbortSignal) {
    const destination=payload.destination?resolve(payload.destination):join(this.directory,'backups');
    if(payload.destination && !isAbsolute(payload.destination)) throw new Error('Use an absolute backup folder path.');
    await mkdir(destination,{recursive:true});
    const root=join(destination,`Burger-${new Date(job.created).toISOString().slice(0,10)}-${job.id.slice(0,8)}`);
    await mkdir(root,{recursive:true});
    const names=payload.includeLegacy?['catalog.sqlite','profile.sqlite','knowledge.sqlite']:['catalog.sqlite','profile.sqlite'];
    checkCapacity(destination,names.reduce((sum,name)=>sum+fileBytes(join(this.directory,name)),0));
    const files=[];
    for(const [index,name] of names.entries()) {
      signal.throwIfAborted();
      const original=join(this.directory,name);
      const temp=join(root,name+'.part');
      await rm(temp,{force:true});
      const db=new DatabaseSync(original,{readOnly:true,timeout:5000});
      this.#progress(job.id,index,names.length,`Backing up ${name}`);
      try {
        await backup(db,temp,{rate:name==='catalog.sqlite'?2048:256,progress:({totalPages,remainingPages})=>{
          signal.throwIfAborted();
          if(name!=='catalog.sqlite' && remainingPages%2048===0)
            this.#progress(job.id,totalPages-remainingPages,totalPages,`Backing up ${name}`);
        }});
      } finally {db.close();}
      const digest=await hashFile(temp);
      signal.throwIfAborted();
      await rename(temp,join(root,name));
      files.push({name,digest,bytes:fileBytes(join(root,name))});
    }
    await writeFile(join(root,'burger-backup.json'),JSON.stringify({format:1,created:Date.now(),files},null,2),'utf8');
    if(payload.automatic) this.catalog.db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?)').run('scheduled-backup',String(Date.now()));
    return `Verified backup written to ${root}`;
  }

  async #restore(job:Task,payload:Payload,signal:AbortSignal) {
    if(!payload.path||!payload.destination||!isAbsolute(payload.path)||!isAbsolute(payload.destination))
      throw new Error('Select absolute paths for the backup and its new destination.');
    const root=resolve(payload.destination);
    await mkdir(root,{recursive:true});
    const {readdir,realpath}=await import('node:fs/promises');
    const stageName=`.burger-restore-${job.id}`;
    if((await readdir(root)).some(name=>name!==stageName)) throw new Error('Restore to an empty folder to keep the existing library safe.');
    const staging=join(root,stageName);
    await mkdir(staging,{recursive:true});
    if(await realpath(staging)!==join(await realpath(root),stageName)) throw new Error('The restore staging folder is unsafe.');
    const manifest=JSON.parse(await readFile(join(payload.path,'burger-backup.json'),'utf8')) as {format:number;files:{name:string;digest:string;bytes:number}[]};
    const allowed=new Set(['catalog.sqlite','profile.sqlite','knowledge.sqlite']);
    if(manifest.format!==1||!Array.isArray(manifest.files)||!manifest.files.length||manifest.files.length>3
      ||manifest.files.some(file=>!allowed.has(file.name)||!Number.isSafeInteger(file.bytes)||file.bytes<0||!/^[a-f0-9]{64}$/.test(file.digest))
      ||new Set(manifest.files.map(file=>file.name)).size!==manifest.files.length) throw new Error('Invalid Burger backup manifest.');
    checkCapacity(root,manifest.files.reduce((sum,file)=>sum+Math.max(0,file.bytes-fileBytes(join(staging,file.name))),0));
    const sourceRoot=await realpath(payload.path);
    for(const [i,file] of manifest.files.entries()) {
      signal.throwIfAborted();
      const input=join(sourceRoot,file.name);
      if(await realpath(input)!==input) throw new Error('Backup file redirects outside its expected location.');
      if(fileBytes(input)!==file.bytes || await hashFile(input)!==file.digest) throw new Error(`Backup integrity failed for ${file.name}.`);
      const target=join(staging,file.name);
      if(existsSync(target) && await realpath(target)!==target) throw new Error('The restore staging file is unsafe.');
      let offset=fileBytes(target);
      if(offset>file.bytes || offset===file.bytes && await hashFile(target)!==file.digest) {
        await rm(target,{force:true});offset=0;
      }
      if(offset<file.bytes) await pipeline(createReadStream(input,{start:offset}),createWriteStream(target,{flags:offset?'a':'wx'}),{signal});
      if(await hashFile(target)!==file.digest) {await rm(target,{force:true});throw new Error('The restored copy failed its checksum.');}
      this.#progress(job.id,i+1,manifest.files.length,`Verified ${file.name}`);
    }
    signal.throwIfAborted();
    for(const file of manifest.files) await rename(join(staging,file.name),join(root,file.name));
    await rmdir(staging);
    return `Restored to ${root}. Select that folder as the data location to use it.`;
  }

  #maintenance(action:string,signal:AbortSignal) {
    return new Promise<string>((resolve,reject)=>{
      const worker=new Worker(new URL('./maintenance-worker.js',import.meta.url),{workerData:{directory:this.directory,action}});
      let message='';
      const cancel=()=>{void worker.terminate();};
      signal.addEventListener('abort',cancel,{once:true});
      worker.on('message',(value:string)=>{message=value;});
      worker.once('error',reject);
      worker.once('exit',code=>{
        signal.removeEventListener('abort',cancel);
        if(signal.aborted) reject(signal.reason);
        else if(code) reject(new Error('The maintenance task failed.'));
        else resolve(message || 'Maintenance completed.');
      });
    });
  }

  disk() {return capacity(this.directory);}
}
