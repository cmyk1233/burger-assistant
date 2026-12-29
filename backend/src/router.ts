import { ByteLRU,day,mib,sha } from './infra.js';
import { calculation,contextPlan, type Plan } from './query.js';
import type { Answer, Settings } from './contracts.js';
import { containsSecret, type Profile } from './profile.js';
import type { Catalog, Candidate } from './catalog.js';
import type { Library } from './library.js';
import type { Retrieval } from './retrieval.js';
import type { Nomic } from './embedding.js';
import type { LocalModel } from './model.js';
import type { Hardware, Ollama } from './ollama.js';

export class InFlight<T> {
  #active = new Map<string,{controller:AbortController;promise:Promise<T>;clients:number}>();
  run(key:string,signal:AbortSignal,start:(signal:AbortSignal)=>Promise<T>) {
    signal.throwIfAborted();
    let entry = this.#active.get(key);
    if (entry?.controller.signal.aborted) entry=undefined;
    if (!entry) {
      const controller=new AbortController();
      const next = {controller,clients:0,promise:Promise.resolve().then(()=>start(controller.signal)).finally(()=>{
        if (this.#active.get(key)===next) this.#active.delete(key);
      })};
      this.#active.set(key,next);
      entry=next;
    }
    const operation=entry;
    operation.clients++;
    return new Promise<T>((resolve,reject)=>{
      let finished=false;
      function leave() {
        if (finished) return false;
        finished=true;
        signal.removeEventListener('abort',abort);
        if (--operation.clients===0) operation.controller.abort();
        return true;
      }
      function abort() { if (leave()) reject(signal.reason); }
      signal.addEventListener('abort',abort,{once:true});
      operation.promise.then(value=>{if(leave()) resolve(value);},error=>{if(leave()) reject(error);});
    });
  }
}

async function research(question:string,signal:AbortSignal):Promise<Answer|undefined> {
  if (containsSecret(question) || /\b(?:my|password|account|address|phone|email)\b/i.test(question)) return;
  const topic=question.replace(/^(?:research|look online(?: for)?)\s+/i,'').slice(0,220);
  const url=new URL('https://en.wikipedia.org/w/api.php');
  url.search=new URLSearchParams({action:'query',format:'json',formatversion:'2',generator:'search',gsrsearch:topic,
    gsrnamespace:'0',gsrlimit:'3',prop:'extracts|info|revisions',inprop:'url',exintro:'1',explaintext:'1',exchars:'950',
    rvprop:'timestamp'}).toString();
  const result=await fetch(url,{headers:{'User-Agent':'BurgerLocalKnowledge/0.3 (individual desktop knowledge assistant)'},
    redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])});
  if(!result.ok) return;
  const data=await result.json() as {query?:{pages?:{title:string;fullurl:string;extract:string;revisions?:{timestamp:string}[]}[]}};
  const pages=data.query?.pages?.filter(page=>page.extract && page.fullurl?.startsWith('https://en.wikipedia.org/wiki/')) ?? [];
  if(!pages.length) return;
  return {text:`From the current Wikipedia page for ${pages[0].title}\n\n${pages[0].extract}`,origin:'online',
    sources:pages.map(page=>({title:page.title,url:page.fullurl,collection:'Wikipedia live lookup',license:'CC BY-SA 4.0',
      published:page.revisions?.[0]?.timestamp,collected:Date.now()})),verified:false};
}

const permittedOnline=(settings:Settings)=>settings.online && !settings.private && !['offline','local-only'].includes(settings.mode);
const cannot=(text:string):Answer=>({text,origin:'unavailable',sources:[]});
export class Router {
  #contexts = new ByteLRU<{vehicle?:string;recent:string[]}>(mib);
  #transient = new ByteLRU<Answer>(4*mib);
  #pending = new InFlight<Answer>();
  constructor(readonly profile:Profile,readonly catalog:Catalog,readonly legacy:Library,readonly retrieval:Retrieval,
    readonly nomic:Nomic,readonly model:LocalModel,readonly ollama:Ollama,readonly hardware:()=>Promise<Hardware>) {}

