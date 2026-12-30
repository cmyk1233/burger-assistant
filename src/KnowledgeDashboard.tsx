import { useEffect,useRef,useState } from 'react';
import type { FormEvent,ReactNode } from 'react';
import { Activity,ArrowDownToLine,BookOpen,Brain,Database,FolderInput,HardDrive,Pause,Play,Search,Settings2,ShieldCheck,X } from 'lucide-react';
import { assistant,formatLibrarySize,recordCount } from './local';
import type { Job,MemoryRecord,Settings,SystemSnapshot } from '../backend/src/contracts';
import type { Candidate,CatalogEntry,EntryInput } from '../backend/src/catalog';
import type { Hardware } from '../backend/src/ollama';

type Tab='overview'|'library'|'imports'|'memory'|'settings';
type Metrics={storage:Record<string,number|null>;activity:Record<string,number|null>;system:SystemSnapshot;hardware:Hardware;
  jobs:Job[];settings:Settings;health:{status:string;at:number;full:boolean}|null;directory:string;
  model:{nomic:boolean;ollama:string[]|null};sources:{id:string;label:string;license:string;url:string}[];
  commands:{name:string;aliases:string[];parameters:string[];execution:string;permissions:string[];outcome:string;verification:string;recovery:string}[]};
type Detail=CatalogEntry & {text:string;aliases:string[];versions:{version:number;created:number}[];explanation?:string;
  duplicates:{url:string;collection:string;license:string}[]};
type Hit={id:string;title:string;category:string;description:string;url?:string;collection:string;license?:string;cursor?:number};
type Browse={managed?:(CatalogEntry & {cursor:number})[];archive?:(Candidate & {cursor:number})[];matches?:Candidate[]};
const tabs=[['overview','Overview',Activity],['library','Library',BookOpen],['imports','Imports',FolderInput],['memory','Memory',Brain],['settings','Settings',Settings2]] as const;
const num=(value:number|null|undefined)=>value==null?'—':recordCount.format(value);
const size=(value:number|null|undefined)=>value==null?'—':value<1024**3?`${(value/1024**2).toFixed(1)} MiB`:formatLibrarySize(value);
const time=(value:number|null|undefined)=>value==null?'—':`${value.toFixed(1)} ms`;
const ratio=(part:number|null|undefined,total:number|null|undefined)=>total?`${Math.round((part??0)*100/total)}%`:'—';

function toHit(row:Candidate & {cursor?:number}):Hit {
  return {id:row.id??row.key,title:row.source.title,category:row.category,description:row.text,
    url:row.source.url||undefined,collection:row.source.collection,license:row.source.license,cursor:row.cursor};
}

export function KnowledgeDashboard({onClose}:{onClose:()=>void}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const [tab,setTab]=useState<Tab>('overview');
  const [stats,setStats]=useState<Metrics>();
  const [status,setStatus]=useState('');
  const [busy,setBusy]=useState(false);
  const [pending,setPending]=useState(0);
  useEffect(()=>{dialog.current?.showModal();},[]);
  useEffect(()=>{
    let active=true, inFlight=false;
    async function refresh(){
      if(inFlight)return;
      inFlight=true;
      try{const result=await assistant.knowledge<Metrics>('status');if(active)setStats(result);}
      catch(error){if(active)setStatus(String(error));}
      finally{inFlight=false;}
    }
    void refresh();
    const handle=window.setInterval(refresh,4200);
    return()=>{active=false;window.clearInterval(handle);};
  },[pending]);

  async function act<T>(action:string,params:Record<string,unknown>={},message?:string):Promise<T|undefined>{
    if(busy)return;
    setBusy(true);setStatus('');
    try {
      const result=await assistant.knowledge<T>(action,params);
      if(message)setStatus(message);
      setPending(value=>value+1);
      return result;
    } catch(error) {setStatus(String(error));return;}
    finally {setBusy(false);}
  }

  const queue=(kind:string,values:Record<string,unknown>={})=>act('job',{kind,...values},'Background task queued.');
  return <dialog ref={dialog} className="knowledge" aria-labelledby="knowledge-title" onCancel={event=>{event.preventDefault();onClose();}}>
    <div className="knowledge-shell">
      <header className="knowledge-header">
        <span className="knowledge-emblem"><Database size={23}/></span>
        <div><h2 id="knowledge-title">Knowledge &amp; Memory</h2><p>{stats?`${num(stats.storage.documents)} local records`:'Loading the local library…'}</p></div>
        <button className="icon-button knowledge-close" aria-label="Close Knowledge & Memory" type="button" onClick={onClose}><X size={19}/></button>
      </header>
      <nav className="knowledge-tabs" aria-label="Knowledge sections">
        {tabs.map(([id,label,Icon])=><button key={id} type="button" aria-current={tab===id?'page':undefined} onClick={()=>{setTab(id);setStatus('');}}>
          <Icon size={17}/>{label}</button>)}
      </nav>
      {status&&<p className="knowledge-status" role="status">{status}</p>}
      <div className="knowledge-content">
        {!stats && !status && <p>Reading local databases…</p>}
        {tab==='overview'&&stats&&<Overview stats={stats} busy={busy} go={setTab} queue={queue}/>}
        {tab==='library'&&<LibraryView act={act} busy={busy}/>}
        {tab==='imports'&&stats&&<Imports stats={stats} act={act} queue={queue} busy={busy}/>}
        {tab==='memory'&&stats&&<MemoryView act={act} busy={busy} isPrivate={stats.settings.private}/>}
        {tab==='settings'&&stats&&<SettingsView key={stats.directory} stats={stats} act={act} busy={busy}/>}
      </div>
    </div>
  </dialog>;
}

