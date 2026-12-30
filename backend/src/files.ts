import { lstat, opendir, open, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import type { Profile } from './profile.js';
import { sha } from './infra.js';
import { openLocalPath } from './desktop.js';

const skipped=/^(?:\.|node_modules$|appdata$|library$|windows$|programdata$|windowsapps$|\$recycle\.bin$|system volume information$|proc$|sys$|dev$|etc$|cookies$|credentials?$|credentials\.|secrets?\.|id_(?:rsa|ed25519|ecdsa)|login data$)/i;
const viewable=new Set('.txt .md .log .csv .json .pdf .docx .xlsx .pptx .odt .ods .rtf .png .jpg .jpeg .webp .gif .mp3 .wav .mp4 .mkv'.split(' '));
const readable=new Set('.txt .md .log .csv .json .rst .ts .tsx .rs .py .js .yaml .yml'.split(' '));
const inside=(root:string,path:string)=>{
  const rel=relative(root,path);
  return !!rel && !isAbsolute(rel) && !rel.split(sep).some(part=>part==='..'||skipped.test(part));
};
type FileMatch={id:string;name:string;path:string;folder:boolean};

export class ComputerFiles {
  #results=new Map<string,FileMatch>();
  #generation=0;
  constructor(readonly profile:Profile) {}
  roots():string[]{return JSON.parse(this.profile.config('file-access.roots')??'[]');}

  async add(path:string) {
    if(!isAbsolute(path)||path.startsWith('\\\\'))throw new Error('Enter an absolute path on this computer.');
    const root=await realpath(path);
    if(!(await lstat(root)).isDirectory()||root.split(sep).some(part=>skipped.test(part)))
      throw new Error('Choose a local folder or drive outside protected system folders.');
    const roots=this.roots();
    if(!roots.includes(root)){
      if(roots.length>=12)throw new Error('You can allow up to 12 folders or drives.');
      this.profile.setConfig('file-access.roots',JSON.stringify([...roots,root]));
    }
    return this.roots();
  }

  remove(root:string) {
    this.profile.setConfig('file-access.roots',JSON.stringify(this.roots().filter(folder=>folder!==root)));
    this.#generation++;
    this.#results.clear();
    return this.roots();
  }

  async search(query:string,signal:AbortSignal) {
    const roots=this.roots();
    if(!roots.length)throw new Error('Allow a folder or drive in Computer Files first.');
    const terms=query.toLowerCase().trim().slice(0,160).split(/\s+/).filter(Boolean);
    if(!terms.length)throw new Error('Enter a file or folder name to find.');
    const todo=[...roots],matches:FileMatch[]=[];
    const deadline=Date.now()+5500, generation=this.#generation;
    let examined=0;
    for(let cursor=0; cursor<todo.length && Date.now()<deadline && examined<65000 && matches.length<30; cursor++) {
      signal.throwIfAborted();
      if(generation!==this.#generation)throw new Error('Folder permissions changed. Search again.');
      const dir=await opendir(todo[cursor]).catch(()=>undefined);
      if(!dir)continue;
      for await(const entry of dir) {
        signal.throwIfAborted();
        if(++examined>=65000 || Date.now()>=deadline || matches.length>=30)break;
        if(skipped.test(entry.name) || (!entry.isDirectory()&&!entry.isFile()))continue;
        const path=join(dir.path,entry.name);
        if(entry.isDirectory())todo.push(path);
        if(terms.every(term=>entry.name.toLowerCase().includes(term)))
          matches.push({id:sha(path).slice(0,24),name:entry.name,path,folder:entry.isDirectory()});
      }
    }
    if(generation!==this.#generation)throw new Error('Folder permissions changed. Search again.');
    this.#results=new Map(matches.map(match=>[match.id,match]));
    return {matches,limited:examined>=65000||Date.now()>=deadline||matches.length>=30};
  }

  async #selected(id:string) {
    const item=this.#results.get(id);
    if(!item)throw new Error('Search for the file or folder first.');
    const path=await realpath(item.path);
    if(path!==item.path || !this.roots().some(root=>inside(root,path)))throw new Error('This item is outside your allowed folders.');
    const status=await lstat(path);
    if(item.folder?!status.isDirectory():!status.isFile())throw new Error('This item changed. Search again.');
    return item;
  }

  async read(id:string) {
    const item=await this.#selected(id);
    if(item.folder||!readable.has(extname(item.name).toLowerCase()))throw new Error('Choose a plain text file to preview.');
    const file=await open(item.path,'r');
    try {
      const bytes=Buffer.alloc(24_576);
      const {bytesRead}=await file.read(bytes);
      if(bytes.subarray(0,bytesRead).includes(0))throw new Error('This file is not plain text.');
      return {name:item.name,text:bytes.toString('utf8',0,bytesRead),truncated:bytesRead===bytes.length};
    } finally {await file.close();}
  }

  async open(id:string,signal:AbortSignal) {
    const item=await this.#selected(id);
    if(!item.folder&&!viewable.has(extname(item.name).toLowerCase()))
      throw new Error('Choose a folder, document, image, or media file. Apps open through Apps & Websites.');
    await openLocalPath(item.path,signal);
    return item.name;
  }
}
