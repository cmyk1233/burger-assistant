import { mkdirSync,readFileSync } from 'node:fs';
import { cpus,freemem,totalmem } from 'node:os';
import { join,resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Answer,SystemSnapshot } from './contracts.js';
import { desktopAction,openLink,runDesktop } from './desktop.js';
import { Launcher,launcherPhrase,cleanLaunchRequest } from './launcher.js';
import { Library } from './library.js';
import { LocalModel } from './model.js';
import { listen,speak } from './speech.js';
import { Catalog } from './catalog.js';
import { Profile,containsSecret } from './profile.js';
import { Dashboard } from './dashboard.js';
import { hardware,Ollama } from './ollama.js';
import type { Hardware } from './ollama.js';
import { Nomic,VectorIndex } from './embedding.js';
import { Retrieval } from './retrieval.js';
import { Router } from './router.js';
import { Jobs } from './jobs.js';
import { addVerifiedFacts } from './facts.js';
import { ByteLRU,mib } from './infra.js';
import { ComputerFiles } from './files.js';
import { WindowControls } from './window-controls.js';

const home=resolve(process.argv[2]??'data');
mkdirSync(home,{recursive:true});
const directory=(()=>{
  try {const location=JSON.parse(readFileSync(join(home,'location.json'),'utf8')) as {directory:string};return resolve(location.directory);}
  catch{return home;}
})();
mkdirSync(directory,{recursive:true});
const legacy=new Library(directory);
const catalog=new Catalog(directory);
const profile=new Profile(directory);
const launcher=new Launcher(profile);
const files=new ComputerFiles(profile);
const windows=new WindowControls();
const local=new LocalModel(home);
const nomic=new Nomic(directory,home);
const ollama=new Ollama();
const vectors=new VectorIndex(catalog,legacy);
const retrieval=new Retrieval(catalog,legacy,vectors);
const jobs=new Jobs(directory,home,catalog,legacy,profile,nomic,vectors);
addVerifiedFacts(catalog);
if(nomic.installed && !catalog.db.prepare('SELECT 1 FROM checkpoints WHERE key=?').get('initial-semantic-job')) {
  jobs.enqueue('embed','Initial semantic index',{source:'mixed',limit:1024});
  catalog.db.prepare('INSERT INTO checkpoints VALUES(?,?)').run('initial-semantic-job','scheduled');
}
jobs.start();
try {
  const pack=readFileSync(join(home,'pending-library.txt'),'utf16le').replace(/^\uFEFF/,'').trim();
  if(pack && !legacy.stats().bytes && !catalog.db.prepare("SELECT 1 FROM checkpoints WHERE key='installer-library'").get()) {
    jobs.enqueue('library-pack','Install the full offline library',{path:pack});
    catalog.db.prepare("INSERT OR IGNORE INTO checkpoints VALUES('installer-library','queued')").run();
  }
} catch { /* The standard installer has no companion library. */ }

let device:{at:number;value:Hardware}|undefined;
let detecting:Promise<Hardware>|undefined;
function detect() {
  if(device && Date.now()-device.at<9000) return Promise.resolve(device.value);
  detecting??=hardware().then(value=>{device={at:Date.now(),value};return value;}).finally(()=>{detecting=undefined;});
  return detecting;
}
function cpuTotals() {
  return cpus().reduce(({idle,total},cpu)=>({idle:idle+cpu.times.idle,
    total:total+Object.values(cpu.times).reduce((sum,value)=>sum+value,0)}),{idle:0,total:0});
}
let previousCpu=cpuTotals(),cpuUsage=0,last=0;
function snapshot():SystemSnapshot {
  if(Date.now()-last>600) {
    const now=cpuTotals(),duration=now.total-previousCpu.total;
    if(duration>0) cpuUsage=Math.max(0,Math.min(100,Math.round(100*(1-(now.idle-previousCpu.idle)/duration))));
    previousCpu=now;
    last=Date.now();
  }
  return {cpu:cpuUsage,memory:Math.round(100*(1-freemem()/totalmem())),library:legacy.stats(),modelInstalled:local.installed};
}