type Action=<T=unknown>(action:string,params?:Record<string,unknown>,message?:string)=>Promise<T|undefined>;
type Queue=(kind:string,payload?:Record<string,unknown>)=>Promise<unknown>;

function Metric({label,children}:{label:string;children:ReactNode}) {
  return <div className="knowledge-metric"><span>{label}</span><strong>{children}</strong></div>;
}

function Overview({stats,queue,busy,go}:{stats:Metrics;queue:Queue;busy:boolean;go:(tab:Tab)=>void}) {
  const s=stats.storage,a=stats.activity;
  return <>
    <div className="knowledge-hero">
      <div><p>Local knowledge</p><h3>{size(s.bytes)}</h3><span>{num(s.documents)} records · {num(s.indexed)} indexed passages</span></div>
      <button type="button" onClick={()=>go('library')} className="knowledge-primary"><Search size={17}/> Browse library</button>
    </div>
    <section className="knowledge-block" aria-label="Library metrics">
      <h3>Storage and coverage</h3>
      <div className="knowledge-grid">
        <Metric label="Archive articles">{num(s.articles)}</Metric><Metric label="Accepted Q&A">{num(s.questions)}</Metric>
        <Metric label="Managed entries">{num(s.entries)}</Metric><Metric label="Local embeddings">{num(s.embeddings)}</Metric>
        <Metric label="Archive collections">{num(s.archivedSources)}</Metric><Metric label="Managed sources">{num(s.sources)}</Metric>
        <Metric label="Active managed categories">{num(s.categories)}</Metric><Metric label="Free disk space">{size(s.free)}</Metric>
        <Metric label="Archive and its index">{size(s.legacyBytes)}</Metric><Metric label="Unique managed content">{size(s.rawBytes)}</Metric>
        <Metric label="Compressed managed content">{size(s.compressedBytes)}</Metric>
        <Metric label="Managed indexes measured">{size(s.managedIndexBytes)}</Metric>
        <Metric label="Stored vectors">{size(s.vectorBytes)}</Metric><Metric label="Model files">{size(s.modelBytes)}</Metric>
        <Metric label="Integrity">
          {stats.health?`${stats.health.status} · ${stats.health.full?'full':'managed'}`:'Run a check'}
        </Metric>
      </div>
    </section>
    <section className="knowledge-block">
      <h3>Retrieval and usage</h3>
      <div className="knowledge-grid">
        <Metric label="Requests measured">{num(a.requests)}</Metric><Metric label="Cached answers">{num(a.answers)}</Metric>
        <Metric label="Cache hit rate">{ratio(a.hits,a.requests)}</Metric><Metric label="Local answer rate">{ratio(a.local,a.requests)}</Metric>
        <Metric label="Answers before model inference">{num(a.reused)}</Metric><Metric label="Average retrieval">{time(a.retrievalMs)}</Metric>
        <Metric label="Average generation">{time(a.generationMs)}</Metric><Metric label="Local model tokens">{num(a.tokens)}</Metric>
        <Metric label="Paid requests">{num(a.paid)}</Metric><Metric label="Recorded API charges">{a.costMicros!=null?`$${(a.costMicros/1e6).toFixed(2)}`:'—'}</Metric>
        <Metric label="RAM cache">{size(a.ramBytes)}</Metric><Metric label="Active tasks">{stats.jobs.filter(task=>task.state==='running').length}</Metric>
      </div>
    </section>
    <section className="knowledge-block"><h3>Hardware and local models</h3>
      <div className="knowledge-grid">
        <Metric label="CPU">{stats.system.cpu}% · {stats.hardware.logical} threads</Metric>
        <Metric label="RAM">{stats.system.memory}% · {size(stats.hardware.ram)}</Metric>
        <Metric label="GPU">{stats.hardware.gpu??'Unavailable'}</Metric>
        <Metric label="GPU usage / VRAM">{stats.hardware.gpuUsage==null?'—':`${stats.hardware.gpuUsage}%`} · {size(stats.hardware.vram)}</Metric>
        <Metric label="Qwen3">{stats.system.modelInstalled?'Installed':'Unavailable'}</Metric>
        <Metric label="Local embeddings">{stats.model.nomic?'Nomic installed':'Unavailable'}</Metric>
        <Metric label="Ollama">{!stats.settings.ollama?'Disabled':stats.model.ollama?`${stats.model.ollama.length} local models`:'Unavailable'}</Metric>
      </div>
      <div className="knowledge-actions">
        <button className="knowledge-button" type="button" disabled={busy} onClick={()=>void queue('verify')}><ShieldCheck size={16}/> Check managed databases</button>
        <button className="knowledge-button" type="button" disabled={busy} onClick={()=>void queue('verify-full')}>Check full SQLite archive</button>
      </div>
    </section>
  </>;
}

