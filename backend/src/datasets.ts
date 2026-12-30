import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream,existsSync,statfsSync } from 'node:fs';
import { mkdir,readFile,rename,rm,stat } from 'node:fs/promises';
import { basename,extname,join,relative,resolve } from 'node:path';
import { createGunzip } from 'node:zlib';
import type { EntryInput } from './catalog.js';
import { categoryFor, cleanText, expiryFor } from './catalog.js';
import { containsSecret } from './profile.js';
import { fileBytes,mib,sha } from './infra.js';

export type Dataset = { id:string; label:string; url:string; license:string; digest?:string;
  archiveLimit:number; path:RegExp; format?:'usda-zip'; entry?:(file:string,text:string)=>EntryInput };

const referenceCommit='e88e83147c199adbf35ebf3619278fb20d310037';
const curriculumCommit='e7533d8df8f0df2080f0218809693870214fe2ad';
const pythonCommit='df793163d5821791d4e7caf88885a2c11a107986';
const archive=(repo:string,ref:string)=>`https://codeload.github.com/${repo}/tar.gz/${ref}`;

function documentTitle(path:string,text:string) {
  return text.match(/^#{1,2}\s+(.+)$/m)?.[1]?.trim() || text.match(/^([^\n]{4,150})\n[=\-]{4,}\s*$/m)?.[1]?.trim()
    || basename(path,extname(path)).replace(/[-_]+/g,' ');
}

function packageDocs(id:string,label:string,repo:string,ref:string,license:string,archiveLimit:number,path:RegExp,
  link:(path:string)=>string):Dataset {
  return {id,label,url:archive(repo,ref),license,archiveLimit,path,
    entry:(file,text)=>({title:documentTitle(file,text),text,url:link(file),collection:label,license,
      category:id==='mdn'?'Education':'Programming',subcategory:label,origin:'dataset',language:'en',reliability:0.96,confidence:0.9})};
}

const packages = [
  packageDocs('rust','Rust Reference','rust-lang/reference',referenceCommit,'MIT OR Apache-2.0',20*mib,
    /^[^/]+\/src\/.+\.md$/i,file=>`https://github.com/rust-lang/reference/blob/${referenceCommit}/${file.split('/').slice(1).join('/')}`),
  packageDocs('mdn','MDN Curriculum','mdn/curriculum',curriculumCommit,'CC BY-SA 2.5 (prose) / CC0 (code)',24*mib,
    /^[^/]+\/(?:curriculum|docs)\/.+\.md$/i,file=>`https://github.com/mdn/curriculum/blob/${curriculumCommit}/${file.split('/').slice(1).join('/')}`),
  packageDocs('python','Python 3.14 documentation','python/cpython',pythonCommit,'Python Software Foundation License Version 2',70*mib,
    /^[^/]+\/Doc\/(?:library|reference|tutorial|howto)\/.+\.rst$/i,file=>`https://docs.python.org/3.14/${file.split('/').slice(2).join('/').replace(/\.rst$/,'.html')}`),
];
const digests:Record<string,string>={
  rust:'ddb0707d9401ba7a8ba79748fb8f7f41f4097a2f349fa1003e022bed507b73c0',
  mdn:'8bccb4328fa256c9c511498c6bbfa762ffa28056a1a3ba447229122fc1ad3e2d',
  python:'92edb80499cb357dfb353f682d0cb870ee0a803f4457a08917c8a4124d4f9a6c',
};
export const datasets:Dataset[]=[...packages.map(dataset=>({...dataset,digest:digests[dataset.id]})),{
  id:'usda',label:'USDA Foundation Foods · October 2026',
  url:'https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_foundation_food_json_2026-10-29.zip',
  license:'CC0 1.0',archiveLimit:4*mib,path:/^FoodData_Central_foundation_food_json_2026-10-29\.json$/,
  digest:'dd414cc9f1a132626bad354ef6655972c78b44aff14f16114dc899708663c579',format:'usda-zip',
}];

export const approved = [
  {id:'bulk',label:'English Wikipedia and Stack Exchange',license:'CC BY-SA / GFDL per record',url:'https://huggingface.co/datasets/wikimedia/wikipedia'},
  ...datasets.map(({id,label,license,url})=>({id,label,license,url})),
];

export function capacity(directory:string) {
  const disk = statfsSync(directory);
  return {free:disk.bavail*disk.bsize,total:disk.blocks*disk.bsize};
}

export function checkCapacity(directory:string,expected:number,reserve=512*mib) {
  if (capacity(directory).free < expected+reserve) throw new Error('This drive does not have enough space for the operation and its temporary files.');
}

export async function hashFile(path:string) {
  const digest=createHash('sha256');
  for await(const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

type Run = {code:number|null;stderr:string};
export function processRun(executable:string,args:string[],options:{
  cwd?:string;env?:NodeJS.ProcessEnv;signal?:AbortSignal;output?:(text:string)=>void;
}={}):Promise<Run> {
  return new Promise((accept,reject)=>{
    options.signal?.throwIfAborted();
    const child=spawn(executable,args,{windowsHide:true,cwd:options.cwd,env:options.env,stdio:['ignore','pipe','pipe']});
    let error='';
    const cancel=()=>{child.kill();};
    options.signal?.addEventListener('abort',cancel,{once:true});
    child.stdout.setEncoding('utf8').on('data',options.output ?? (()=>{}));
    child.stderr.setEncoding('utf8').on('data',chunk=>{error=(error+chunk).slice(-1600);});
    child.once('error',failure=>{options.signal?.removeEventListener('abort',cancel);reject(failure);});
    child.once('close',code=>{
      options.signal?.removeEventListener('abort',cancel);
      if(options.signal?.aborted) reject(options.signal.reason);
      else accept({code,stderr:error.trim()});
    });
  });
}

export function archivePath(dataset:Dataset,directory:string) {
  return join(directory,'downloads',`${dataset.id}-${sha(dataset.url).slice(0,10)}.${dataset.format==='usda-zip'?'zip':'tar.gz'}`);
}

export async function downloadArchive(dataset:Dataset,directory:string,rate:number,signal:AbortSignal,progress:(bytes:number)=>void,runner=processRun) {
  const store=join(directory,'downloads');
  await mkdir(store,{recursive:true});
  const file=archivePath(dataset,directory);
  const partial=file+'.part';
  if(existsSync(file)) {
    if(!dataset.digest || await hashFile(file)===dataset.digest) return file;
    throw new Error('The retained archive failed its published checksum.');
  }
  checkCapacity(directory,dataset.archiveLimit*3);
  const timer=setInterval(()=>progress(fileBytes(partial)),1000);
  timer.unref();
  try {
    let result:Run|undefined;
    for(let attempt=0;attempt<3;attempt++) {
      result=await runner(process.platform==='win32'?'curl.exe':'curl',['--fail','--silent','--show-error','--proto','=https','--proto-redir','=https',
        '--max-time','240','--connect-timeout','15','--speed-time','20','--speed-limit','1024','--limit-rate',`${rate}k`,
        '--continue-at','-','--max-filesize',String(dataset.archiveLimit),'--output',partial,dataset.url],{signal});
      if(result.code===0) break;
      if(result.code===33 || result.code===36) await rm(partial,{force:true});
    }
    if(result?.code!==0) throw new Error('The dataset transfer failed. Resume keeps the partial archive when supported.');
    const digest=await hashFile(partial);
    if(dataset.digest && digest!==dataset.digest) {
      await rm(partial,{force:true});
      throw new Error('The dataset archive failed SHA-256 verification.');
    }
    signal.throwIfAborted();
    await rename(partial,file);
    return file;
  } finally {clearInterval(timer);}
}

type Food={fdcId:number;description:string;publicationDate?:string;foodCategory?:{description?:string};
  foodNutrients:{amount?:number;nutrient?:{id:number;name:string;unitName:string}}[]};

export async function foundationRecords(archive:string,dataset:Dataset,signal:AbortSignal) {
  let listing='';
  const inventory=await processRun('tar.exe',['-tf',archive],{signal,output:chunk=>{listing+=chunk;}});
  const records=listing.split(/\r?\n/).filter(line=>dataset.path.test(line));
  if(inventory.code!==0||records.length!==1) throw new Error('The USDA archive has an unexpected file list.');
  let json='';
  const extraction=await processRun('tar.exe',['-xOf',archive,records[0]],{signal,output:chunk=>{
    if(json.length<12*mib)json+=chunk;
  }});
  if(extraction.code!==0||json.length>=12*mib) throw new Error('The USDA JSON exceeds its processing limit or could not be extracted.');
  const {FoundationFoods:foods}=JSON.parse(json) as {FoundationFoods?:Food[]};
  if(!Array.isArray(foods)||!foods.length||foods.length>3500) throw new Error('Unexpected USDA Foundation Foods data.');
  const permitted=new Set([1003,1004,1005,1008,1018,1051,1079,1087,1089,1090,1091,1092,1093,1095,1106,1162,1178,1258,1292,2000,2047,2048]);
  return foods.flatMap(food=>{
    if(!Number.isSafeInteger(food.fdcId)||typeof food.description!=='string'||!Array.isArray(food.foodNutrients))return [];
    const lines=[...new Set(food.foodNutrients.filter(row=>row.nutrient && permitted.has(row.nutrient.id)&&
      typeof row.amount==='number'&&Number.isFinite(row.amount)).map(row=>`${row.nutrient!.name}: ${row.amount} ${row.nutrient!.unitName}`))];
    if(!lines.length)return [];
    const title=food.description.trim();
    const text=`${title}\n\nUSDA Foundation Foods measurements per 100 g of the specified food preparation.\n\n${lines.join('\n')}`;
    return [{key:String(food.fdcId),entry:{title,text,shortAnswer:text,question:`What is the nutritional composition of ${title}?`,
      aliases:[`${title} nutrition`],url:`https://fdc.nal.usda.gov/food-details/${food.fdcId}/nutrients`,collection:dataset.label,
      category:'Nutrition',subcategory:food.foodCategory?.description,license:dataset.license,
      published:food.publicationDate,keywords:['food composition','per 100 grams','USDA'],origin:'dataset',
      reliability:0.97,confidence:0.95,verified:Date.UTC(2026,11,28)} satisfies EntryInput}];
  });
}

export async function* tarDocuments(path:string,select:RegExp,signal:AbortSignal) {
  const source=createReadStream(path,{highWaterMark:128*1024,signal});
  const stream=source.pipe(createGunzip());
  let buffer:Buffer<ArrayBufferLike>=Buffer.alloc(0);
  let size=0,padding=0,name='',remaining=0,mode='',longName='',total=0;
  let selected:Buffer[]=[];
  try {
    for await(const incoming of stream as AsyncIterable<Buffer>) {
      signal.throwIfAborted();
      buffer=buffer.length?Buffer.concat([buffer,incoming]):incoming;
      while(buffer.length) {
        if(!mode) {
          if(buffer.length<512) break;
          const header=buffer.subarray(0,512);
          buffer=buffer.subarray(512);
          if(header.every(value=>value===0)) return;
          const str=(start:number,end:number)=>header.toString('utf8',start,end).split('\0')[0].trimEnd();
          const check=Number.parseInt(str(148,156),8);
          const computed=header.reduce((sum,value,index)=>sum+(index>=148&&index<156?32:value),0);
          if(check!==computed) throw new Error('Invalid tar header checksum.');
          const fileSize=Number.parseInt(str(124,136),8);
          if(!Number.isSafeInteger(fileSize)||fileSize<0) throw new Error('Invalid tar file size.');
          const type=str(156,157) || '0';
          const prefix=str(345,500);
          name=longName || (prefix?`${prefix}/${str(0,100)}`:str(0,100));
          if(type!=='L') longName='';
          size=fileSize; remaining=size; padding=(512-size%512)%512;
          total+=size;
          if(total>800*mib) throw new Error('The expanded archive exceeds its safe processing limit.');
          const portable=!name.includes('\\') && !name.startsWith('/') && !name.split('/').includes('..');
          mode=type==='L' && size<8192 ? 'name'
            : type==='0' && portable && select.test(name) && size>0 && size<=4*mib ? 'keep' : 'skip';
          selected=[];
        }
        if(remaining>0) {
          const take=Math.min(remaining,buffer.length);
          if(mode!=='skip') selected.push(Buffer.from(buffer.subarray(0,take)));
          buffer=buffer.subarray(take);remaining-=take;
          if(remaining) break;
        }
        if(padding) {
          const skip=Math.min(padding,buffer.length);
          buffer=buffer.subarray(skip);padding-=skip;
          if(padding) break;
        }
        if(mode==='name') longName=Buffer.concat(selected).toString('utf8').split('\0')[0];
        if(mode==='keep') yield {name,text:Buffer.concat(selected).toString('utf8')};
        selected=[];mode='';
      }
    }
    if(mode || buffer.length) throw new Error('The tar archive ended before its last record.');
  } finally { stream.destroy();source.destroy(); }
}

function plainHtml(input:string) {
  return cleanText(input).replace(/<!--[\s\S]*?-->/g,'').replace(/<\/?(?:br|p|div|li|article|section|h[1-6])\b[^>]*>/gi,'\n\n')
    .replace(/<[^>]+>/g,' ').replace(/&(amp|lt|gt|quot|apos|nbsp);|&#(\d+);/g,(all,key,n:string|undefined)=>{
      if(n && Number(n)>0 && Number(n)<0x110000 && !(Number(n)>=0xd800 && Number(n)<=0xdfff)) return String.fromCodePoint(Number(n));
      return ({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '} as Record<string,string>)[key] ?? all;
    }).trim();
}

export async function readDocument(filepath:string,allowedFolder:string):Promise<EntryInput[]> {
  if(!allowedFolder) throw new Error('Choose an allowed documents folder in Knowledge settings first.');
  const {realpath}=await import('node:fs/promises');
  const path=await realpath(resolve(filepath));
  const root=await realpath(resolve(allowedFolder));
  const member=relative(root,path);
  if(!member || member==='..' || member.startsWith('..\\') || member.startsWith('../') || resolve(root,member)!==path)
    throw new Error('This document is outside the allowed folder.');
  const extension=extname(path).toLowerCase();
  if(!['.txt','.md','.markdown','.rst','.html','.htm','.json','.jsonl'].includes(extension))
    throw new Error('Supported file types are text, Markdown, reStructuredText, HTML, JSON and JSONL.');
  if((await stat(path)).size>12*mib) throw new Error('Individual document files are limited to 12 MiB.');
  const data=await readFile(path,'utf8');
  if(data.includes('\0')) throw new Error('The selected file is not a UTF-8 text document.');
  if(extension==='.json'||extension==='.jsonl') {
    const decoded=extension==='.jsonl'?data.split(/\r?\n/).filter(line=>line.trim()).map(line=>JSON.parse(line)):JSON.parse(data) as unknown;
    const records=Array.isArray(decoded)?decoded:[decoded];
    const result:EntryInput[]=[];
    for(const record of records.slice(0,3000)) {
      if(!record || typeof record!=='object') continue;
      const title=String(record.title??record.question??'').slice(0,240);
      const text=String(record.text??record.answer??'');
      if(title && text && !containsSecret(`${title} ${text}`)) result.push({title,text,question:typeof record.question==='string'?record.question.slice(0,300):undefined,origin:'document'});
    }
    if(!result.length) throw new Error('JSON records need a title or question and a text or answer field.');
    return result;
  }
  const text=['.htm','.html'].includes(extension)?plainHtml(data):cleanText(data.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,''));
  if(!text || containsSecret(text)) throw new Error('This document is empty or appears to contain credentials.');
  return [{title:documentTitle(path,text),text,origin:'document'}];
}

const webSources:Record<string,{path:RegExp;label:string;license:string}>={
  'en.wikipedia.org':{path:/^\/wiki\/(?!Special:|File:|Talk:)[^?#]+$/i,label:'English Wikipedia (live)',license:'CC BY-SA 4.0'},
  'docs.python.org':{path:/^\/3(?:\.\d+)?\/(?:library|reference|tutorial|howto)\/[-\w.]+\.html$/i,label:'Python documentation',license:'PSF License Version 2'},
  'doc.rust-lang.org':{path:/^\/(?:stable\/)?reference\/[-\w/]+\.html$/i,label:'Rust Reference',license:'MIT OR Apache-2.0'},
  'developer.mozilla.org':{path:/^\/en-US\/docs\/(?:Web|Learn_web_development)(?:\/|$)/,label:'MDN Web Docs',license:'CC BY-SA 2.5 (prose) / CC0 (code)'},
};

function robotsAllows(text:string,resource:string) {
  const groups:{agents:string[];rules:{allow:boolean;path:string}[]}[]=[];
  let active:{agents:string[];rules:{allow:boolean;path:string}[]}|undefined;
  for(const line of text.split(/\r?\n/)) {
    const item=line.replace(/#.*$/,'').match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/);
    if(!item)continue;
    const key=item[1].toLowerCase(),val=item[2];
    if(key==='user-agent') {
      if(!active||active.rules.length) {active={agents:[],rules:[]};groups.push(active);}
      active.agents.push(val.toLowerCase());
    } else if((key==='allow'||key==='disallow')&&active&&val) active.rules.push({allow:key==='allow',path:val});
  }
  const specific=groups.filter(group=>group.agents.includes('burgerlocalknowledge'));
  const matching=specific.length?specific:groups.filter(group=>group.agents.includes('*'));
  const rules=matching.flatMap(group=>group.rules).filter(rule=>{
    const ending=rule.path.endsWith('$');
    const escaped=rule.path.replace(/\$$/,'').split('*').map(piece=>piece.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*');
    return new RegExp(`^${escaped}${ending?'$':''}`,'u').test(resource);
  }).sort((a,b)=>b.path.length-a.path.length||Number(b.allow)-Number(a.allow));
  return rules[0]?.allow??true;
}

async function bodyText(response:Response,limit:number) {
  if(!response.body || Number(response.headers.get('content-length'))>limit) throw new Error('The source response exceeds the size limit.');
  const reader=response.body.getReader();
  const pieces:Uint8Array[]=[];
  let bytes=0;
  try {
    while(true) {
      const item=await reader.read();
      if(item.done) break;
      bytes+=item.value.length;
      if(bytes>limit) throw new Error('The source response exceeds the size limit.');
      pieces.push(item.value);
    }
  } finally {await reader.cancel().catch(()=>{});}
  return Buffer.concat(pieces).toString('utf8');
}

export async function websiteDocument(address:string,signal:AbortSignal):Promise<EntryInput> {
  const url=new URL(address);
  const source=webSources[url.hostname];
  if (!source || url.protocol!=='https:' || url.port || url.username || url.password || url.search
    || !source.path.test(url.pathname)) throw new Error('Use an approved article URL from Wikipedia, MDN, Python docs, or the Rust Reference.');
  url.hash='';
  const options={headers:{'User-Agent':'BurgerLocalKnowledge/0.3 (individual desktop knowledge assistant)'},
    redirect:'error' as const,signal:AbortSignal.any([signal,AbortSignal.timeout(15_000)])};
  const robots=await fetch(new URL('/robots.txt',url),options);
  if(robots.ok) {
    if(!robotsAllows(await bodyText(robots,192*1024),url.pathname)) throw new Error('The publisher’s robots rules disallow this page.');
  } else if(robots.status!==404) throw new Error('The source robots rules could not be checked.');
  const result=await fetch(url,options);
  if(!result.ok||!result.headers.get('content-type')?.includes('text/html')) throw new Error('This source did not return an importable webpage.');
  const html=await bodyText(result,4*mib);
  const sourceBody=html.match(/<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/i)?.[1]
    ?? html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1];
  if(!sourceBody) throw new Error('This page has no identifiable document body.');
  const title=plainHtml(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]??url.pathname.split('/').at(-1)??'');
  const text=plainHtml(sourceBody.replace(/<(?:nav|footer|aside|header)\b[^>]*>[\s\S]*?<\/(?:nav|footer|aside|header)>/gi,''));
  if(!title||!text) throw new Error('No readable source text was found.');
  const category=categoryFor(title,source.label);
  const sourceDate=result.headers.get('last-modified');
  return {title,text,url:url.href,collection:source.label,license:source.license,category,origin:'dataset',
    expires:expiryFor(category)??undefined,published:sourceDate??undefined,reliability:0.85,confidence:0.8};
}
