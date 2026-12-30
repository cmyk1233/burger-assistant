import { useEffect, useRef, useState } from 'react';
import { FolderSearch, X } from 'lucide-react';
import { assistant } from './local';

type Match={id:string;name:string;path:string;folder:boolean};
type Search={matches:Match[];limited:boolean};
type Preview={name:string;text:string;truncated:boolean};

export function ComputerFiles({onClose}:{onClose:()=>void}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const [roots,setRoots]=useState<string[]>([]);
  const [path,setPath]=useState('');
  const [query,setQuery]=useState('');
  const [search,setSearch]=useState<Search>();
  const [preview,setPreview]=useState<Preview>();
  const [status,setStatus]=useState('');
  const [busy,setBusy]=useState(false);

  useEffect(()=>{
    dialog.current?.showModal();
    void assistant.knowledge<string[]>('files-roots').then(setRoots,error=>setStatus(String(error)));
  },[]);

  async function perform(task:()=>Promise<void>) {
    setBusy(true);
    setStatus('');
    try{await task();}catch(error){setStatus(String(error));}finally{setBusy(false);}
  }

  return <dialog ref={dialog} className="knowledge launcher" aria-labelledby="computer-files-title" onCancel={event=>{event.preventDefault();onClose();}}>
    <div className="knowledge-shell">
      <header className="knowledge-header">
        <span className="knowledge-emblem"><FolderSearch size={23}/></span>
        <div><h2 id="computer-files-title">Computer Files</h2><p>Find, preview, and open files on folders or drives you allow.</p></div>
        <button type="button" className="icon-button knowledge-close" onClick={onClose} aria-label="Close Computer Files"><X size={19}/></button>
      </header>
      {status&&<p role="status" className="knowledge-status">{status}</p>}
      <div className="knowledge-content">
        <form className="launcher-toolbar" onSubmit={event=>{
          event.preventDefault();
          void perform(async()=>{setRoots(await assistant.knowledge<string[]>('files-allow',{path}));setPath('');});
        }}>
          <label className="launcher-search"><input required aria-label="Folder or drive path" placeholder="Absolute folder or drive path" value={path} onChange={event=>setPath(event.target.value)}/></label>
          <button className="knowledge-button" disabled={busy}>Allow folder or drive</button>
        </form>
        {roots.map(root=><div className="knowledge-actions" key={root}><code>{root}</code><button type="button" className="knowledge-button"
          disabled={busy} onClick={()=>void perform(async()=>{setRoots(await assistant.knowledge<string[]>('files-revoke',{path:root}));setSearch(undefined);setPreview(undefined);})}>Revoke</button></div>)}
        <form className="launcher-form" onSubmit={event=>{
          event.preventDefault();
          void perform(async()=>{setPreview(undefined);setSearch(await assistant.knowledge<Search>('files-search',{query}));});
        }}>
          <label>File or folder name<input value={query} onChange={event=>setQuery(event.target.value)} required/></label>
          <button className="knowledge-primary" disabled={busy||!roots.length}>Find</button>
        </form>
        {search?.limited&&<p>A narrower folder or a more specific name may find more matches.</p>}
        {search?.matches.length===0&&<p>No matches in the folders checked.</p>}
        <ul className="launcher-list">
          {search?.matches.map(item=><li className="launcher-item" key={item.id}>
            <div className="launcher-item-text"><strong>{item.name}</strong><small title={item.path}>{item.path}</small></div>
            {!item.folder&&/\.(txt|md|log|csv|json|rst|ts|tsx|rs|py|js|ya?ml)$/i.test(item.name)&&<button type="button" className="knowledge-button" disabled={busy}
              onClick={()=>void perform(async()=>setPreview(await assistant.knowledge<Preview>('files-read',{id:item.id})))}>Preview</button>}
            <button type="button" className="knowledge-button" disabled={busy}
              onClick={()=>void perform(async()=>{await assistant.knowledge('files-open',{id:item.id});setStatus(`Opened ${item.name}.`);})}>Open</button>
          </li>)}
        </ul>
        {preview&&<section className="knowledge-detail"><h3>{preview.name}</h3><pre className="knowledge-entry-text">{preview.text}</pre>{preview.truncated&&<p>Preview limited to 24 KiB.</p>}</section>}
      </div>
    </div>
  </dialog>;
}
