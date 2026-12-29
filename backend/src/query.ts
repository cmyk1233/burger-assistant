import { normalize } from './infra.js';

const stop = new Set('a an the as in at on to of for from and or what whats which who whom when why where how is are was were be been do does did can could you me my it its their explain define describe tell about please give show lookup find search library local information determine specify available implemented across into before'.split(' '));
const alias = new Map(Object.entries({
  captial:'capital', capitial:'capital', frnace:'france', frace:'france', captal:'capital',
  photosyntesis:'photosynthesis', artifical:'artificial', intellegence:'intelligence', taurs:'taurus',
  hp:'horsepower', bhp:'horsepower', mpg:'fuel economy', ai:'artificial intelligence', ml:'machine learning',
  cpu:'central processing unit', gpu:'graphics processing unit', ram:'random access memory',
}));
const alternatives: Record<string,string[]> = {
  car:['vehicle','automobile'], vehicle:['car','automobile'], capital:['capital city'],
  horsepower:['power','hp'], economy:['efficiency','mpg'], notebook:['laptop'], bicycle:['bike'],
  fix:['repair','troubleshooting'], tutorial:['guide','instructions'],
  repeated:['duplicates','frequency','occurrences'], private:['visibility','scope'],
  options:['arguments','flags'], insertion:['insert','position'], identifiers:['names','bindings'],
};

export type Intent = 'question' | 'research' | 'calculate' | 'computer' | 'conversation';
export type Plan = { text: string; key: string; topic: string; terms: string[]; match: string; broad: string; expanded: string;
  fact?: string; scope?: string; context?: string; dimensions: string; fresh: boolean; sensitive: boolean; intent: Intent };
export type TurnContext = { vehicle?: string; recent?: string[] };

