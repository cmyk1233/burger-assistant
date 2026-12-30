import type { Answer, SourceLink } from './contracts.js';
import { containsSecret } from './profile.js';
import { contextPlan } from './query.js';

type Finding = { text:string; source:SourceLink };
const wiki='https://en.wikipedia.org';
const mdn='https://developer.mozilla.org';

export function publicQuestion(text:string) {
  return !containsSecret(text) && !/(?:\b(?:my|mine|password|account|address|phone|email|token|username|SSN)\b|@|https?:\/\/|[a-z]:\\|\/(?:home|Users)\/|\b\d{3}[- .]\d{3}[- .]\d{4}\b)/i.test(text);
}

function words(text:string) {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[]).map(word=>word.replace(/(?:ing|ed|s)$/,'')));
}

export function coverage(terms:string[],text:string) {
  const query=words(terms.join(' ')), content=words(text);
  if(!query.size)return 0;
  for(const term of query)if(/^\d+$/.test(term)&&!content.has(term))return 0;
  return [...query].filter(term=>content.has(term)).length/query.size;
}

async function json(url:URL,signal:AbortSignal) {
  const result=await fetch(url,{headers:{'User-Agent':'BurgerDesktop/0.3 (desktop reference lookup)'},redirect:'error',
    signal:AbortSignal.any([signal,AbortSignal.timeout(7000)])});
  if(!result.ok)throw new Error('Research service unavailable.');
  return result.json();
}

async function wikipedia(terms:string,signal:AbortSignal):Promise<Finding[]> {
  const url=new URL('/w/api.php',wiki);
  url.search=new URLSearchParams({action:'query',format:'json',formatversion:'2',generator:'search',gsrsearch:terms,
    gsrnamespace:'0',gsrlimit:'3',prop:'extracts|info',inprop:'url',exintro:'1',explaintext:'1',exlimit:'3',exchars:'1800'}).toString();
  const data=await json(url,signal) as {query?:{pages?:{title:string;fullurl:string;extract:string}[]}};
  return (data.query?.pages??[]).filter(page=>page.extract&&page.fullurl?.startsWith(wiki+'/wiki/')).map(page=>({
    text:page.extract,source:{title:page.title,url:page.fullurl,collection:'Wikipedia contributors',license:'CC BY-SA 4.0',collected:Date.now()}}));
}

async function webDocs(topic:string,signal:AbortSignal):Promise<Finding[]> {
  const url=new URL('/api/v1/search',mdn);
  url.search=new URLSearchParams({q:topic,locale:'en-US',size:'4'}).toString();
  const data=await json(url,signal) as {documents?:{title:string;mdn_url:string;summary:string}[]};
  return (data.documents??[]).filter(doc=>doc.summary&&doc.mdn_url?.startsWith('/en-US/docs/')).map(doc=>({
    text:doc.summary,source:{title:doc.title,url:mdn+doc.mdn_url,collection:'MDN Web Docs',license:'CC BY-SA 2.5',collected:Date.now()}}));
}

export async function research(question:string,signal:AbortSignal):Promise<Answer|undefined> {
  if(!publicQuestion(question))return;
  const plan=contextPlan(question.replace(/^(?:research|look online(?: for)?)\s+/i,''));
  if(!plan.terms.length || plan.sensitive)return;
  const query=plan.terms.join(' ').slice(0,220);
  const technical=/\b(?:javascript|css|html|browser|web api|typescript|dom|fetch|webgl)\b|[a-z][A-Z]/.test(plan.text);
  const providers=technical?[webDocs,wikipedia]:[wikipedia];
  for(const provider of providers) {
    const focus=provider===webDocs?plan.terms.filter(term=>!/^(?:javascript|web|browser|api|typescript)$/.test(term)):plan.terms;
    const scoredTerms=focus.length?focus:plan.terms;
    const findings=await provider(scoredTerms.join(' ').slice(0,220)||query,signal).catch(()=>[] as Finding[]);
    signal.throwIfAborted();
    const candidates=findings.flatMap(({text,source})=>{
      const sentences=text.split(/(?<=[.!?])\s+(?=[A-Z0-9])/);
      return sentences.map((line,index)=>{
        const snippet=[line,sentences[index+1]].filter(Boolean).join(' ').slice(0,1100);
        const exact=source.title.toLowerCase()===scoredTerms.join(' ').toLowerCase();
        return {snippet,source,score:coverage(scoredTerms,source.title+' '+snippet)+0.12*coverage(scoredTerms,line)+(exact?0.15:0)-index*0.005};
      });
    }).sort((a,b)=>b.score-a.score);
    const hit=candidates[0];
    if(hit && hit.score>=0.75)return {text:hit.snippet,origin:'online',sources:[hit.source],verified:false};
  }
}