function LibraryView({act,busy}:{act:Action;busy:boolean}) {
  const [query,setQuery]=useState('');
  const [category,setCategory]=useState('');
  const [choices,setChoices]=useState<string[]>([]);
  const [partition,setPartition]=useState<'archive'|'managed'>('managed');
  const [cursor,setCursor]=useState<number>();
  const [results,setResults]=useState<Hit[]>([]);
  const [detail,setDetail]=useState<Detail|Candidate>();
  const [selected,setSelected]=useState<Hit>();
  const [draft,setDraft]=useState<EntryInput>();
  const [older,setOlder]=useState<{created:number;text:string}>();
  const [editing,setEditing]=useState<string>();
  const [notice,setNotice]=useState('');
  const [loading,setLoading]=useState(false);
  const ticket=useRef(0);

  useEffect(()=>{void assistant.knowledge<string[]>('categories').then(setChoices).catch(error=>setNotice(String(error)));},[]);
  async function find(after?:number,append=false) {
    const current=++ticket.current;
    setLoading(true);setNotice('');
    try{
      const result=await assistant.knowledge<Browse>('browse',{query,category,partition,cursor:after});
      if(current!==ticket.current)return;
      const rows=result.matches?result.matches.map(toHit):partition==='archive'
        ? (result.archive??[]).map(toHit)
        : (result.managed??[]).map(row=>({id:row.id,title:row.title,category:row.category,
          description:row.shortAnswer??'',url:row.url??undefined,collection:row.collection,license:row.license,cursor:row.cursor}));
      setResults(previous=>append?[...previous,...rows]:rows);
      setCursor(query.trim()?undefined:rows.at(-1)?.cursor);
    }catch(error){setNotice(String(error));}finally{if(current===ticket.current)setLoading(false);}
  }
  useEffect(()=>{void find(); /* Search remains an explicit form action. */},[partition,category]);
  async function open(hit:Hit) {
    setSelected(hit);setDraft(undefined);setDetail(undefined);setOlder(undefined);
    const result=await act<Detail|Candidate>('detail',{id:hit.id});
    if(result)setDetail(result);
  }
  function edit(hit?:Hit) {
    setEditing(hit&&!hit.id.startsWith('l:')?hit.id:undefined);
    const existing=detail&&'version'in detail?detail:undefined;
    setDraft(hit?{title:hit.title,text:detail?.text??hit.description,url:hit.url,
      license:hit.license,category:hit.category,collection:hit.collection,aliases:existing?.aliases,
      question:existing?.question??undefined,shortAnswer:existing?.shortAnswer??undefined,
      explanation:existing?.explanation,keywords:existing?.keywords,related:existing?.related,language:existing?.language}
      : {title:'',text:'',category:category||'General knowledge'});
  }
  async function save(event:FormEvent) {
    event.preventDefault();
    if(!draft)return;
    const result=await act<{id:string;duplicate:boolean}>('put',{entry:draft,id:editing},'Knowledge entry saved.');
    if(result){setDraft(undefined);setSelected(undefined);setDetail(undefined);void find();}
  }
  const update=(key:keyof EntryInput,value:unknown)=>setDraft(previous=>previous?{...previous,[key]:value}:previous);
  return <>
    <form className="knowledge-search" onSubmit={event=>{event.preventDefault();void find();}}>
      <label className="knowledge-field"><span>Search local records</span><input value={query} onChange={event=>setQuery(event.target.value)} placeholder="Try solar eclipse shadow" maxLength={500}/></label>
      <label className="knowledge-field"><span>Category</span><select value={category} onChange={event=>setCategory(event.target.value)}>
        <option value="">All categories</option>{choices.map(name=><option key={name}>{name}</option>)}</select></label>
      <button type="submit" className="knowledge-primary" disabled={loading}><Search size={16}/> Search</button>
      <button type="button" className="knowledge-button" onClick={()=>edit()}>Add knowledge</button>
    </form>
    {notice&&<p role="status" className="knowledge-inline-note">{notice}</p>}
    <div className="knowledge-actions knowledge-library-switch">
      <button type="button" className="knowledge-button" aria-pressed={partition==='managed'} onClick={()=>{setQuery('');setPartition('managed');}}>Managed</button>
      <button type="button" className="knowledge-button" aria-pressed={partition==='archive'} onClick={()=>{setQuery('');setCategory('');setPartition('archive');}}>Archive</button>
    </div>
    <div className="knowledge-library">
      <div className="knowledge-results" aria-label="Knowledge results">
        {loading&&<p>Searching the local library…</p>}
        {!loading&&!results.length&&<p>No matching records.</p>}
        {results.map(hit=><button key={hit.id+hit.title} type="button" onClick={()=>void open(hit)} aria-pressed={selected?.id===hit.id}>
          <strong>{hit.title}</strong><span>{hit.category} · {hit.collection}</span>{hit.description&&<small>{hit.description.slice(0,112)}</small>}
        </button>)}
        {cursor!==undefined&&<button type="button" disabled={loading} onClick={()=>void find(cursor,true)}>Load more</button>}
      </div>
      <section className="knowledge-detail" aria-label="Knowledge entry">
        {draft?<form className="knowledge-form" onSubmit={save}>
          <h3>{editing?'Edit knowledge':'Add knowledge'}</h3>
          <Field label="Title" value={draft.title} set={value=>update('title',value)} required/>
          <Field label="Question" value={draft.question??''} set={value=>update('question',value)}/>
          <Field label="Alternate questions (comma separated)" value={(draft.aliases??[]).join(',')} set={value=>update('aliases',value.split(',').map(item=>item.trim()))}/>
          <Field label="Short answer" value={draft.shortAnswer??''} set={value=>update('shortAnswer',value)}/>
          <label className="knowledge-field"><span>Answer or source text</span><textarea value={draft.text} onChange={event=>update('text',event.target.value)} rows={7} required/></label>
          <Field label="Category" value={draft.category??''} set={value=>update('category',value)}/>
          <Field label="Subcategory" value={draft.subcategory??''} set={value=>update('subcategory',value)}/>
          <Field label="Keywords (comma separated)" value={(draft.keywords??[]).join(',')} set={value=>update('keywords',value.split(',').map(item=>item.trim()))}/>
          <Field label="Related topics (comma separated)" value={(draft.related??[]).join(',')} set={value=>update('related',value.split(',').map(item=>item.trim()))}/>
          <Field label="Source URL" value={draft.url??''} set={value=>update('url',value)}/>
          <Field label="License" value={draft.license??''} set={value=>update('license',value)}/>
          <Field label="Source publication date" value={draft.published??''} set={value=>update('published',value)}/>
          <label className="knowledge-field"><span>Detailed explanation</span><textarea value={draft.explanation??''}
            onChange={event=>update('explanation',event.target.value)} rows={3}/></label>
          <div className="knowledge-actions"><button className="knowledge-primary" disabled={busy}>Save entry</button>
            <button type="button" className="knowledge-button" onClick={()=>setDraft(undefined)}>Cancel</button></div>
        </form>:selected?<>
          <h3>{selected.title}</h3><p>{selected.category} · {selected.collection}</p>
          {selected.license&&<p>{selected.license}</p>}
          {selected.url&&<button className="knowledge-link" type="button" onClick={()=>void assistant.openLink(selected.url!).catch(error=>setNotice(String(error)))}>Open original source</button>}
          <div className="knowledge-entry-text">{older?.text??detail?.text??selected.description}</div>
          {detail&&'versions'in detail&&<>
            <p>Version {detail.version} · {detail.versions.length} revisions · {detail.retrievals} retrievals</p>
            {detail.published&&<p>Source published {detail.published}</p>}
            {detail.explanation&&<p>{detail.explanation}</p>}
            {detail.related.length>0&&<p>Related topics · {detail.related.join(', ')}</p>}
            {detail.versions.length>1&&<label className="knowledge-field"><span>Version history</span>
              <select defaultValue="" onChange={async event=>{
                const version=Number(event.target.value);
                if(!version)setOlder(undefined);
                else setOlder(await act<{created:number;text:string}>('version',{id:detail.id,version}));
              }}><option value="">Current</option>{detail.versions.filter(row=>row.version!==detail.version).map(row=>
                <option key={row.version} value={row.version}>Version {row.version} · {new Date(row.created).toLocaleDateString()}</option>)}</select></label>}
            {detail.duplicates?.map(source=><button type="button" key={source.url} className="knowledge-link"
              onClick={()=>void assistant.openLink(source.url).catch(error=>setNotice(String(error)))}>Also at {source.collection}</button>)}
          </>}
          <div className="knowledge-actions">
            <button className="knowledge-button" type="button" onClick={()=>edit(selected)} disabled={busy}>{selected.id.startsWith('l:')?'Add a correction':'Edit entry'}</button>
            <button className="knowledge-button" type="button" disabled={busy} onClick={async()=>{
              if(!window.confirm(selected.id.startsWith('l:')?'Hide this archived source in Burger?':'Permanently delete this entry and its version history?'))return;
              await act('delete',{id:selected.id},'Knowledge entry updated.');setSelected(undefined);setDetail(undefined);void find();
            }}>{selected.id.startsWith('l:')?'Hide archive entry':'Delete entry'}</button>
            {selected.url&&<button className="knowledge-button" type="button" disabled={busy} onClick={async()=>{
              const report=await act<{http:number;available:boolean}>('verify-source',{url:selected.url});
              if(report)setNotice(`Source link returned HTTP ${report.http}.`);
            }}>Verify source link</button>}
            {selected.url&&/^https:\/\/(?:en\.wikipedia\.org\/wiki\/|docs\.python\.org\/|doc\.rust-lang\.org\/|developer\.mozilla\.org\/)/.test(selected.url)&&
              <button className="knowledge-button" type="button" disabled={busy} onClick={()=>void act('job',{kind:'website',path:selected.url},'Source refresh queued.')}>Refresh source</button>}
            {!selected.id.startsWith('l:')&&<button className="knowledge-button" type="button"
              onClick={()=>void act('feedback',{id:selected.id,helpful:true},'Feedback saved.')}>Helpful</button>}
          </div>
        </>:<p>Select a record to inspect its sources and text.</p>}
      </section>
    </div>
  </>;
}

