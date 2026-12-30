import { join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { readdir, readFile, stat } from 'node:fs/promises';
import { processRun } from './datasets.js';
import { runDesktop, webUrl } from './desktop.js';
import { sha } from './infra.js';
import type { Profile } from './profile.js';
import type { Answer, LauncherItem } from './contracts.js';

type StartEntry = { Name?: string; AppID?: string };
export type InstalledApp = LauncherItem & { kind:'app'; appId:string };
export type Website = LauncherItem & { kind:'website'; url:string; builtIn?:boolean };
type Target = InstalledApp | Website;
type Resolve = { target?:Target; alternatives?:Target[] };

const systemRoot=process.env.SystemRoot??'C:\\Windows';
const explorer=join(systemRoot,'explorer.exe');
const powershell=join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
const enumerate="$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ConvertTo-Json -Compress -InputObject @(Get-StartApps | Select-Object Name,AppID)";
const invoke="$ErrorActionPreference='Stop'; $shell=New-Object -ComObject Shell.Application; $folder=$shell.NameSpace('shell:AppsFolder'); if($null -eq $folder){throw 'Windows Apps folder is unavailable.'}; $item=$folder.ParseName($env:BURGER_LAUNCH_APPID); if($null -eq $item){throw 'This app is no longer registered in Windows.'}; $item.InvokeVerb('open')";

const defaultSites=[
  ['YouTube','https://www.youtube.com/'],['Discord','https://discord.com/app'],['GitHub','https://github.com/'],
  ['Google','https://www.google.com/'],['Gmail','https://mail.google.com/'],['Google Drive','https://drive.google.com/'],
  ['Twitch','https://www.twitch.tv/'],['Reddit','https://www.reddit.com/'],['Wikipedia','https://en.wikipedia.org/'],
  ['Roblox','https://www.roblox.com/'],['Spotify','https://open.spotify.com/'],['Steam','https://store.steampowered.com/'],
  ['ChatGPT','https://chatgpt.com/'],['Outlook','https://outlook.live.com/'],['Visual Studio Marketplace','https://marketplace.visualstudio.com/'],
] satisfies [string,string][];

const encoded=(script:string)=>Buffer.from(script,'utf16le').toString('base64');
const slug=(name:string)=>name.normalize('NFKD').replace(/\p{M}+/gu,'').toLowerCase().trim()
  .replace(/[\s_]+/g,' ').replace(/[.!?]+$/,'');
const safeLabel=(name:string)=>name.trim().replace(/\s+/g,' ').slice(0,96);
const hidden=/(?:\b(?:uninstall(?:er)?|remove program|disk cleanup|format disk|factory reset)\b)/i;
const builtin:Website[]=defaultSites.map(([name,url])=>({id:`web:${sha(url).slice(0,20)}`,name,url,kind:'website',builtIn:true}));

export function startApps(raw: unknown):InstalledApp[] {
  if(!Array.isArray(raw)) return [];
  const seen=new Set<string>();
  const installed:InstalledApp[]=[];
  for(const value of raw.slice(0,3000)) {
    if(!value||typeof value!=='object')continue;
    const row=value as StartEntry;
    if(typeof row.Name!=='string'||typeof row.AppID!=='string'||!row.AppID.trim()||row.AppID.length>520
      ||/[\u0000-\u001f]/.test(row.AppID)||hidden.test(row.Name))continue;
    const id=`app:${sha(row.AppID).slice(0,24)}`;
    if(seen.has(id)) continue;
    const name=safeLabel(row.Name);
    if(!name)continue;
    seen.add(id);
    installed.push({id,name,appId:row.AppID,kind:'app'});
  }
  return installed.sort((a,b)=>a.name.localeCompare(b.name));
}

export function cleanLaunchRequest(request:string) {
  const text=request.trim().replace(/^(?:(?:okay|ok|please|hey burger|burger)[,\s]+|(?:can|could|would|will) you\s+|(?:i(?:'d|’d| would) like you to|go ahead and)\s+)+/i,'')
    .replace(/^mind opening\s+/i,'open ').replace(/^(?:pull up|bring up|open up)\s+/i,'open ');
  if(!/^(?:open|launch|start|visit|go to)\s/i.test(text))return request;
  return text.replace(/(?:[,\s]+(?:for me|please|thanks|thank you|real quick|right now))+[.!?,\s]*$/i,'');
}

export function launcherPhrase(request:string) {
  const text=cleanLaunchRequest(request);
  const match=text.match(/^(open|launch|start|visit|go to)\s+(.+?)\s*[.!?]*$/i);
  if(!match)return;
  let name=match[2].trim();
  let kind:LauncherItem['kind']|undefined=/^(?:visit|go to)$/i.test(match[1]) ? 'website' : undefined;
  if(/^(?:the )?(?:desktop |installed )?app\s+/i.test(name)) {
    kind='app';name=name.replace(/^(?:the )?(?:desktop |installed )?app\s+/i,'');
  } else if(/^(?:the )?(?:website|site)\s+/i.test(name)) {
    kind='website';name=name.replace(/^(?:the )?(?:website|site)\s+/i,'');
  } else if(/\s+(?:desktop |installed )?app$/i.test(name)) {
    kind='app';name=name.replace(/\s+(?:desktop |installed )?app$/i,'');
  } else if(/\s+(?:website|site)$/i.test(name)) {
    kind='website';name=name.replace(/\s+(?:website|site)$/i,'');
  }
  return name.trim() ? {name:name.trim(),kind} : undefined;
}

const aliases:Record<string,string[]>={
  'vs code':['visual studio code','microsoft visual studio code'],
  vscode:['visual studio code','microsoft visual studio code'],
  'roblox studio':['roblox studio'],
  'file explorer':['file explorer','windows explorer'],
  explorer:['file explorer','windows explorer'],
  calc:['calculator'],
  'chrome':['google chrome'],
  'edge':['microsoft edge'],
  'firefox':['mozilla firefox'],
  'discord':['discord'],
  'blender':['blender'],
};

function labelMatches(target:Target, names:string[]) {
  const name=slug(target.name);
  if(names.includes(name))return true;
  if(target.kind!=='app')return false;
  const unversioned=name.replace(/\s+v?\d+(?:\.\d+)+(?:\s.*)?$/i,'').replace(/\s+\((?:x64|x86|64-bit|32-bit)\)$/i,'');
  return names.includes(unversioned);
}

export function chooseTarget(items:Target[], name:string, kind?:LauncherItem['kind']):Resolve {
  const clean=slug(name).replace(/^the\s+/,'');
  if(!clean)return {};
  const names=[clean,...(Object.hasOwn(aliases,clean)?aliases[clean]:[])];
  const matches=items.filter(item=>(!kind||kind===item.kind)&&labelMatches(item,names));
  const appMatches=matches.filter(item=>item.kind==='app');
  const scoped=!kind&&appMatches.length ? appMatches : matches;
  if(scoped.length===1)return {target:scoped[0]};
  if(scoped.length>1) {
    const exact=scoped.filter(item=>slug(item.name)===clean);
    if(exact.length===1)return {target:exact[0]};
    const custom=scoped.filter(item=>item.kind==='website'&&!item.builtIn);
    if(custom.length===1 && scoped.every(item=>item.kind==='website'))return {target:custom[0]};
    return {alternatives:scoped.slice(0,7)};
  }
  return {};
}

async function enumerateWindows() {
  if(process.platform!=='win32')return [];
  let output='';
  try {
    const result=await processRun(powershell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded(enumerate)],
      {signal:AbortSignal.timeout(6500),output:chunk=>{ if(output.length<1024**2)output+=chunk; }});
    return result.code===0?startApps(JSON.parse(output)):[];
  } catch {return [];}
}

async function enumerateApps() {
  if(process.platform==='win32')return enumerateWindows();
  const mac=process.platform==='darwin';
  const dirs=mac?['/Applications','/System/Applications','/System/Applications/Utilities',join(homedir(),'Applications')]:
    [process.env.XDG_DATA_HOME||join(homedir(),'.local/share'),...(process.env.XDG_DATA_DIRS||'/usr/local/share:/usr/share').split(':')]
      .filter(isAbsolute).map(dir=>join(dir,'applications'));
  const rows:StartEntry[]=[];
  const seen=new Set<string>();
  for(const dir of dirs) {
    for(const file of await readdir(dir).catch(()=>[] as string[])) {
      const path=join(dir,file);
      if(mac && file.endsWith('.app'))rows.push({Name:file.slice(0,-4),AppID:path});
      if(!mac && file.endsWith('.desktop') && !seen.has(file)) {
        seen.add(file);
        const size=await stat(path).catch(()=>undefined);
        if(!size?.isFile()||size.size>262144)continue;
        const contents=await readFile(path,'utf8').catch(()=>'');
        const entry=contents.split(/^\[Desktop Entry\]\s*$/m)[1]?.split(/^\[/m)[0]??'';
        if(!/^Type=Application\s*$/m.test(entry)||/^(?:NoDisplay|Hidden)=true\s*$/m.test(entry))continue;
        const name=entry.match(/^Name=([^\r\n]+)$/m)?.[1];
        if(name)rows.push({Name:name,AppID:path});
      }
    }
  }
  return startApps(rows);
}

export class Launcher {
  #cached?:{expires:number;apps:InstalledApp[]};
  #loading?:Promise<InstalledApp[]>;
  constructor(readonly profile:Profile,readonly discover:()=>Promise<InstalledApp[]>=enumerateApps) {}

  async apps(refresh=false) {
    if(!refresh&&this.#cached&&this.#cached.expires>Date.now())return this.#cached.apps;
    this.#loading??=this.discover().then(apps=>{
      this.#cached={expires:Date.now()+120000,apps};return apps;
    }).finally(()=>{this.#loading=undefined;});
    return this.#loading;
  }

  websites():Website[] {
    return [...builtin,...this.ownSites()];
  }

  ownSites():Website[] {
    return JSON.parse(this.profile.config('launcher.websites')??'[]') as Website[];
  }

  favorites():string[] {
    return JSON.parse(this.profile.config('launcher.favorites')??'[]') as string[];
  }

  favorite(id:string) {
    if(!/^(?:app:[a-f0-9]{24}|web:[a-f0-9]{20})$/.test(id))throw new Error('Choose an item from the launcher.');
    const items=this.favorites();
    const favorites=items.includes(id)?items.filter(value=>value!==id):[id,...items].slice(0,80);
    this.profile.setConfig('launcher.favorites',JSON.stringify(favorites));
    return favorites;
  }

  async items(refresh=false):Promise<LauncherItem[]> {
    const favorites=new Set(this.favorites());
    const installed=await this.apps(refresh);
    return [...installed,...this.websites()].map(item=>({id:item.id,kind:item.kind,name:item.name,
      url:item.kind==='website'?item.url:undefined,builtIn:item.kind==='website'?item.builtIn:undefined,
      favorite:favorites.has(item.id)})).sort((a,b)=>Number(b.favorite)-Number(a.favorite)||a.name.localeCompare(b.name));
  }

  website(name:string,address:string,id?:string) {
    name=safeLabel(name);
    if(!name || /[\u0000-\u001f]/.test(name))throw new Error('Enter a name for the website.');
    address=address.trim();
    if(!address || address.length>2000 || /[\s\\]/.test(address))throw new Error('Enter a valid website address.');
    const explicitScheme=/^[a-z][a-z\d+.-]*:\/\//i.test(address);
    const url=webUrl(explicitScheme?address:`https://${address}`).href;
    if(url.length>2000)throw new Error('The website address is too long.');
    const own=this.ownSites();
    const existing=id?own.find(item=>item.id===id):own.find(item=>slug(item.name)===slug(name));
    if(id&&!existing)throw new Error('This saved website no longer exists.');
    if(own.some(item=>item.id!==existing?.id&&slug(item.name)===slug(name)))throw new Error('That website name is already in use.');
    if(!existing&&own.length>=80)throw new Error('Burger has reached the saved website limit.');
    const item:Website={id:existing?.id??`web:${sha(`custom:${slug(name)}:${url}`).slice(0,20)}`,kind:'website',name,url};
    this.profile.setConfig('launcher.websites',JSON.stringify([...own.filter(row=>row.id!==item.id),item]));
    return item;
  }

  remove(id:string) {
    this.profile.setConfig('launcher.websites',JSON.stringify(this.ownSites().filter(item=>item.id!==id)));
    this.profile.setConfig('launcher.favorites',JSON.stringify(this.favorites().filter(item=>item!==id)));
  }

  async matching(name:string,kind?:LauncherItem['kind']):Promise<Resolve> {
    return chooseTarget([...(kind==='website'?[]:await this.apps()),...this.websites()],name,kind);
  }

  async selected(id:string):Promise<Target|undefined> {
    if(id.startsWith('web:'))return this.websites().find(item=>item.id===id);
    return (await this.apps()).find(item=>item.id===id);
  }

  async open(target:Target,signal:AbortSignal):Promise<Answer> {
    signal.throwIfAborted();
    if(target.kind==='website') {
      if(this.profile.settings().mode==='offline')
        return {text:'Offline mode pauses web navigation. Choose a connected mode to open a website.',origin:'unavailable',sources:[]};
      return runDesktop({name:target.name,file:explorer,arguments:[target.url],url:target.url},signal);
    }
    const trusted=(await this.apps()).find(item=>item.id===target.id);
    if(!trusted)throw new Error('This app is no longer installed. Refresh Apps & Websites.');
    if(process.platform!=='win32') {
      const mac=process.platform==='darwin';
      const result=await processRun(mac?'/usr/bin/open':'gio',mac?['-a',trusted.appId]:['launch',trusted.appId],{signal});
      if(result.code!==0)throw new Error(`Could not open ${trusted.name}.`);
      return {text:`Opened ${trusted.name}.`,origin:'desktop',sources:[]};
    }
    const result=await processRun(powershell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded(invoke)],{
      env:{...process.env,BURGER_LAUNCH_APPID:trusted.appId},
      signal:AbortSignal.any([signal,AbortSignal.timeout(10000)]),
    });
    if(result.code!==0)throw new Error(`Windows could not open ${trusted.name}. Refresh the launcher and try again.`);
    return {text:`Opened ${trusted.name}.`,origin:'desktop',sources:[]};
  }
}
