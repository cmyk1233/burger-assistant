import type { Answer } from './contracts.js';
import type { Candidate, Catalog, CatalogEntry } from './catalog.js';
import { sourceOf } from './catalog.js';
import type { Library } from './library.js';
import type { VectorIndex, EmbeddingModel } from './embedding.js';
import type { Plan } from './query.js';
import { day } from './infra.js';

export function fuse(lists: Candidate[][],plan:Plan,category?:string) {
  const scores = new Map<string,{item:Candidate;score:number}>();
  for (const [lane,list] of lists.entries()) {
    const seen = new Set<string>();
    for (const [index,item] of list.entries()) {
      if (category && item.category!==category) continue;
      const key = item.source.url || item.id || item.key;
      if (seen.has(key)) continue;
      seen.add(key);
      const previous = scores.get(key);
      const rank = (lane===0 ? 1.15 : 1)/(45+index);
      if (previous) previous.score += rank;
      else scores.set(key,{item,score:rank});
    }
  }
  for (const result of scores.values()) {
    const item = result.item;
    const title = item.source.title.toLowerCase();
    const exactTerms = plan.terms.filter(term=>title.includes(term)).length;
    const age = item.verified ? (Date.now()-item.verified)/day : undefined;
    result.score += exactTerms*0.003+item.reliability*0.008+(age!==undefined && age<180 ? 0.003 : 0);
  }
  return [...scores.values()].sort((a,b)=>b.score-a.score).slice(0,10).map(result=>result.item);
}

function answerFrom(entry:CatalogEntry,text:string): Answer {
  const source = sourceOf(entry);
  return {text,origin:'library',sources:source.url ? [source] : [],entryId:entry.id,
    verified:entry.confidence>=0.75 && !!entry.verified};
}

export class Retrieval {
  constructor(readonly catalog:Catalog,readonly legacy:Library,readonly vectors:VectorIndex) {}

  exact(plan:Plan,category?:string) {
    if (plan.fresh || plan.sensitive || JSON.parse(plan.dimensions).negated) return;
    if (plan.fact) {
      const fact = this.catalog.fact(plan.fact);
      if (fact && (!category || category===fact.category)) return answerFrom(fact,fact.shortAnswer ?? this.catalog.detail(fact.id)!.text.slice(0,2500));
    }
    const entries = this.catalog.exact([plan.key,plan.topic,plan.scope ? `${plan.scope} ${plan.topic}` : plan.topic],category);
    const direct = entries[0];
    if (direct) {
      const detail = this.catalog.detail(direct.id)!;
      const conflicting = entries.find(item=>item.id!==direct.id && item.shortAnswer && direct.shortAnswer
        && item.shortAnswer!==direct.shortAnswer && item.reliability>=direct.reliability-0.12);
      if (conflicting) {
        return {text:`The available sources give different answers. ${direct.collection}: ${direct.shortAnswer}\n\n${conflicting.collection}: ${conflicting.shortAnswer}`,
          origin:'library',sources:[sourceOf(direct),sourceOf(conflicting)].filter(source=>source.url),verified:false} satisfies Answer;
      }
      return answerFrom(direct,detail.shortAnswer ?? detail.text.slice(0,2200));
    }
    if (!category && !plan.scope && !plan.fact) {
      const answer = this.legacy.direct(plan.text) ?? this.legacy.direct(plan.topic);
      if (answer?.sources[0] && !this.catalog.isHidden(answer.sources[0].url)) return {...answer,verified:true};
    }
  }

  lexical(plan:Plan,category?:string) {
    let managed = this.catalog.search(plan.match,category);
    const focused=category==='Programming' || category==='Education' || category==='Nutrition';
    const salient=plan.terms.filter(term=>term.length>2).slice(0,8).map(term=>`"${term}"`);
    if(focused && managed.length<10 && salient.length>=2) {
      const relaxed=this.catalog.search(`(${salient.join(' OR ')})`,category,22);
      managed=[...managed,...relaxed];
    }
    const archiveQuery=focused && managed.length>=8 && salient.length>=2
      ? `title:(${salient.slice(0,6).join(' OR ')}) AND (${salient.slice(0,3).join(' AND ')})`
      : plan.match;
    let archive = this.legacy.ranked(archiveQuery,category ? 24 : 18).filter(item=>!this.catalog.isHidden(item.source.url));
    if (managed.length+archive.length<4 && plan.broad) {
      managed = [...managed,...this.catalog.search(plan.broad,category,10)];
      archive = [...archive,...this.legacy.ranked(plan.broad,category ? 24 : 12).filter(item=>!this.catalog.isHidden(item.source.url))];
    }
    if (managed.length+archive.length<4 && plan.expanded && plan.expanded!==plan.match && plan.terms.length<=5) {
      managed = [...managed,...this.catalog.search(plan.expanded,category,8)];
      archive = [...archive,...this.legacy.ranked(plan.expanded,12).filter(item=>!this.catalog.isHidden(item.source.url))];
    }
    const fuzzy=archive.length+managed.length<7?this.legacy.fuzzy(plan.topic)
      .filter(item=>!this.catalog.isHidden(item.source.url)):[];
    return [managed,archive,fuzzy];
  }

  async search(plan:Plan,options:{category?:string; model?:EmbeddingModel;signal?:AbortSignal;private?:boolean}={}) {
    const lexical = this.lexical(plan,options.category);
    const semantic = options.model
      ? await this.vectors.search(plan.scope ? `${plan.scope}: ${plan.text}` : plan.text,options.model,options.signal,!options.private)
        .catch(() => [])
      : [];
    options.signal?.throwIfAborted();
    return fuse([...lexical,semantic.filter(item=>!item.source.url || !this.catalog.isHidden(item.source.url))],plan,options.category);
  }
}
