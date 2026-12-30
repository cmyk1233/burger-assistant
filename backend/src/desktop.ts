import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Answer } from './contracts.js';
import { loopbackPort } from './model.js';
import { setTimeout as delay } from 'node:timers/promises';

const windows = process.env.SystemRoot ?? 'C:\\Windows';
const system32 = join(windows, 'System32');
const explorer = join(windows, 'explorer.exe');
const coreChannel = 'https://www.youtube.com/@createownruneverything';
const apps = new Map([
  ['notepad', { file: join(system32, 'notepad.exe'), name: 'Notepad' }],
  ['calculator', { file: join(system32, 'calc.exe'), name: 'Calculator' }],
  ['file explorer', { file: explorer, name: 'File Explorer' }],
  ['task manager', { file: join(system32, 'Taskmgr.exe'), name: 'Task Manager' }],
  ['paint', { file: join(system32, 'mspaint.exe'), name: 'Paint' }],
]);
const folders = new Map([['desktop', 'Desktop'], ['downloads', 'Downloads'], ['documents', 'Documents']]);

export type Action = { name: string; file: string; arguments: string[]; url?: string; waiting?: boolean;
  control?: 'volume' | 'pause'; value?: number; verify?: boolean; channelQuery?: string };

export const commandRegistry = [
  { name:'Open YouTube channel', aliases:['Open the channel and wait there','Search CORE on YouTube'],
    parameters:['channel or handle'], execution:'Browser navigation', permissions:['Explicit request','Web access'],
    outcome:'Channel tab remains open', verification:'Isolated Edge tab URL and title', recovery:'Open the verified link or leave search results open' },
  { name:'Open an application', aliases:['Launch Roblox Studio','Open Blender','Open Spotify','Open Calculator'],
    parameters:['application'], execution:'Known Windows application path or registered protocol', permissions:['Explicit request'],
    outcome:'Windows receives an application launch', verification:'Executable existence and OS process launch', recovery:'Report missing application when detectable' },
  { name:'Open a folder', aliases:['Open my Downloads folder'], parameters:['Desktop, Downloads, or Documents'],
    execution:'File Explorer', permissions:['Explicit request'], outcome:'Explorer opens the requested folder',
    verification:'OS launch', recovery:'Retry from the user folder' },
  { name:'Set system volume', aliases:['Set my volume to 40 percent'], parameters:['0–100 percent'],
    execution:'Windows Core Audio', permissions:['Explicit request'], outcome:'Default playback device volume changes',
    verification:'Read back master volume', recovery:'Report an unavailable playback device' },
  { name:'Pause playback', aliases:['Pause my music'], parameters:[],execution:'Windows Media Session',
    permissions:['Explicit request'],outcome:'The current media session is asked to pause',
    verification:'Windows acknowledges the pause',recovery:'Report an unavailable media session' },
];

function website(name: string, url: URL, waiting = false): Action {
  return { name, file: explorer, arguments: [url.href], url: url.href, waiting,
    verify:url.hostname==='www.youtube.com' && url.pathname.startsWith('/@') && waiting };
}

export function webUrl(value: string): URL {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP or HTTPS address without embedded credentials.');
  }
  return url;
}

function youtube(query: string, channel: boolean, waiting: boolean): Action {
  const text = query.trim().replace(/[.,!?]+$/, '');
  if (channel && /^(?:core|@createownruneverything)$/i.test(text)) {
    return website('CORE’s YouTube channel', new URL(coreChannel), waiting);
  }
  if (channel && /^@[\p{L}\p{N}_.-]{3,30}$/u.test(text)) {
    return website(`${text} on YouTube`, new URL(`https://www.youtube.com/${text}`), waiting);
  }
  const url = new URL(text ? 'https://www.youtube.com/results' : 'https://www.youtube.com/');
  if (text) url.searchParams.set('search_query', text);
  if (text && channel) url.searchParams.set('sp', 'EgIQAg==');
  return {...website(text ? `YouTube ${channel ? 'channel ' : ''}results for ${text}` : 'YouTube', url, waiting),
    channelQuery:text || undefined};
}

