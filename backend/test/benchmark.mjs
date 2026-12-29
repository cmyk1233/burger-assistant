import { readFile,writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Catalog } from '../dist/catalog.js';
import { Library } from '../dist/library.js';
import { Nomic,VectorIndex } from '../dist/embedding.js';
import { Retrieval } from '../dist/retrieval.js';
import { contextPlan } from '../dist/query.js';
import { ByteLRU,mib } from '../dist/infra.js';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const home=resolve(process.env.BURGER_DATA_DIR??join(root,'data'));
const location=await readFile(join(home,'location.json'),'utf8').then(value=>JSON.parse(value).directory).catch(()=>undefined);
const directory=location?resolve(location):home;
if(!existsSync(join(directory,'knowledge.sqlite'))) throw new Error('The full benchmark needs the populated archive.');
const legacy=new Library(directory);
const catalog=new Catalog(directory);
const vectors=new VectorIndex(catalog,legacy);
const retrieval=new Retrieval(catalog,legacy,vectors);
const max=legacy.maximumId();
const stride=Math.max(1,Math.floor(max/850));
const sampled=legacy.titleSamples(Array.from({length:850},(_,i)=>Math.min(max,91+i*stride)))
  .filter(row=>row.title.length>=6&&row.title.length<=75&&/[A-Za-z]{4}/.test(row.title));
const chosen=[...new Map(sampled.map(row=>[row.title.toLowerCase(),row])).values()].slice(0,220);
if(chosen.length<200) throw new Error('This benchmark needs at least 200 unambiguous source-title test anchors.');
const swaps=(value)=>value.replace(/[a-zA-Z]{6,}/,word=>word.slice(0,3)+word[4]+word[3]+word.slice(5));
const variants={
  raw:title=>title,
  question:title=>'What is '+title+'?',
  lower:title=>'  '+title.toLowerCase().replace(/\s+/g,'  ')+' ',
  alternate:title=>'Show me the entry for '+title,
  typo:title=>swaps(title),
};
const report={started:new Date().toISOString(),corpusBytes:legacy.stats().bytes,sourceAnchors:chosen.length,
  queryCount:0,top1:0,top5:0,cacheHits:0,paidRequests:0,incorrectExactReuse:0,byVariant:{},memory:{start:process.memoryUsage().rss},
  scope:'Source-title retrieval with five query variations; does not measure open-domain answer accuracy or paid API savings.'};
