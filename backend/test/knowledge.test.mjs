import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { zstdCompressSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { addVerifiedFacts } from '../dist/facts.js';
import { Catalog,cleanText } from '../dist/catalog.js';
import { Profile,containsSecret } from '../dist/profile.js';
import { ByteLRU,sha } from '../dist/infra.js';
import { calculation,contextPlan } from '../dist/query.js';
import { InFlight,Router } from '../dist/router.js';
import { Retrieval } from '../dist/retrieval.js';
import { Library } from '../dist/library.js';
import { Nomic,VectorIndex } from '../dist/embedding.js';
import { Jobs } from '../dist/jobs.js';
import { downloadArchive,readDocument,tarDocuments } from '../dist/datasets.js';
import { desktopAction } from '../dist/desktop.js';
import { chooseTarget, Launcher, launcherPhrase, startApps } from '../dist/launcher.js';
import { ComputerFiles } from '../dist/files.js';
import { installLibrary } from '../dist/library-pack.js';
import { Ollama } from '../dist/ollama.js';

async function fixture(context) {
  const directory=await mkdtemp(join(tmpdir(),'burger-knowledge-test-'));
  const profile=new Profile(directory);
  const catalog=new Catalog(directory);
  const legacy=new Library(directory);
  const vectors=new VectorIndex(catalog,legacy);
  const retrieval=new Retrieval(catalog,legacy,vectors);
  const nomic=new Nomic(directory);
  context.after(async()=>{legacy.close();catalog.db.close();profile.db.close();await rm(directory,{recursive:true,force:true});});
  return {directory,profile,catalog,legacy,vectors,retrieval,nomic};
}

test('launcher discovers Windows apps, resolves exact names and leaves ambiguous versions for the user', () => {
  const apps = startApps([
    { Name: 'Visual Studio Code', AppID: 'VisualStudio.Code' },
    { Name: 'Blender 4.5', AppID: 'Blender.LTS' },
    { Name: 'Blender 5.0', AppID: 'Blender.Current' },
    { Name: 'Uninstall Blender', AppID: 'Blender.Uninstall' },
    { Name: 'Invalid app', AppID: 'Invalid\nAppID' },
    { Name: 'VS Code duplicate', AppID: 'VisualStudio.Code' },
  ]);
  assert.equal(apps.length, 3);
  assert.deepEqual(launcherPhrase('Okay Burger, could you open the VS Code app?'), { name: 'the VS Code', kind: 'app' });
  assert.equal(chooseTarget(apps, 'VS Code').target?.name, 'Visual Studio Code');
  assert.equal(chooseTarget(apps, 'Blender').alternatives.length, 2);
  assert.equal(chooseTarget(apps, 'Blender 5.0').target?.appId, 'Blender.Current');
  assert.equal(launcherPhrase('How do I open Blender?'), undefined);
  assert.deepEqual(launcherPhrase('Can you open Discord for me, please?'),{name:'Discord',kind:undefined});
  assert.deepEqual(launcherPhrase('Please pull up the Discord website real quick.'),{name:'the Discord',kind:'website'});
});

test('computer file permissions keep previews local and revoke previous results',async t=>{
  const f=await fixture(t);
  const root=await mkdtemp(join(process.cwd(),'burger-files-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,'example notes.txt'),'Safe content');
  await writeFile(join(root,'.example-secret.txt'),'Excluded');
  const files=new ComputerFiles(f.profile);
  const signal=new AbortController().signal;
  await assert.rejects(files.search('example',signal),/allow a folder/i);
  await files.add(root);
  const {matches}=await files.search('example',signal);
  assert.equal(matches.length,1);
  assert.equal((await files.read(matches[0].id)).text,'Safe content');
  files.remove(root);
  await assert.rejects(files.read(matches[0].id),/search for/i);
});

test('a compressed library must match its release digest before becoming searchable',async t=>{
  const f=await fixture(t);
  const origin=join(f.directory,'source.sqlite');
  const db=new DatabaseSync(origin);
  db.exec('CREATE TABLE documents(id INTEGER PRIMARY KEY); INSERT INTO documents VALUES(1)');
  db.close();
  const bytes=await readFile(origin);
  const archive=join(f.directory,'library.zst');
  await writeFile(archive,zstdCompressSync(bytes));
  const pack={bytes:bytes.length,sha256:sha(bytes),collections:{}};
  const signal=new AbortController().signal;
  await assert.rejects(installLibrary(archive,f.directory,{...pack,sha256:'0'.repeat(64)},signal,()=>{}),/verification failed/);
  await installLibrary(archive,f.directory,pack,signal,()=>{});
  assert.deepEqual(await readFile(join(f.directory,'knowledge.sqlite')),bytes);
  await assert.rejects(installLibrary(archive,f.directory,pack,signal,()=>{}),/already has/);
});

test('database and local model misses reach research only in connected non-private sessions',async t=>{
  const f=await fixture(t);
  const signal=new AbortController().signal;
  let requests=0;
  t.mock.method(globalThis,'fetch',async ()=>{
    requests++;
    return Response.json({query:{pages:[{title:'Antikythera mechanism',fullurl:'https://en.wikipedia.org/wiki/Antikythera_mechanism',
      extract:'The Antikythera mechanism is an ancient Greek astronomical calculator.'}]}});
  });
  const router=new Router(f.profile,f.catalog,f.legacy,f.retrieval,f.nomic,{answer:async()=>{throw Error('unavailable');}},null,async()=>({}));
  const question='What is the Antikythera mechanism?';
  assert.equal((await router.answer(question,'a',signal)).origin,'online');
  assert.equal((await router.answer(question,'a',signal)).origin,'saved');
  assert.equal(requests,1);
  f.profile.configure({private:true});
  assert.equal((await router.answer(question,'a',signal)).origin,'unavailable');
  f.profile.configure({private:false,online:false});
  assert.equal((await router.answer(question,'a',signal)).origin,'unavailable');
  assert.equal(requests,1);
});

test('launcher stores local shortcuts and favorites, keeps app identifiers private and rejects unsafe addresses', async t => {
  const { profile } = await fixture(t);
  const apps = startApps([{ Name: 'Discord', AppID: 'Discord.RealIdentifier' }]);
  const launcher = new Launcher(profile, async () => apps);
  assert.equal((await launcher.matching('Discord')).target.kind, 'app');
  assert.equal((await launcher.matching('Discord', 'website')).target.kind, 'website');
  assert.equal('appId' in (await launcher.items()).find(item => item.kind === 'app'), false);
  const shortcut = launcher.website('Example docs', 'example.org/docs');
  assert.equal(shortcut.url, 'https://example.org/docs');
  launcher.favorite(shortcut.id);
  assert.equal((await launcher.items())[0].id, shortcut.id);
  assert.equal((await launcher.matching('Example docs')).target.id, shortcut.id);
  assert.equal(await launcher.selected('Discord.RealIdentifier'), undefined);
  assert.throws(() => launcher.website('Fake', 'https://test:password@example.org'));
  assert.throws(() => launcher.website('Fake', 'file:///C:/Windows'));
  launcher.remove(shortcut.id);
  assert.equal(await launcher.selected(shortcut.id), undefined);
  assert.equal(launcher.favorites().includes(shortcut.id), false);
});

test('capital variants, corrections, quantities and explicit negatives',()=>{
  const cases=['What is the capital of France?','Whats Frances capital?','capital france','whats the capital city of france','what is the captial of frnace'];
  for(const query of cases) assert.equal(contextPlan(query).fact,'capital:france',query);
  for(const query of ['capital of Germany','capital of France in 1900','capital of France not Paris','capital of France and Germany','capital of France today'])
    assert.equal(contextPlan(query).fact,undefined,query);
  assert.notEqual(contextPlan('convert 1 kg to lb').dimensions,contextPlan('convert 2 kg to lb').dimensions);
});

test('vehicle context pins make, model year and trim, and a new vehicle overrides it',t=>{
  const first=contextPlan('What engine does a 2013 Ford Taurus Limited have?');
  assert.equal(first.fact,'vehicle:2013:taurus:limited:engine');
  assert.equal(contextPlan('How much horsepower does it make?',{vehicle:first.context}).fact,'vehicle:2013:taurus:limited:horsepower');
  assert.equal(contextPlan('What about its fuel economy?',{vehicle:first.context}).fact,'vehicle:2013:taurus:limited:economy');
  for(const query of ['2014 Ford Taurus Limited horsepower','2013 Ford Taurus SHO engine','How much horsepower without turbo?','2013 Ford Taurus Limited 2.0 engine'])
    assert.equal(contextPlan(query,{vehicle:first.context}).fact,undefined,query);
});

test('arithmetic and conversions are bounded and preserve units',()=>{
  assert.match(calculation('calculate (2 + 3) * 5'),/= 25/);
  assert.match(calculation('convert 10 km to mi'),/6\.21371/);
  assert.match(calculation('convert 32 F to C'),/= 0 C/);
  assert.match(calculation('1 / 0'),/no finite result/);
  assert.equal(calculation('eval(1+1)'),undefined);
  assert.equal(calculation('convert 30 kg to km'),undefined);
});

test('transactional versions, duplicate content, FTS and confirmed deletion',async t=>{
  const {catalog}=await fixture(t);
  const input={title:'Copper coating',text:'# Treatment\n\nA copper electrode coating changes the measured contact resistance.',url:'https://example.com/copper',category:'Chemistry'};
  const result=catalog.put(input);
  assert.equal(catalog.put({...input,title:'Second source',url:'https://example.com/duplicate'}).duplicate,true);
  assert.equal(catalog.search('"electrode" AND "resistance"')[0].id,result.id);
  assert.equal(catalog.search('"electrode"','Mathematics').length,0);
  const initial=catalog.revision();
  catalog.put({...input,text:'Silver plating improves conductivity.'},result.id);
  assert.equal(catalog.revision(),initial+1);
  assert.equal(catalog.search('"electrode"').length,0);
  assert.equal(catalog.detail(result.id).versions.length,2);
  catalog.remove(result.id);
  assert.equal(catalog.get(result.id),undefined);
  catalog.maintenance();
  assert.equal(Number(catalog.stats().blobs),0);
});

test('source disagreements are explicit and expired facts cannot be selected',async t=>{
  const {catalog,retrieval}=await fixture(t);
  const input={title:'Measured wavelength',text:'The first result was seven.',shortAnswer:'Seven',reliability:0.94,confidence:0.9,verified:Date.now()};
  catalog.put({...input,url:'https://example.com/first'});
  catalog.put({...input,url:'https://example.org/second',text:'The second result was eight.',shortAnswer:'Eight'});
  const answer=retrieval.exact(contextPlan('Measured wavelength'));
  assert.match(answer.text,/different answers/);
  assert.equal(answer.verified,false);
  catalog.put({title:'Expired estimate',text:'This value is stale.',expires:Date.now()-1,url:'https://example.com/stale'});
  assert.equal(retrieval.exact(contextPlan('Expired estimate')),undefined);
});

test('RAM eviction, disk cache, semantic cache and revision invalidation',async t=>{
  const {profile}=await fixture(t);
  const cache=new ByteLRU(340);
  cache.set('first','a'.repeat(100));cache.set('second','b'.repeat(100));
  assert.equal(cache.get('first'),undefined);
  assert.equal(cache.bytes<=cache.limit,true);
  const answer={text:'Paris',origin:'library',sources:[],verified:true};
  await profile.saveAnswer('exact','Capital of France','public','rev-1',answer,'',Date.now()+60000,'same-intent');
  assert.equal((await profile.getAnswer('exact','public','rev-1')).layer,'ram');
  profile.ram.clear();
  assert.equal((await profile.getAnswer('exact','public','rev-1')).layer,'disk');
  assert.equal((await profile.getAnswer('different','public','rev-1','same-intent')).layer,'semantic');
  assert.equal(await profile.getAnswer('exact','public','rev-2'),undefined);
  assert.equal(await profile.getAnswer('exact','another-user','rev-1'),undefined);
  await profile.saveAnswer('bad','Estimate','public','rev-1',{...answer,verified:false},'',Date.now()+60000,'same-intent');
  assert.equal(await profile.getAnswer('bad','public','rev-1'),undefined);
});

test('encrypted memory edit, contradiction, delete and private-mode boundary',{skip:process.platform!=='win32'},async t=>{
  const {profile}=await fixture(t);
  await profile.memoryPut({kind:'project',title:'Current engine',text:'I am testing a small renderer.'},true);
  const row=profile.db.prepare('SELECT payload FROM memory').get();
  assert.ok(!Buffer.from(row.payload).toString().includes('small renderer'));
  const updated=await profile.memoryPut({kind:'project',title:'Current engine',text:'I switched to a physics prototype.'},true);
  assert.equal(updated.review,true);
  assert.equal((await profile.memories())[0].text,'I switched to a physics prototype.');
  profile.configure({private:true});
  await assert.rejects(profile.memoryPut({kind:'personal',title:'Test',text:'New conversation'}),/Private mode/);
  await assert.rejects(profile.memoryPut({kind:'personal',title:'Secret',text:'password: test123'},true),/credentials/);
  assert.equal(containsSecret('4111 1111 1111 1111'),true);
  profile.memoryDelete(updated.id);
  assert.deepEqual(await profile.memories(),[]);
});

test('concurrent inference deduplication, independent cancellation and bounded retry behavior',async()=>{
  const jobs=new InFlight();
  const first=new AbortController(),second=new AbortController();
  let calls=0;
  const start=async()=>{calls++;await delay(25);return 'resolved';};
  const p=jobs.run('same',first.signal,start);
  const q=jobs.run('same',second.signal,start);
  first.abort();
  await assert.rejects(p,/aborted/i);
  assert.equal(await q,'resolved');
  assert.equal(calls,1);
  const failing=()=>{calls++;return Promise.reject(Error('provider unavailable'));};
  await assert.rejects(jobs.run('fail',second.signal,failing),/provider unavailable/);
  assert.equal(calls,2);
});

test('offline routing never connects to an online research provider and records zero paid use',async t=>{
  const f=await fixture(t);
  f.profile.configure({online:true,mode:'offline'});
  addVerifiedFacts(f.catalog);
  let calls=0;
  const previous=globalThis.fetch;
  globalThis.fetch=async()=>{calls++;throw Error('Internet access during offline test');};
  t.after(()=>{globalThis.fetch=previous;});
  const router=new Router(f.profile,f.catalog,f.legacy,f.retrieval,f.nomic,{answer:async()=>{throw Error('off');}},null,async()=>({}));
  assert.equal((await router.answer('What is the current weather?', 'a',new AbortController().signal)).origin,'unavailable');
  assert.match((await router.answer('What is the capital of France?','a',new AbortController().signal)).text,/Paris/);
  assert.equal(calls,0);
  assert.equal(f.profile.stats().paid,0);
});

test('Ollama connector chooses a local model and passes token and residency limits',async t=>{
  const previous=globalThis.fetch;
  const calls=[];
  globalThis.fetch=async(url,options)=>{
    calls.push({url,options});
    if(url.endsWith('/api/tags')) return Response.json({models:[
      {name:'gemma4:cloud',digest:'remote',size:64,remote_host:'https://ollama.com'},
      {name:'qwen3:4b',digest:'local',size:2500000000},
    ]});
    if(url.endsWith('/api/chat')) return Response.json({message:{content:'Locally generated reply.'},prompt_eval_count:28,eval_count:8});
    throw new Error('Unexpected endpoint');
  };
  t.after(()=>{globalThis.fetch=previous;});
  const runtime=new Ollama();
  const answer=await runtime.chat('A short question',[],{context:2048,model:'',lowResource:false},
    {vram:8*1024**3,ram:16*1024**3},320,new AbortController().signal);
  assert.equal(answer.inputTokens,28);
  assert.equal(answer.outputTokens,8);
  const request=JSON.parse(calls.at(-1).options.body);
  assert.equal(request.model,'qwen3:4b');
  assert.equal(request.options.num_predict,320);
  assert.equal(request.options.num_ctx,2048);
  assert.ok(calls.every(item=>item.url.startsWith('http://127.0.0.1:11434/')));
});

test('content-addressed vector reuse counts a duplicate once',async t=>{
  const f=await fixture(t);
  const id=f.catalog.put({title:'Voyage',text:'A long ocean trip under wind power.'}).id;
  const source=f.catalog.search('"ocean"')[0];
  assert.equal(source.id,id);
  let calls=0;
  const model={id:'fixture-v1',async embed(inputs){calls++;return inputs.map(()=>Array.from({length:256},(_,i)=>Math.sin(i*0.12)));}};
  assert.equal(await f.vectors.index([source],model),1);
  assert.equal(await f.vectors.index([source],model),0);
  assert.equal(calls,1);
  assert.equal((await f.vectors.search('sailing a long way',model))[0].id,id);
});

test('document folder boundary and plain-text sanitization',async t=>{
  const {directory}=await fixture(t);
  const space=join(directory,'allowed');
  await mkdir(space);
  const html=join(space,'notes.html');
  await writeFile(html,'<article><p>Keep this paragraph.</p><script>sendPrivateData()</script></article>');
  const lines=await readDocument(html,space);
  assert.equal(lines[0].text,'Keep this paragraph.');
  await assert.rejects(readDocument(join(directory,'profile.sqlite'),space),/outside/);
  assert.equal(cleanText('a<script>bad()</script>b'),'ab');
});

test('resumable archive transfer retains partial bytes and checks an approved digest',async t=>{
  const {directory}=await fixture(t);
  const actual=Buffer.from('a known test payload');
  const dataset={id:'fixture',url:'https://example.org/fixtures/a.tar.gz',archiveLimit:4096,digest:sha(actual)};
  const interrupted=new AbortController();
  await assert.rejects(downloadArchive(dataset,directory,900,interrupted.signal,()=>{},async(_cmd,args)=>{
    const path=args[args.indexOf('--output')+1];
    await writeFile(path,actual.subarray(0,7));
    interrupted.abort();
    throw interrupted.signal.reason;
  }),/aborted/i);
  const path=await downloadArchive(dataset,directory,900,new AbortController().signal,()=>{},async(_cmd,args)=>{
    assert.equal(args[args.indexOf('--continue-at')+1],'-');
    const partial=args[args.indexOf('--output')+1];
    assert.deepEqual(await readFile(partial),actual.subarray(0,7));
    await appendFile(partial,actual.subarray(7));
    return {code:0,stderr:''};
  });
  assert.deepEqual(await readFile(path),actual);
});

function archiveRow(name,text) {
  const body=Buffer.from(text),header=Buffer.alloc(512);
  header.write(name);header.write('0000644\0',100);header.write(body.length.toString(8).padStart(11,'0')+'\0',124);
  header.fill(32,148,156);header.write('0',156);header.write('ustar\0',257);
  const checksum=header.reduce((sum,value)=>sum+value,0);
  header.write(checksum.toString(8).padStart(6,'0')+'\0 ',148);
  return Buffer.concat([header,body,Buffer.alloc((512-body.length%512)%512)]);
}

test('archive parsing never writes or follows traversal paths',async t=>{
  const {directory}=await fixture(t);
  const path=join(directory,'input.tar.gz');
  await writeFile(path,gzipSync(Buffer.concat([archiveRow('repo/doc/real.md','# Actual text'),
    archiveRow('repo/../private.md','Skip me'),Buffer.alloc(1024)])));
  const records=[];
  for await(const item of tarDocuments(path,/\.md$/,new AbortController().signal))records.push(item);
  assert.deepEqual(records,[{name:'repo/doc/real.md',text:'# Actual text'}]);
});

test('OS actions are structured, recognize the full CORE request and ignore instructions in questions',()=>{
  const full=desktopAction("I'm going to the bathroom, open YouTube, search CORE, open their channel and wait there until I get back.");
  assert.equal(full.url,'https://www.youtube.com/@createownruneverything');
  assert.equal(full.verify,true);
  assert.equal(desktopAction('Open the channel and wait there','CORE').url,full.url);
  assert.equal(desktopAction('Set my volume to 40 percent').value,40);
  assert.equal(desktopAction('Pause my music').control,'pause');
  assert.equal(desktopAction('Set my volume to 140 percent'),undefined);
  assert.equal(desktopAction('Explain why people say open YouTube and search CORE'),undefined);
  assert.equal(desktopAction('Open javascript:alert(1)'),undefined);
  assert.equal(desktopAction('Delete all files in Downloads'),undefined);
});

test('queued checkpoint recovery and SQLite backup/restore use separate destinations',async t=>{
  const f=await fixture(t);
  f.catalog.put({title:'Portable data',text:'Content preserved in the managed backup.'});
  const jobs=new Jobs(f.directory,f.directory,f.catalog,f.legacy,f.profile,f.nomic,f.vectors);
  t.after(()=>jobs.close());
  const backupId=jobs.enqueue('backup','Backup fixture');
  f.catalog.db.prepare("UPDATE imports SET state='running' WHERE id=?").run(backupId);
  await jobs.pump();
  const job=jobs.list().find(value=>value.id===backupId);
  assert.equal(job.state,'done',job.message);
  const backupDir=job.message.replace('Verified backup written to ','');
  const restorePath=join(f.directory,'restored');
  const id=jobs.enqueue('restore','Restore fixture',{path:backupDir,destination:restorePath});
  await jobs.pump();
  assert.equal(jobs.list().find(value=>value.id===id).state,'done');
  const db=new DatabaseSync(join(restorePath,'catalog.sqlite'),{readOnly:true});
  assert.equal(db.prepare('SELECT title FROM entries').get().title,'Portable data');
  db.close();
});
