import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { AppWindow, ArrowUpRight, Globe, Grid2X2, Plus, RefreshCw, Search, Star, Trash2, X } from 'lucide-react';
import type { Answer, LauncherItem } from '../backend/src/contracts';
import { assistant } from './local';

const filters = [
  ['all', 'All items'], ['app', 'Apps'], ['website', 'Websites'], ['favorite', 'Favorites'],
] as const;
type Filter = typeof filters[number][0];

export function LauncherPanel({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<LauncherItem[]>();
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    search.current?.focus();
    let mounted = true;
    void assistant.knowledge<LauncherItem[]>('launcher-list').then(
      list => { if (mounted) setItems(list); },
      error => { if (mounted) setStatus(String(error)); },
    );
    return () => { mounted = false; modal?.close(); };
  }, []);

  async function perform(task: () => Promise<void>) {
    setBusy(true);
    setStatus('');
    try { await task(); }
    catch (error) { setStatus(String(error)); }
    finally { setBusy(false); }
  }

  async function reload(refresh = false) {
    setItems(await assistant.knowledge<LauncherItem[]>('launcher-list', { refresh }));
  }

  function addWebsite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void perform(async () => {
      await assistant.knowledge('launcher-site-put', { name, url });
      await reload();
      setAdding(false);
      setName('');
      setUrl('');
      setFilter('website');
      setQuery('');
      setStatus('Website saved.');
    });
  }

  const visible = items?.filter(item => (filter === 'all' || (filter === 'favorite' ? item.favorite : item.kind === filter))
    && (item.name + ' ' + (item.url ?? '')).toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <dialog ref={dialog} className="knowledge launcher" aria-labelledby="launcher-title"
      onCancel={event => { event.preventDefault(); onClose(); }}>
      <div className="knowledge-shell">
        <header className="knowledge-header">
          <span className="knowledge-emblem"><Grid2X2 size={23} /></span>
          <div><h2 id="launcher-title">Apps &amp; Websites</h2><p>Open a shortcut here or ask Burger by name.</p></div>
          <button type="button" className="icon-button knowledge-close" onClick={onClose} aria-label="Close Apps & Websites"><X size={19} /></button>
        </header>
        <nav className="knowledge-tabs" aria-label="Launcher filters">
          {filters.map(([id, label]) => <button key={id} type="button" aria-pressed={filter === id}
            aria-current={filter === id ? 'page' : undefined} onClick={() => setFilter(id)}>{label}</button>)}
        </nav>
        {status && <p className="knowledge-status" role="status">{status}</p>}
        <div className="knowledge-content">
          <div className="launcher-toolbar">
            <label className="launcher-search"><Search size={16} aria-hidden="true" /><input ref={search} aria-label="Find apps and websites"
              placeholder="Find an app or website…" value={query} onChange={event => setQuery(event.target.value)} /></label>
            <button type="button" className="knowledge-button" onClick={() => void perform(() => reload(true))} disabled={busy}>
              <RefreshCw size={15} /> Refresh
            </button>
            <button type="button" className="knowledge-primary" aria-expanded={adding} onClick={() => setAdding(!adding)}><Plus size={16} /> Add website</button>
          </div>
          {adding && <form className="launcher-form" onSubmit={addWebsite}>
            <label>Name <input value={name} onChange={event => setName(event.target.value)} required maxLength={96} placeholder="My website" /></label>
            <label>Address <input value={url} onChange={event => setUrl(event.target.value)} required maxLength={2000} placeholder="example.com" /></label>
            <button type="submit" className="knowledge-button" disabled={busy}>Save website</button>
          </form>}
          {!items && !status && <p>Reading your Windows app list…</p>}
          {visible?.length === 0 && <p>{query ? 'No shortcuts match your search.' : 'No shortcuts in this view yet.'}</p>}
          <ul className="launcher-list" aria-label="Shortcuts">
            {visible?.map(item => <li className="launcher-item" key={item.id}>
              <span className="launcher-item-icon">{item.kind === 'app' ? <AppWindow size={17} /> : <Globe size={17} />}</span>
              <div className="launcher-item-text"><strong>{item.name}</strong><small>{item.kind === 'app' ? 'Windows app' : new URL(item.url!).hostname}</small></div>
              <button type="button" className="icon-button" aria-label={`Favorite ${item.name}`} aria-pressed={item.favorite}
                disabled={busy} onClick={() => void perform(async () => {
                  await assistant.knowledge('launcher-favorite', { id: item.id });
                  await reload();
                })}><Star size={16} fill={item.favorite ? 'currentColor' : 'none'} /></button>
              {item.kind === 'website' && !item.builtIn && <button type="button" className="icon-button" aria-label={`Remove ${item.name}`}
                disabled={busy} onClick={() => void perform(async () => {
                  await assistant.knowledge('launcher-site-delete', { id: item.id });
                  await reload();
                  setStatus('Website shortcut removed.');
                })}><Trash2 size={16} /></button>}
              <button type="button" className="knowledge-button" aria-label={`Open ${item.name}`} disabled={busy}
                onClick={() => void perform(async () => {
                  const result = await assistant.knowledge<Answer>('launcher-open', { id: item.id });
                  setStatus(result.text);
                })}>Open <ArrowUpRight size={15} /></button>
            </li>)}
          </ul>
        </div>
      </div>
    </dialog>
  );
}