function Field({label,value,set,required=false}:{label:string;value:string;set:(value:string)=>void;required?:boolean}) {
  return <label className="knowledge-field"><span>{label}</span><input value={value} onChange={event=>set(event.target.value)} required={required}/></label>;
}

function Imports({stats,act,queue,busy}:{stats:Metrics;act:Action;queue:Queue;busy:boolean}) {
  const [path,setPath]=useState('');
  const [website,setWebsite]=useState('');
  const [pack,setPack]=useState('');
  const [target,setTarget]=useState('25');
  const [vectors,setVectors]=useState('2500');
  const [backupPath,setBackupPath]=useState('');
  const [restorePath,setRestorePath]=useState('');
  const [destination,setDestination]=useState('');
  const [full,setFull]=useState(false);
  return <>
    <section className="knowledge-block"><h3>Full offline library</h3>
      <p>Expand the release library into an empty data location. You can follow progress below.</p>
      <form className="knowledge-search" onSubmit={event=>{event.preventDefault();void queue('library-pack',{path:pack});}}>
        <Field label="Path to knowledge.sqlite.zst" value={pack} set={setPack} required/>
        <button className="knowledge-primary" disabled={busy||Boolean(stats.storage.legacyBytes)}><FolderInput size={16}/> Install library pack</button>
        <button type="button" className="knowledge-button" disabled={busy||Boolean(stats.storage.legacyBytes)}
          onClick={()=>void queue('library-pack',{download:true})}><ArrowDownToLine size={16}/> Download full library</button>
      </form>
    </section>
    <section className="knowledge-block"><h3>Approved datasets</h3>
      <div className="knowledge-source-list">
        {stats.sources.map(source=><div key={source.id}>
          <div><strong>{source.label}</strong><span>{source.license}</span></div>
          {source.id==='bulk'&&<Field label="Target GiB" value={target} set={setTarget}/>}
          <button type="button" className="knowledge-button" disabled={busy} onClick={()=>void queue('dataset',{id:source.id,size:Number(target)||25})}><ArrowDownToLine size={15}/> Import</button>
          {source.id==='bulk'&&<button type="button" className="knowledge-button" disabled={busy} onClick={()=>void queue('dataset',{id:source.id,retry:true})}>Resume archive sources</button>}
        </div>)}
      </div>
    </section>
    <section className="knowledge-block"><h3>Import local documents</h3>
      <form className="knowledge-search" onSubmit={event=>{event.preventDefault();void queue('document',{path});}}>
        <Field label="Document path within the allowed folder" value={path} set={setPath} required/>
        <button className="knowledge-primary" disabled={busy}><FolderInput size={16}/> Import document</button>
      </form>
      <form className="knowledge-search" onSubmit={event=>{event.preventDefault();void queue('website',{path:website});}}>
        <Field label="Approved documentation or Wikipedia URL" value={website} set={setWebsite} required/>
        <button className="knowledge-button" disabled={busy}>Add website</button>
      </form>
      <form className="knowledge-search" onSubmit={event=>{event.preventDefault();void queue('embed',{limit:Number(vectors)||2500});}}>
        <Field label="Passages to process" value={vectors} set={setVectors} required/>
        <button className="knowledge-button" disabled={busy}>Build semantic index</button>
        <button type="button" className="knowledge-button" disabled={busy} onClick={()=>void queue('embed',{managed:true})}>Index managed documents</button>
      </form>
    </section>
    <section className="knowledge-block"><h3>Background activity</h3>
      {!stats.jobs.length&&<p>No background tasks.</p>}
      <div className="knowledge-source-list">
        {stats.jobs.map(job=><div key={job.id}>
          <div><strong>{job.label} <small className="knowledge-state">{job.state}</small></strong>
            <span>{job.message??'Waiting for a worker'}</span>
            {job.total!=null&&job.total>0&&<progress max={job.total} value={Math.min(job.completed,job.total)} aria-label={`${job.label} progress`}/>}</div>
          {['running','queued'].includes(job.state)&&<button type="button" className="knowledge-button" aria-label={`Pause ${job.label}`} disabled={busy}
            onClick={()=>void act('job-control',{id:job.id,command:'pause'},'Task paused.')}><Pause size={15}/> Pause</button>}
          {['paused','failed'].includes(job.state)&&<button type="button" className="knowledge-button" aria-label={`Resume ${job.label}`} disabled={busy}
            onClick={()=>void act('job-control',{id:job.id,command:'resume'},'Task queued to resume.')}><Play size={15}/> Resume</button>}
        </div>)}
      </div>
    </section>
    <section className="knowledge-block"><h3>Backups and maintenance</h3>
      <div className="knowledge-form">
        <Field label="Backup destination (optional)" value={backupPath} set={setBackupPath}/>
        <label className="knowledge-toggle"><input type="checkbox" checked={full} onChange={event=>setFull(event.target.checked)}/> Include the full archive</label>
        <div className="knowledge-actions">
          <button className="knowledge-button" type="button" disabled={busy} onClick={()=>void queue('backup',{destination:backupPath,full})}>Create backup</button>
          <button className="knowledge-button" type="button" disabled={busy} onClick={()=>void queue('rebuild')}>Rebuild managed index</button>
          <button className="knowledge-button" type="button" disabled={busy} onClick={()=>void queue('optimize')}>Optimize and remove orphaned duplicates</button>
        </div>
        <Field label="Existing Burger backup folder" value={restorePath} set={setRestorePath}/>
        <Field label="Empty restore destination" value={destination} set={setDestination}/>
        <button className="knowledge-button" type="button" disabled={busy||!restorePath||!destination}
          onClick={()=>{if(window.confirm('Restore this backup to the new folder?'))void queue('restore',{path:restorePath,destination});}}>Restore backup</button>
      </div>
    </section>
  </>;
}