const elapsed=[],ramElapsed=[];
const cache=new ByteLRU(8*mib);
let peak=process.memoryUsage().rss;
for(const [name,format] of Object.entries(variants)) {
  const measured={count:0,top1:0,top5:0,averageMs:0,p95Ms:0},times=[];
  for(const item of chosen) {
    const text=format(item.title);
    const plan=contextPlan(text);
    const start=performance.now();
    const direct=retrieval.exact(plan);
    const candidates=direct?[...(direct.sources.map(source=>source.url))]:(await retrieval.search(plan)).slice(0,5).map(hit=>hit.source.url);
    const spent=performance.now()-start;
    cache.set(text,candidates);
    const ramStart=performance.now();
    const repeated=cache.get(text);
    ramElapsed.push(performance.now()-ramStart);
    if(repeated) report.cacheHits++;
    if(repeated?.[0]!==candidates[0]) report.incorrectExactReuse++;
    peak=Math.max(peak,process.memoryUsage().rss);
    const top1=Number(candidates[0]===item.url),top5=Number(candidates.includes(item.url));
    measured.count++;measured.top1+=top1;measured.top5+=top5;
    report.queryCount++;report.top1+=top1;report.top5+=top5;
    elapsed.push(spent);times.push(spent);
  }
  measured.averageMs=times.reduce((a,b)=>a+b,0)/times.length;
  measured.p95Ms=times.sort((a,b)=>a-b)[Math.floor(times.length*0.95)];
  report.byVariant[name]=measured;
  console.log(name,JSON.stringify(measured));
}
report.memory={start:report.memory.start,peak,end:process.memoryUsage().rss,cacheBytes:cache.bytes};
report.averageMs=elapsed.reduce((a,b)=>a+b,0)/elapsed.length;
report.p95Ms=elapsed.sort((a,b)=>a-b)[Math.floor(elapsed.length*0.95)];
report.ramP95Ms=ramElapsed.sort((a,b)=>a-b)[Math.floor(ramElapsed.length*0.95)];
report.top1Accuracy=report.top1/report.queryCount;
report.top5Recall=report.top5/report.queryCount;
report.warmExactCacheHitRate=report.cacheHits/report.queryCount;
const sourceQueries=[
  ['Find the insertion point before equal values in a sorted list','/library/bisect.html'],
  ['Parse options and positional arguments passed to a command line','/library/argparse.html'],
  ['Group consecutive iterable values by a key function','/library/itertools.html'],
  ['Create a SHA256 digest from binary input','/library/hashlib.html'],
  ['Convert numbers and records into packed binary bytes','/library/struct.html'],
  ['Count repeated values from a sequence in Python','/library/collections.html'],
  ['Schedule asynchronous Python tasks on an event loop','/library/asyncio'],
  ['Parse a JSON document into Python data structures','/library/json.html'],
  ['Control access to private Rust items across nested modules','visibility-and-privacy.md'],
  ['Specify how Rust resolves an identifier imported from a module','names/name-resolution.md'],
  ['Describe how Rust pattern matching binds values','patterns.md'],
  ['Determine what operators allow a custom implementation in Rust','operator-expr.md'],
];
const model=new Nomic(directory,home);
const workloads={fullText:[],hybrid:[]};
function summarize(rows) {
  const sort=rows.map(row=>row.ms).sort((a,b)=>a-b);
  return { queries:rows.length,top1:rows.filter(row=>row.rank===1).length,top5:rows.filter(row=>row.rank>=1&&row.rank<=5).length,
    averageMs:sort.reduce((sum,value)=>sum+value,0)/sort.length,p95Ms:sort[Math.floor(sort.length*0.95)],samples:rows };
}
try {
  const ready=Number(catalog.stats().embeddings)>0&&model.installed;
  if(ready) {
    const start=performance.now();
    await model.embed(['Rust and Python software documentation'],true);
    report.embeddingColdStartMs=performance.now()-start;
  }
  for(const [query,expected] of sourceQueries) {
    const plan=contextPlan(query);
    let start=performance.now();
    const lexical=await retrieval.search(plan,{category:'Programming'});
    let rank=lexical.findIndex(result=>result.source.url.includes(expected))+1;
    workloads.fullText.push({query,expected,rank,ms:performance.now()-start});
    if(ready) {
      start=performance.now();
      const hybrid=await retrieval.search(plan,{category:'Programming',model});
      rank=hybrid.findIndex(result=>result.source.url.includes(expected))+1;
      workloads.hybrid.push({query,expected,rank,ms:performance.now()-start});
    }
  }
} finally { model.close(); }
report.fullTextTechnical=summarize(workloads.fullText);
if(workloads.hybrid.length) report.hybridTechnical=summarize(workloads.hybrid);
const negatives=['capital of France in 1900','capital of France not Paris','capital of Germany','2014 Ford Taurus Limited horsepower',
  '2013 Ford Taurus SHO horsepower','2013 Ford Taurus Limited 2.0 EcoBoost horsepower'];
report.semanticCacheGuards={cases:negatives.length,incorrectKnownFactKeys:negatives.filter(question=>Boolean(contextPlan(question).fact)).length};
console.log(JSON.stringify(report,null,2));
await writeFile(join(directory,'benchmark-latest.json'),JSON.stringify(report,null,2),'utf8');
catalog.db.close();
legacy.close();