  reset() { this.#contexts.clear();this.#transient.clear(); }

  async answer(text:string,session:string,signal:AbortSignal) {
    const settings=this.profile.settings();
    const context=this.#contexts.get(session) ?? {recent:[]};
    const plan=contextPlan(text,context);
    if (plan.context) context.vehicle=plan.context;
    else if (!plan.scope && !/\b(?:it|its|what about|and the)\b/i.test(text)) context.vehicle=undefined;
    if (!containsSecret(text)) context.recent=[...context.recent,text.slice(0,450)].slice(-5);
    this.#contexts.set(session,context,Date.now()+45*60_000);
    const calculated=calculation(text);
    if (calculated) return this.record({text:calculated,origin:'tool',sources:[],verified:true},'tool');
    if (containsSecret(text)) return cannot('That looks like it contains a credential. Remove it before asking.');

    const voiceFactScope = plan.scope || '';
    const key = sha(`${plan.key}\0${plan.dimensions}`);
    const legacyData=this.legacy.stats();
    const revision=`v3:${this.catalog.revision()}:${this.legacy.revision()}:${legacyData.articles+legacyData.questions}:${legacyData.bytes}`;
    return this.#pending.run(`${session}:${settings.mode}:${key}:${revision}`,signal,jobSignal=>
      this.#route(plan,settings,session,key,revision,voiceFactScope,context.recent.slice(0,-1),jobSignal));
  }

  record(answer:Answer,route:string,retrieval?:number,generation?:number) {
    this.profile.usage(route,retrieval,generation,answer);
    return {...answer,elapsedMs:Math.round((retrieval??0)+(generation??0))};
  }

  async #route(plan:Plan,settings:Settings,session:string,key:string,revision:string,scope:string,history:string[],signal:AbortSignal) {
    const start=performance.now();
    const directSearch=/^(?:search|look (?:up|in))\s+(?:the\s+)?(?:local\s+)?library\b/i.test(plan.text);
    const allowedCache=!directSearch && !plan.fresh && !plan.sensitive;
    const publicScope='public-knowledge';
    const privateKey=`${session}:${revision}:${key}`;
    const semantic=plan.fact && sha(`${plan.fact}:${scope}`);
    const previous=/\b(?:it|its|what about|that one|and the)\b/i.test(plan.text) && !scope ? history.at(-1)??'' : '';
    const generatedKey=sha(`${key}:${previous}:${settings.ollama}:${settings.model}:${settings.mode}`);
    if (allowedCache) {
      const transient=this.#transient.get(privateKey);
      if (transient) return this.record({...transient,origin:'saved'},'ram',performance.now()-start);
      if (!settings.private) {
        const cached=await this.profile.getAnswer(key,publicScope,revision);
        if (cached) return this.record({...cached.answer,origin:'saved'},cached.layer,performance.now()-start);
        if (semantic) {
          const hit=await this.profile.getAnswer(key,publicScope,revision,semantic);
          if (hit) return this.record({...hit.answer,origin:'semantic-cache'},'semantic',performance.now()-start);
        }
      }
    }

    const exact=this.retrieval.exact(plan);
    if(exact) {
      if (exact.entryId && !settings.private) this.catalog.mark(exact.entryId);
      if (allowedCache && exact.verified) {
        if (settings.private) this.#transient.set(privateKey,exact);
        else await this.profile.saveAnswer(key,plan.text,publicScope,revision,exact,scope,Date.now()+30*day,semantic);
      }
      const original = !settings.private && exact.sources.length && !exact.entryId
        ? this.legacy.saved(plan.text) : undefined;
      return original?.origin==='library' && original.text===exact.text && original.sources[0]?.url===exact.sources[0]?.url
        ? this.record({...exact,origin:'saved'},'disk',performance.now()-start)
        : this.record(exact,'library',performance.now()-start);
    }
    if(allowedCache && !settings.private) {
      const privateScope=`conversation:${session}`;
      const cached=await this.profile.getAnswer(generatedKey,privateScope,revision).catch(()=>undefined);
      if (cached) return this.record({...cached.answer,origin:'saved'},cached.layer,performance.now()-start);
    }

    if ((plan.sensitive || plan.fresh) && !directSearch) {
      if (permittedOnline(settings) && !plan.sensitive && !/\b(?:weather|price|news)\b/i.test(plan.key)) {
        const answer=await research(plan.text,signal).catch(()=>undefined);
        signal.throwIfAborted();
        if(answer) return this.record(answer,'online',performance.now()-start);
      }
      return this.record(cannot('This question needs a current, authoritative source. I can show archive matches with “Search the library for …”, or open an official source in your browser.'),'unavailable',performance.now()-start);
    }
    if (/^(?:research|look online)\b/i.test(plan.key) && permittedOnline(settings)) {
      const answer=await research(plan.text,signal).catch(()=>undefined);
      signal.throwIfAborted();
      if(answer) return this.record(answer,'online',performance.now()-start);
    }
    const searchKey=sha(`${key}:${settings.mode}:${settings.lowResource}`);
    const cachedSearch=settings.private ? undefined : this.profile.getSearch<Candidate[]>(searchKey,revision);
    const embedding=!settings.lowResource && settings.mode!=='economy' && this.nomic.installed ? this.nomic : undefined;
    const passages=plan.intent==='conversation' ? []
      : cachedSearch ?? await this.retrieval.search(plan,{model:embedding,signal,private:settings.private});
    if (!cachedSearch && !settings.private && !scope && !plan.sensitive) this.profile.storeSearch(searchKey,revision,passages.slice(0,6));
    const retrieval=performance.now()-start;
    if(directSearch || settings.mode==='economy' || settings.lowResource) return this.record(
      passages.length ? {text:`Closest passage from ${passages[0].source.title}\n\n${passages[0].text}`,origin:'library',verified:false,
        sources:passages.slice(0,5).map(value=>value.source).filter(source=>source.url)} : cannot('No matching local passage was found in this mode.'),
      passages.length ? 'library' : 'unavailable',retrieval);

    const generation=performance.now();
    const tokenBudget=Math.min(settings.maxLocalTokens,settings.mode==='maximum' ? 780 : 420);
    const contextLimit=Math.min(5200,Math.floor(settings.context*2.4));
    let left=contextLimit;
    const evidence=passages.slice(0,settings.mode==='maximum'?6:4).map(item=>{
      const text=item.text.slice(0,Math.min(left,1200));left-=text.length;
      return {text,source:item.source};
    }).filter(item=>item.text);
    const context=scope ? `Relevant context: ${scope}.\n${plan.text}`
      : previous ? `Recent question: ${previous}\nCurrent question: ${plan.text}` : plan.text;
    try {
      const generated=settings.ollama
        ? await this.ollama.chat(context,evidence,settings,await this.hardware(),tokenBudget,signal)
            .catch(()=>this.model.answer(context,evidence,signal,{context:settings.context,tokens:tokenBudget,low:false}))
        : await this.model.answer(context,evidence,signal,{context:settings.context,tokens:tokenBudget,low:false});
      signal.throwIfAborted();
      const answer:Answer={...generated,origin:'local-model',sources:evidence.map(item=>item.source).filter(source=>source.url),verified:false};
      if (allowedCache && !settings.private) await this.profile.saveAnswer(generatedKey,
        plan.text,`conversation:${session}`,revision,answer,context,Date.now()+day).catch(()=>{});
      return this.record(answer,'local-model',retrieval,performance.now()-generation);
    } catch {
      signal.throwIfAborted();
      return this.record(passages.length ? {text:`I found this related passage from ${passages[0].source.title}.\n\n${passages[0].text}`,
        origin:'library',sources:passages.slice(0,4).map(item=>item.source).filter(source=>source.url)}
        : cannot('I could not verify an answer from the local library, and the local model is unavailable.'),
      passages.length ? 'library' : 'unavailable',retrieval,performance.now()-generation);
    }
  }
}