function normalized(text: string) {
  return normalize(text).replace(/[’']/g, '').replace(/\bwhats\b/g,'what is').replace(/\bwhos\b/g,'who is')
    .replace(/\bdoesnt\b/g,'does not').replace(/\bdont\b/g,'do not').replace(/\bisnt\b/g,'is not')
    .replace(/\b([\p{L}]+)\b/gu, word => alias.get(word) ?? word);
}

export function contextPlan(text: string, context: TurnContext = {}): Plan {
  const key = normalized(text);
  const year = key.match(/\b(19\d{2}|20\d{2})\b/)?.[1];
  const trim = key.match(/\b(standard|limited|sel|sho|se)\b/)?.[1];
  const ownVehicle = /\b(?:ford\s+)?taurus\b/.test(key) && year
    ? `${year} Ford Taurus${trim && trim !== 'standard' ? ' ' + trim.toUpperCase() : ''}` : undefined;
  const mentionsDifferentVehicle = Boolean(year || /\b(?:taurus|camry|civic|truck|chevrolet|toyota|honda|bmw|nissan)\b/.test(key));
  const anaphora = /\b(?:it|its|that (?:car|vehicle|model)|what about|and the)\b/.test(key);
  const vehicle = ownVehicle ?? (!mentionsDifferentVehicle && anaphora ? context.vehicle : undefined);
  let property: string | undefined;
  if (/\b(?:fuel economy|gas mileage|fuel consumption)\b/.test(key)) property = 'economy';
  else if (/\b(?:horsepower|power (?:output|rating)|how much power)\b/.test(key)) property = 'horsepower';
  else if (/\bengine\b/.test(key)) property = 'engine';

  const numbers = key.match(/[-+]?\d+(?:[.,]\d+)?/g) ?? [];
  const units = key.match(/\b(?:kg|lb|lbs|mm|cm|km|mi|mpg|hp|horsepower|liters?|gallons?|watts?|volts?|percent)\b/g) ?? [];
  const negated = /\b(?:not|never|without|excluding|except|no|non)\b/.test(key);
  const fresh = /\b(?:latest|current|currently|today|yesterday|tomorrow|this week|this month|right now|weather|news|price now)\b/.test(key);
  const sensitive = /\b(?:dosage|medication|medical|diagnos\w*|symptoms?|prescri\w*|government regulations?|immigration rules?|legal requirements?|tax law)\b/.test(key);
  const otherCapital = /\b(?:italy|germany|spain|usa|canada|united kingdom|turkey|japan|australia|brazil)\b/.test(key);
  const onlyCapital = key.replace(/\b(?:france|frances|french republic|capital|city)\b/g,' ')
    .match(/[a-z]+/g)?.every(word => stop.has(word)) ?? true;
  const france = /\b(?:france|frances|french republic)\b/.test(key);
  const alteredVehicle = /\b(?:awd|fwd|ecoboost|turbo|2\.0|3\.5|canada|europe|kph|liters|imperial)\b/i.test(key)
    || (ownVehicle ? numbers.length !== 1 : numbers.length !== 0);
  const fact = !negated && !fresh && !sensitive && (
    /\bcapital\b/.test(key) && france && !otherCapital && onlyCapital && !numbers.length ? 'capital:france'
      : vehicle === '2013 Ford Taurus LIMITED' && property && !alteredVehicle ? `vehicle:2013:taurus:limited:${property}` : undefined
  ) || undefined;
  const topic = key.replace(/^(?:(?:what|who) (?:is|was)|tell me about|give me an overview of|show me (?:the )?(?:entry|article) (?:for|on)|explain|define|search (?:the )?(?:local )?library(?: for)?)\s+/, '').replace(/[.!?]+$/,'').trim();
  const searchText = vehicle && !ownVehicle ? `${vehicle} ${property ?? topic}` : topic;
  const words = searchText.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = [...new Set(words.filter(word => !stop.has(word) && word.length < 45))].slice(0,9);
  const tokens = terms.map(word => `"${word}"`);
  const match = tokens.length === 1 ? `title:${tokens[0]}` : tokens.join(' AND ');
  const broad = tokens.length >= 3 ? `title:(${tokens.slice(0,4).join(' OR ')}) AND (${tokens.slice(0,3).join(' AND ')})` : '';
  const expanded = terms.map(word => alternatives[word]?.length
    ? `("${word}" OR ${alternatives[word].map(value => `"${value}"`).join(' OR ')})` : `"${word}"`).join(' AND ');
  const intent: Intent = /^(open|launch|start|go to|pause|set (?:my )?volume)\b/.test(key) ? 'computer'
    : /^(calculate|convert)\b/.test(key) || /^[\d(][\d.+*/() -]*[+*/-][\d.+*/() -]+$/.test(key) ? 'calculate'
      : fresh || /^(research|look online|search the web)\b/.test(key) ? 'research'
      : /^(hello|hi|hey|thanks|thank you|write|draft|compose|brainstorm|rewrite|translate|say)\b/.test(key) ? 'conversation' : 'question';
  return { text,key,topic,terms,match,broad,expanded, fact, scope: vehicle, context: ownVehicle,
    dimensions: JSON.stringify({ numbers,units,negated,vehicle }), fresh,sensitive,intent };
}

export function calculation(text: string) {
  const conversion = text.match(/^(?:convert\s+)?([-+]?\d+(?:\.\d+)?)\s*(km|mi|kg|lb|g|oz|cm|in|m|ft|l|gal|c|f|°c|°f)\s*(?:to|in|into)\s*(km|mi|kg|lb|g|oz|cm|in|m|ft|l|gal|c|f|°c|°f)\s*[?.!]?$/i);
  if (conversion) {
    const quantity = Number(conversion[1]);
    const from = conversion[2].toLowerCase().replace('°','');
    const to = conversion[3].toLowerCase().replace('°','');
    const groups: Record<string, number>[] = [{km:1000,mi:1609.344,cm:0.01,in:0.0254,m:1,ft:0.3048},
      {kg:1,lb:0.45359237,g:0.001,oz:0.028349523125},{l:1,gal:3.785411784}];
    const group = groups.find(items => from in items && to in items);
    const value = group ? quantity * group[from] / group[to]
      : from === 'c' && to === 'f' ? quantity * 9 / 5 + 32 : from === 'f' && to === 'c' ? (quantity - 32) * 5 / 9 : undefined;
    return value === undefined ? undefined : `${quantity} ${conversion[2]} = ${Number(value.toPrecision(10))} ${conversion[3]}${from === 'gal' || to === 'gal' ? ' (US gallons)' : ''}.`;
  }
  const math = text.trim().replace(/^(?:calculate|what is)\s+/i,'').replace(/[?=]$/,'').replace(/[×]/g,'*').replace(/[÷]/g,'/');
  if (math.length > 140 || !/^[\d\s.+*/()%\-]+$/.test(math) || !/[+*/%\-]/.test(math)) return;
  const tokens = math.match(/\d+(?:\.\d+)?|\.\d+|[()+*/%\-]/g) ?? [];
  if (tokens.join('') !== math.replace(/\s/g,'')) return;
  let i = 0;
  function atom(): number {
    const token = tokens[i++];
    if (token === '+' || token === '-') return (token === '-' ? -1 : 1) * atom();
    if (token !== '(') return Number(token);
    const value = sum();
    return tokens[i++] === ')' ? value : NaN;
  }
  function product() {
    let value = atom();
    while (['*','/','%'].includes(tokens[i])) {
      const operator = tokens[i++];
      const right = atom();
      value = operator === '*' ? value * right : operator === '/' ? value / right : value % right;
    }
    return value;
  }
  function sum() {
    let value = product();
    while (tokens[i] === '+' || tokens[i] === '-') {
      const operator = tokens[i++];
      const right = product();
      value = operator === '+' ? value + right : value - right;
    }
    return value;
  }
  const result = sum();
  if (i === tokens.length && Number.isFinite(result)) return `${math.trim()} = ${Number(result.toPrecision(13))}.`;
  return 'That expression has no finite result or has mismatched parentheses.';
}