function MemoryView({act,busy,isPrivate}:{act:Action;busy:boolean;isPrivate:boolean}) {
  const [rows,setRows]=useState<MemoryRecord[]>([]);
  const [active,setActive]=useState<Partial<MemoryRecord>>({kind:'personal',title:'',text:''});
  const [error,setError]=useState('');
  async function refresh() {
    try{setRows(await assistant.knowledge<MemoryRecord[]>('memories'));}
    catch(error){setError(String(error));}
  }
  useEffect(()=>{void refresh();},[]);
  async function save(event:FormEvent) {
    event.preventDefault();
    const result=await act<{id:string}>('memory-put',active,'Memory saved.');
    if(result){setActive({kind:'personal',title:'',text:''});void refresh();}
  }
  async function exportMemory() {
    const result=await act<MemoryRecord[]>('memory-export');
    if(!result)return;
    const file=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}));
    const link=document.createElement('a');link.href=file;link.download='Burger-memories.json';link.click();
    window.setTimeout(()=>URL.revokeObjectURL(file),1000);
  }
  return <section className="knowledge-block"><h3>Personal memory</h3>
    <p>{isPrivate?'Private conversation mode is enabled. You can still explicitly create and manage entries here.':'Personal memories are encrypted for your Windows account. Use the form to choose what Burger remembers.'}</p>
    {error&&<p role="status">{error}</p>}
    <div className="knowledge-library">
      <div className="knowledge-results">
        {rows.map(row=><button type="button" key={row.id} onClick={()=>setActive(row)} aria-pressed={active.id===row.id}>
          <strong>{row.title}</strong><span>{row.kind}{row.review?' · Review suggested':''}</span>
        </button>)}
        {!rows.length&&<p>No saved memories.</p>}
      </div>
      <form className="knowledge-form knowledge-detail" onSubmit={save}>
        <h3>{active.id?'Edit memory':'Add a memory'}</h3>
        <label className="knowledge-field"><span>Memory type</span><select value={active.kind} onChange={event=>setActive({...active,kind:event.target.value})}>
          {['personal','preference','project','computer','automation','conversation','recent'].map(kind=><option key={kind}>{kind}</option>)}</select></label>
        <Field label="Title" value={active.title??''} set={title=>setActive({...active,title})} required/>
        <label className="knowledge-field"><span>Details</span><textarea rows={6} value={active.text} required onChange={event=>setActive({...active,text:event.target.value})}/></label>
        <div className="knowledge-actions">
          <button className="knowledge-primary" disabled={busy}>Save memory</button>
          <button type="button" className="knowledge-button" onClick={()=>setActive({kind:'personal',title:'',text:''})}>New memory</button>
          {active.id&&<button type="button" className="knowledge-button" disabled={busy} onClick={async()=>{
            if(!window.confirm('Permanently delete this memory from the active profile?'))return;
            await act('memory-delete',{id:active.id},'Memory deleted.');setActive({kind:'personal',title:'',text:''});void refresh();
          }}>Delete memory</button>}
          <button type="button" className="knowledge-button" disabled={busy||!rows.length} onClick={()=>{
            if(window.confirm('Export these memories as a readable JSON file?'))void exportMemory();
          }}>Export memories</button>
        </div>
      </form>
    </div>
  </section>;
}