const router=new Router(profile,catalog,legacy,retrieval,nomic,local,ollama,detect);
const previousChannel=new ByteLRU<string>(mib);
const aliases=new ByteLRU<string>(mib);
const transcripts=new ByteLRU<string[]>(2*mib);
const reset=()=>{router.reset();previousChannel.clear();aliases.clear();transcripts.clear();};
const dashboard=new Dashboard(home,directory,profile,catalog,legacy,retrieval,jobs,nomic,vectors,ollama,detect,snapshot,reset);
const queries=new Map<string,AbortController>();
const voice=new Map<string,{controller:AbortController;done:Promise<void>}>();
const computer=new Map<string,AbortController>();
const input=createInterface({input:process.stdin,crlfDelay:Infinity});

async function runComputer(session:string,signal:AbortSignal,operation:(signal:AbortSignal)=>Promise<Answer>) {
  if(computer.size) throw new Error('A desktop action is already in progress.');
  const control=new AbortController();
  computer.set(session,control);
  try {
    return router.record(await operation(AbortSignal.any([signal,control.signal])),'desktop');
  } finally {computer.delete(session);}
}

async function ask(text:string,session:string,signal:AbortSignal):Promise<Answer> {
  const settings=profile.settings();
  const saveCommand=text.match(/^remember command\s+(.{2,60}?)\s+as\s+(.+)$/i);
  if(saveCommand) {
    const named=launcherPhrase(saveCommand[2]);
    if(!desktopAction(saveCommand[2]) && !(named && (await launcher.matching(named.name,named.kind)).target))
      return {text:'That phrase does not map to a supported desktop command.',origin:'unavailable',sources:[]};
    await profile.memoryPut({kind:'automation',title:saveCommand[1],text:saveCommand[2]});
    aliases.set(saveCommand[1].trim().toLowerCase(),saveCommand[2]);
    return {text:`Saved the reusable command “${saveCommand[1]}”.`,origin:'tool',sources:[]};
  }
  const remember=text.match(/^remember(?: that)?\s+(?:my\s+)?(.{2,100}?)\s+(?:is|are|as|=)\s+(.+)$/i);
  if(remember) {
    const title=remember[1];
    const kind=/\b(project|develop|game i'm making)\b/i.test(title)?'project':/\b(pc|computer|gpu|cpu|ram)\b/i.test(title)?'computer'
      :/\b(preferred|favorite|style)\b/i.test(title)?'preference':'personal';
    const stored=await profile.memoryPut({kind,title,text:remember[2]});
    return {text:stored.review?`Updated “${title}”. The Memory dashboard marks it for review.`:`Saved “${title}” to your personal memory.`,origin:'tool',sources:[]};
  }
  const recall=text.match(/^(?:recall|what (?:is|are) my|what do you remember about)\s+(.+?)[?.!]*$/i);
  if(recall && !settings.private) {
    const wanted=recall[1].trim().toLowerCase().replace(/^my\s+/,'');
    const found=(await profile.memories(160)).find(memory=>memory.kind!=='conversation' && memory.kind!=='automation'
      && memory.title.toLowerCase().replace(/^my\s+/,'')===wanted);
    if(found) return {text:`${found.title}: ${found.text}${found.review?'\n\nThis memory is marked for review.':''}`,origin:'tool',sources:[]};
  }
  const shortcut=!settings.private
    ? aliases.get(text.toLowerCase()) ?? (text.length<=60 && !/\bwhat|how|why\b/i.test(text)
      ? (await profile.memories(80)).find(record=>record.kind==='automation'&&record.title.toLowerCase()===text.toLowerCase())?.text
      : undefined):undefined;
  const command=cleanLaunchRequest(shortcut??text);
  const fileRequest=command.match(/^(?:please )?(find|open|read) (?:my |the )?(?:file|folder)(?: called| named)?\s+(.+?)\s*[!?]*$/i);
  if(fileRequest) {
    const result=await files.search(fileRequest[2],signal);
    const [item]=result.matches;
    if(!item)return {text:result.limited?'No match in the files I checked. Try a smaller folder or a more exact name.':'No match in the folders you allowed.',origin:'unavailable',sources:[]};
    if(result.matches.length===1 && fileRequest[1].toLowerCase()==='read') {
      const preview=await files.read(item.id);
      return {text:`${preview.name}\n\n${preview.text.slice(0,4500)}${preview.text.length>4500?'\n\nOpen Computer Files to see more.':''}`,origin:'tool',sources:[]};
    }
    if(result.matches.length===1 && !result.limited && fileRequest[1].toLowerCase()==='open')
      return runComputer(session,signal,async control=>({text:`Opened ${await files.open(item.id,control)}.`,origin:'desktop',sources:[]}));
    return {text:result.matches.slice(0,8).map(match=>match.path).join('\n')+'\n\nSelect a result in Computer Files to open it.',origin:'tool',sources:[]};
  }
  const named=launcherPhrase(command);
  const webAction=named?.kind==='website'?desktopAction(`open ${named.name}`):undefined;
  const action=desktopAction(command,previousChannel.get(session))
    ??(webAction?.url?webAction:undefined);
  if(named && !action?.url && !action?.control) {
    const match=await launcher.matching(named.name,named.kind??(action?'app':undefined));
    if(match.target) {
      const target=match.target;
      return runComputer(session,signal,control=>launcher.open(target,control));
    }
    if(match.alternatives)
      return {text:`I found several matches for “${named.name}”. Choose one in Apps & Websites: ${match.alternatives.map(item=>item.name).join(', ')}.`,origin:'unavailable',sources:[]};
  }
  if(action) {
    if(action.url && settings.mode==='offline') return {text:'Offline mode pauses web navigation. Choose a connected mode to open links.',origin:'unavailable',sources:[]};
    if(action.channelQuery) previousChannel.set(session,action.channelQuery,Date.now()+30*60_000);
    else if(action.url?.includes('@createownruneverything')) previousChannel.set(session,'CORE',Date.now()+30*60_000);
    return runComputer(session,signal,control=>runDesktop(action,control,home));
  }
  if(named && (named.kind || /\b(?:open|launch)\s/i.test(command)))
    return {text:`I couldn't find “${named.name}”. Check Apps & Websites for the installed name or save it as a website shortcut.`,origin:'unavailable',sources:[]};
  if(/^(?:check|show(?: me)?)?\s*(?:my\s+)?system status[!?.]*$/i.test(text)) {
    const system=snapshot();
    return router.record({text:`CPU is at ${system.cpu}% and memory is at ${system.memory}%. The archive has ${(system.library.articles+system.library.questions).toLocaleString()} records.`,
      origin:'desktop',sources:[]},'desktop');
  }
  if(/^(?:(?:show|check)(?: me)?|what (?:are|is))?\s*(?:my\s+)?(?:(?:pc|computer|hardware|system)\s+(?:specs|specifications)|hardware)[?.!]*$/i.test(text)) {
    const parts=await detect();
    return router.record({text:`${parts.cpu}, ${(parts.ram/1024**3).toFixed(1)} GiB RAM${parts.gpu?`, ${parts.gpu}${parts.vram?` with ${(parts.vram/1024**3).toFixed(1)} GiB VRAM`:''}`:''}.`,
      origin:'tool',sources:[],verified:true},'tool');
  }
  if(/^(?:help|what can you do)[!?.]*$/i.test(text)) return {text:'Ask the local library, calculate a conversion, or give a supported desktop command. Open Knowledge & Memory to manage sources, caches, settings and personal memory.',origin:'tool',sources:[]};
  if(/^(?:hi|hey|hello)(?: burger)?[!.,]*$/i.test(text)) return {text:'Hey, I’m here. What can I help with?',origin:'tool',sources:[]};
  jobs.foreground();
  const answer=await router.answer(text,session,signal);
  if(settings.saveHistory && !settings.private && !containsSecret(text+' '+answer.text)) {
    const lines=[...(transcripts.get(session)??[]),`You: ${text}\nBurger: ${answer.text}`].slice(-10);
    transcripts.set(session,lines);
    const title=`Conversation ${session.slice(0,8)}`;
    await profile.memoryPut({kind:'conversation',title,text:lines.join('\n\n').slice(-16000)}).catch(()=>{});
  }
  return answer;
}

type Request={id:number;method:string;params?:Record<string,unknown>};
async function handle({method,params={}}:Request) {
  params??={};
  if(method==='system') return snapshot();
  if(method==='knowledge') {
    if(params.action==='emergency-stop') {computer.forEach(controller=>controller.abort());return;}
    if(params.action==='window-list')return windows.windows();
    if(params.action==='window-buttons')return windows.buttons(Number(params.handle??0));
    if(params.action==='window-press') {
      if(params.confirmed!==true)throw new Error('Confirm the button press.');
      return runComputer('windows',new AbortController().signal,async signal=>({
        text:`Pressed ${await windows.press(Number(params.handle??0),String(params.id??''),signal)}.`,origin:'desktop',sources:[]}));
    }
    if(params.action==='files-roots')return files.roots();
    if(params.action==='files-allow')return files.add(String(params.path??''));
    if(params.action==='files-revoke')return files.remove(String(params.path??''));
    if(params.action==='files-search')return files.search(String(params.query??''),AbortSignal.timeout(12_000));
    if(params.action==='files-read')return files.read(String(params.id??''));
    if(params.action==='files-open')return runComputer('files',new AbortController().signal,async signal=>({
      text:`Opened ${await files.open(String(params.id??''),signal)}.`,origin:'desktop',sources:[]}));
    if(params.action==='launcher-list') return launcher.items(params.refresh===true);
    if(params.action==='launcher-open') {
      const target=await launcher.selected(String(params.id??''));
      if(!target) throw new Error('Choose an item from Apps & Websites.');
      return runComputer('launcher',new AbortController().signal,signal=>launcher.open(target,signal));
    }
    if(params.action==='launcher-site-put') return launcher.website(String(params.name??''),String(params.url??''));
    if(params.action==='launcher-site-delete') return launcher.remove(String(params.id??''));
    if(params.action==='launcher-favorite') return launcher.favorite(String(params.id??''));
    return dashboard.call(params);
  }
  if(method==='open-link') {
    if(profile.settings().mode==='offline') throw new Error('Offline mode pauses web navigation.');
    return openLink(String(params.url??''));
  }
  const requestId=String(params.requestId??'');
  if(!requestId || requestId.length>100) throw new Error('This command requires a request ID.');
  if(method==='cancel') {
    queries.get(requestId)?.abort();
    const recording=voice.get(requestId);
    recording?.controller.abort();
    await recording?.done;
    return;
  }
  if(voice.has(requestId)||queries.has(requestId)) throw new Error('This request is already active.');
  const text=String(params.text??'').trim();
  if(method==='ask'&&text&&text.length<=2500) {
    if(queries.size>=6) throw new Error('Burger is handling several requests. Try again shortly.');
    const controller=new AbortController();
    queries.set(requestId,controller);
    try {return await ask(text,String(params.session??'default').slice(0,90),controller.signal);}
    finally {queries.delete(requestId);}
  }
  if(method!=='listen'&&method!=='speak') throw new Error('Enter a command between 1 and 2,500 characters.');
  if(voice.size) throw new Error('A voice operation is already running.');
  const controller=new AbortController();
  let finish!:()=>void;
  const done=new Promise<void>(resolve=>{finish=resolve;});
  voice.set(requestId,{controller,done});
  try {return method==='listen'?await listen(controller.signal):await speak(text,controller.signal);}
  finally {voice.delete(requestId);finish();}
}

input.on('line',line=>{
  let request:Request;
  try {request=JSON.parse(line) as Request;}catch{return;}
  void handle(request).then(
    result=>process.stdout.write(`${JSON.stringify({id:request.id,result:result??null})}\n`),
    error=>process.stdout.write(`${JSON.stringify({id:request.id,error:error instanceof Error?error.message:'Burger could not complete the request.'})}\n`),
  );
});
input.once('close',()=>{
  queries.forEach(controller=>controller.abort());
  voice.forEach(operation=>operation.controller.abort());
  computer.forEach(controller=>controller.abort());
  jobs.close();local.close();nomic.close();
});