function discover(base:string,leaf:string) {
  if(!base || !existsSync(base)) return;
  const dirs=readdirSync(base,{withFileTypes:true}).filter(value=>value.isDirectory()).map(value=>value.name).sort().reverse();
  return dirs.map(name=>join(base,name,leaf)).find(path=>existsSync(path));
}

export function desktopAction(request: string, priorChannel?:string): Action | undefined {
  const text = request.trim().replace(/[.!?]+$/, '')
    .replace(/^(?:(?:okay|ok|please|(?:hey\s+)?burger)[,\s]+|(?:could|would|can) you\s+)+/i, '');
  const direct = /^(?:open|go to|launch|start|search|find|google)\b/i.test(text);
  const away = /^(?:i['’]?m|i am)\s+(?:going|heading|stepping)\b[^\n]*?\bopen\s+youtube\b/i.test(text);
  const volume=text.match(/^set\s+(?:my\s+|the\s+)?(?:system\s+)?volume\s+(?:to\s+)?(\d{1,3})\s*(?:%|percent)?$/i);
  if(volume && Number(volume[1])<=100) return {name:'System volume',file:'',arguments:[],control:'volume',value:Number(volume[1])};
  if(/^pause(?:\s+(?:my|the))?\s+(?:music|playback|media)$/i.test(text)) return {name:'Media playback',file:'',arguments:[],control:'pause'};
  if (!direct && !away) return;

  const waiting = /\b(?:wait|leave (?:it|the page) open|until i (?:get|come|'m) back)\b/i.test(text);
  const channel = /\bchannel(?:\s+page)?\b|@/i.test(text);
  const youtubeSearch = text.match(/\b(?:open|go to|launch)\s+youtube(?:\s+and\s+|\s*,\s*|\s+)?(?:search(?:\s+for)?\s+(.+))?$/i);
  const searchOnYoutube = text.match(/^(?:(?:please|burger)\s*,?\s*)?(?:search|find)\s+(?:youtube\s+(?:for\s+)?|(.+?)\s+on\s+youtube\b)(.*)$/i);
  const channelPage = text.match(/^(?:(?:please|burger)\s*,?\s*)?(?:open|go to)\s+(?:the\s+)?(.+?)\s+(?:youtube\s+)?channel\b/i);
  const channelFirst = text.match(/^(?:(?:please|burger)\s*,?\s*)?(?:open|go to)\s+(?:the\s+)?(?:youtube\s+)?channel\s+(.+)$/i);

  if (priorChannel && /^(?:open|go to)\s+(?:the|their|that)\s+channel(?:\s+page)?(?:\s+and\s+.+)?$/i.test(text))
    return youtube(priorChannel,true,waiting);
  if (youtubeSearch || searchOnYoutube || channelPage || channelFirst) {
    const raw = youtubeSearch?.[1] ?? searchOnYoutube?.[1] ?? searchOnYoutube?.[2] ?? channelPage?.[1] ?? channelFirst?.[1] ?? '';
    const query = raw.replace(/\s*(?:(?:and|then)\s+(?:wait|leave|stay|open|go to)\b|,\s*(?:wait|leave|stay|open|go to)\b).*$/i, '');
    return youtube(query, channel || /^@|^core$/i.test(query.trim()), waiting);
  }

  const open = text.match(/^(?:(?:please|burger)\s*,?\s*)?(?:open|launch|start|go to)\s+(.+)$/i)?.[1];
  if (open) {
    const target = open.trim();
    const name = target.replace(/^(?:the|my)\s+/i, '').replace(/\s+folder$/i, '').toLowerCase();
    const app = apps.get(name);
    if (app) return { ...app, arguments: [] };
    if (name==='spotify') {
      const file=join(process.env.APPDATA??'','Spotify','Spotify.exe');
      return existsSync(file) ? {name:'Spotify',file,arguments:[]} : {name:'Spotify',file:explorer,arguments:['spotify:']};
    }
    if (name==='roblox studio') {
      const path=discover(join(process.env.LOCALAPPDATA??'','Roblox','Versions'),'RobloxStudioBeta.exe');
      if(!path) return {name:'Roblox Studio',file:'',arguments:[]};
      return {name:'Roblox Studio',file:path,arguments:[]};
    }
    if (name==='blender') {
      const path=discover(join(process.env.ProgramFiles??'C:\\Program Files','Blender Foundation'),'blender.exe');
      return {name:'Blender',file:path??'',arguments:[]};
    }
    if (name === 'settings') return { name: 'Windows Settings', file: explorer, arguments: ['ms-settings:'] };
    const homeFolder = folders.get(name);
    if (homeFolder) return { name: homeFolder, file: explorer, arguments: [join(homedir(), homeFolder)] };
    if (name === 'browser' || name === 'google') return website('Google', new URL('https://www.google.com/'));
    if (/^https?:\/\/\S+$|^[\w-]+(?:\.[\w-]+)+(?::\d+)?(?:\/\S*)?$/i.test(target)) {
      const url = webUrl(/^https?:/i.test(target) ? target : `https://${target}`);
      return website(url.hostname, url, waiting);
    }
  }

  const search = text.match(/^(?:(?:please|burger)\s*,?\s*)?(?:search (?:the web|google)(?: for)?|google)\s+(.+)$/i);
  if (search) {
    const url = new URL('https://www.google.com/search');
    url.searchParams.set('q', search[1]);
    return website(`web results for ${search[1]}`, url);
  }
}

function launch(file: string, args: string[]) {
  return new Promise<void>((resolve, reject) => {
    if (process.platform !== 'win32' || !existsSync(file)) {
      reject(new Error('This Windows app or location is unavailable.'));
      return;
    }
    const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function channelWindow(action: Action, directory:string, signal:AbortSignal) {
  const edge=[process.env['ProgramFiles(x86)'],process.env.ProgramFiles].filter(Boolean)
    .map(path=>join(path!,'Microsoft','Edge','Application','msedge.exe')).find(existsSync);
  if(!edge) return false;
  const port=await loopbackPort();
  const profile=join(directory,'browser',String(port));
  mkdirSync(profile,{recursive:true});
  signal.throwIfAborted();
  await launch(edge,['--new-window','--no-first-run','--disable-default-apps',
    `--user-data-dir=${profile}`,`--remote-debugging-port=${port}`,'--remote-debugging-address=127.0.0.1',action.url!]);
  const expected=new URL(action.url!);
  for(let attempt=0;attempt<36;attempt++) {
    signal.throwIfAborted();
    const pages=await fetch(`http://127.0.0.1:${port}/json/list`,{redirect:'error',
      signal:AbortSignal.any([signal,AbortSignal.timeout(500)])}).then(result=>result.ok ? result.json() as Promise<{url:string;title:string;type:string}[]> : [])
      .catch(()=>[]);
    if(pages.some(page=>{
      if (page.type!=='page' || !page.title || /^(?:YouTube|error|page not found)$/i.test(page.title)
        || /\b(?:not found|unavailable)\b/i.test(page.title)) return false;
      if (expected.pathname.toLowerCase()==='/@createownruneverything' && !/\bcore\b/i.test(page.title)) return false;
      try {const url=new URL(page.url);return url.hostname===expected.hostname && url.pathname.toLowerCase()===expected.pathname.toLowerCase();}
      catch {return false;}
    })) return true;
    await delay(300,undefined,{signal});
  }
  return null;
}

const audioCode=`
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class Enumerator {}
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface DevEnum { [PreserveSig] int EnumAudioEndpoints(int a,int b,out IntPtr c);
[PreserveSig] int GetDefaultAudioEndpoint(int flow,int role,out Device device); }
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface Device { [PreserveSig] int Activate(ref Guid iid,int cls,IntPtr act,[MarshalAs(UnmanagedType.IUnknown)] out object result); }
[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface Audio { [PreserveSig] int Register(IntPtr p); [PreserveSig] int Unregister(IntPtr p);
[PreserveSig] int Channels(out uint n); [PreserveSig] int SetDb(float v,ref Guid c);
[PreserveSig] int SetLevel(float v,ref Guid c); [PreserveSig] int GetDb(out float v); [PreserveSig] int GetLevel(out float v); }
public static class BurgerVolume {
  public static int Set(int n) {
    DevEnum e=(DevEnum)new Enumerator(); Device d; Marshal.ThrowExceptionForHR(e.GetDefaultAudioEndpoint(0,1,out d));
    Guid id=typeof(Audio).GUID; object o; Marshal.ThrowExceptionForHR(d.Activate(ref id,23,IntPtr.Zero,out o));
    Audio a=(Audio)o; Guid c=Guid.Empty; Marshal.ThrowExceptionForHR(a.SetLevel(n/100f,ref c));
    float v; Marshal.ThrowExceptionForHR(a.GetLevel(out v)); return (int)Math.Round(v*100);
  }
}`;

async function audioAction(action:Action,signal:AbortSignal) {
  const {processRun}=await import('./datasets.js');
  const shell=join(windows,'System32','WindowsPowerShell','v1.0','powershell.exe');
  let result='';
  const code=action.control==='volume'
    ? `$ErrorActionPreference='Stop'; Add-Type -TypeDefinition @'\n${audioCode}\n'@ \n[BurgerVolume]::Set(${action.value})`
    : `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $type=[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
    $asTask=[System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {$_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'} | Select-Object -First 1
    function Await($op,$t) { $task=$asTask.MakeGenericMethod($t).Invoke($null,@($op)); $task.Wait(); return $task.Result }
    $manager=Await ($type::RequestAsync()) $type
    $session=$manager.GetCurrentSession()
    if($null -ne $session) { Await ($session.TryPauseAsync()) ([bool]) }`;
  const safeSignal=AbortSignal.any([signal,AbortSignal.timeout(16000)]);
  const response=await processRun(shell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],
    {signal:safeSignal,output:chunk=>{result+=chunk;}});
  if(response.code!==0) throw new Error('Windows could not access the active playback device or media session.');
  const text=action.control==='volume' && /^\d+$/.test(result.trim()) ? `System volume is now ${result.trim()}%.`
    : /^true$/i.test(result.trim()) ? 'Paused the current media session.' : 'Windows did not report an active media session to pause.';
  return {text,origin:'desktop',sources:[]} satisfies Answer;
}

export async function runDesktop(action: Action, signal: AbortSignal, directory?:string): Promise<Answer> {
  signal.throwIfAborted();
  if(process.platform!=='win32') {
    const folder=[...folders.values()].includes(action.name)?join(homedir(),action.name):undefined;
    if(!action.url&&!folder)throw new Error('This desktop action is unavailable on this platform.');
    const {processRun}=await import('./datasets.js');
    const result=await processRun(process.platform==='darwin'?'/usr/bin/open':'xdg-open',[action.url?webUrl(action.url).href:folder!],{signal});
    if(result.code!==0)throw new Error(`The system could not open ${action.name}.`);
    return {text:`Opened ${action.name}.`,origin:'desktop',sources:[]};
  }
  if(action.control) return audioAction(action,signal);
  if(!action.file) throw new Error(`${action.name} wasn’t found in its standard Windows installation folder.`);
  const verified=action.verify && directory ? await channelWindow(action,directory,signal) : false;
  if(verified===false) await launch(action.file, action.arguments);
  return {
    text: `Opened ${action.name}.${verified===true?' The channel page loaded.':verified===null?' The browser hasn’t confirmed the channel page.':''}${action.waiting ? ' I’ll leave that page open for you.' : ''}`,
    origin: 'desktop', sources: action.url ? [{ title: action.name, url: action.url, collection: 'Opened in your browser' }] : [],
  };
}

export async function openLink(href: string) {
  await runDesktop(website('website',webUrl(href)),new AbortController().signal);
}

export async function openLocalPath(path:string,signal:AbortSignal) {
  signal.throwIfAborted();
  if(process.platform==='win32') return launch(explorer,[path]);
  const {processRun}=await import('./datasets.js');
  const result=await processRun(process.platform==='darwin'?'/usr/bin/open':'xdg-open',[path],{signal});
  if(result.code!==0)throw new Error('The system could not open this item.');
}