function SettingsView({stats,act,busy}:{stats:Metrics;act:Action;busy:boolean}) {
  const [draft,setDraft]=useState(stats.settings);
  const [location,setLocation]=useState(stats.directory);
  const toggles: [keyof Settings,string][]=[
    ['online','Allow online research and approved downloads'],['ollama','Use locally installed Ollama models'],
    ['private','Private conversation mode'],['saveHistory','Save encrypted conversation history'],
    ['background','Background semantic indexing'],['lowResource','Low-resource mode'],['dailyBackup','Daily managed database backup'],
  ];
  return <>
    <section className="knowledge-block">
      <h3>Processing and privacy</h3>
      <form className="knowledge-form" onSubmit={event=>{event.preventDefault();void act<Settings>('configure',{settings:draft},'Settings saved.').then(result=>{if(result)setDraft(result);});}}>
        <label className="knowledge-field"><span>Routing mode</span><select value={draft.mode} onChange={event=>setDraft({...draft,mode:event.target.value as Settings['mode']})}>
          <option value="offline">Offline</option><option value="local-only">Local only</option><option value="economy">Economy · search and cache</option>
          <option value="balanced">Balanced</option><option value="maximum">Maximum local context</option>
        </select></label>
        <div className="knowledge-toggle-grid">{toggles.map(([key,label])=><label className="knowledge-toggle" key={key}>
          <input type="checkbox" checked={Boolean(draft[key])} onChange={event=>setDraft({...draft,[key]:event.target.checked})}/>{label}</label>)}</div>
        <div className="knowledge-settings-grid">
          <Field label="Ollama model (blank for automatic)" value={draft.model} set={model=>setDraft({...draft,model})}/>
          <Field label="Context tokens" value={String(draft.context)} set={value=>setDraft({...draft,context:Number(value)})}/>
          <Field label="Local generation token budget" value={String(draft.maxLocalTokens)} set={value=>setDraft({...draft,maxLocalTokens:Number(value)})}/>
          <Field label="Answer RAM cache MiB" value={String(draft.cacheMiB)} set={value=>setDraft({...draft,cacheMiB:Number(value)})}/>
          <Field label="Database storage limit GiB" value={String(draft.storageGiB)} set={value=>setDraft({...draft,storageGiB:Number(value)})}/>
          <Field label="Download limit KiB/s" value={String(draft.bandwidthKiB)} set={value=>setDraft({...draft,bandwidthKiB:Number(value)})}/>
        </div>
        <Field label="Allowed local document folder" value={draft.folder} set={folder=>setDraft({...draft,folder})}/>
        <button type="submit" className="knowledge-primary" disabled={busy}>Save settings</button>
      </form>
    </section>
    <section className="knowledge-block"><h3>Database location and caches</h3>
      <form className="knowledge-search" onSubmit={event=>{event.preventDefault();if(location!==stats.directory&&window.confirm('Use this data folder on the next Burger launch?'))
        void act<string>('location',{path:location},'Data location saved. Restart Burger to switch folders.');}}>
        <Field label="Data folder for the next launch" value={location} set={setLocation}/>
        <button className="knowledge-button" disabled={busy||location===stats.directory}><HardDrive size={16}/> Change location</button>
      </form>
      <div className="knowledge-actions">{[['ram','RAM'],['answers','answers'],['generated','generated replies'],['search','search results'],
        ['documents','document memory'],['embedding-memory','embedding memory'],['vectors','stored vectors']].map(([layer,label])=>
        <button key={layer} className="knowledge-button" type="button" disabled={busy} onClick={()=>{
          if(!['answers','generated','vectors'].includes(layer)||window.confirm(`Clear ${label}?`))
            void act('clear',{layer},`Cleared ${label}.`);
        }}>Clear {label}</button>)}</div>
    </section>
    <section className="knowledge-block"><h3>Desktop commands</h3>
      <div className="knowledge-actions"><button className="knowledge-danger" type="button" onClick={()=>void act('emergency-stop',{},'Stop sent to active desktop actions.')}>Emergency stop</button></div>
      <div className="knowledge-source-list">{stats.commands.map(command=><details key={command.name}>
        <summary>{command.name}</summary><p>{command.aliases.join(' · ')}</p><p>{command.execution}. {command.outcome}.</p>
        <p>{command.permissions.join(' · ')} · {command.verification}</p><p>{command.recovery}</p>
      </details>)}</div>
    </section>
  </>;
}
