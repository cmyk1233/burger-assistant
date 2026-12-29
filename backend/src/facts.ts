import type { Catalog, EntryInput } from './catalog.js';

const ford = 'https://www.auto-brochures.com/makes/Ford/Taurus/Ford_US%20Taurus_2013.pdf';
const date = Date.UTC(2026,11,28);
const vehicle: Partial<EntryInput> = {
  collection:'2013 Ford Taurus manufacturer brochure',license:'Manufacturer specification facts',
  category:'Automotive engineering',subcategory:'2013 Ford Taurus Limited (US market)',
  verified:date,reliability:0.97,confidence:0.98,language:'en',
};
const rows: EntryInput[] = [
  {title:'Capital city of France',question:'What is the capital of France?',aliases:['What is France’s capital?','Capital of France'],
    text:'Paris is the capital city of France.',shortAnswer:'Paris is the capital of France.',category:'Geography',
    subcategory:'National capitals',related:['France','Paris'],url:'https://www.wikidata.org/wiki/Q142#P36',
    collection:'Wikidata',license:'CC0 1.0',reliability:0.92,confidence:0.99,verified:date,factKey:'capital:france'},
  {...vehicle,title:'2013 Ford Taurus Limited engine options',question:'What engine does a 2013 Ford Taurus Limited have?',
    text:'The U.S. 2013 Ford Taurus Limited came standard with a naturally aspirated 3.5-liter Ti-VCT V6. A turbocharged 2.0-liter EcoBoost four-cylinder was available with front-wheel drive. The turbocharged 3.5-liter SHO engine belongs to a different trim.',
    shortAnswer:'The U.S. 2013 Ford Taurus Limited had a standard 3.5 L Ti-VCT V6. A 2.0 L EcoBoost turbo four-cylinder was optional on front-wheel-drive cars. Check your specific car’s engine label or VIN build information to distinguish them.',
    url:ford,factKey:'vehicle:2013:taurus:limited:engine'},
  {...vehicle,title:'2013 Ford Taurus Limited horsepower',question:'How much horsepower does a 2013 Ford Taurus Limited make?',
    text:'Ford rated the standard 3.5-liter Ti-VCT V6 at 288 hp. The optional 2.0-liter EcoBoost four-cylinder was rated at 240 hp on premium fuel. The Taurus SHO has a different engine and rating.',
    shortAnswer:'The standard 3.5 L Ti-VCT V6 makes 288 hp. Ford rated the optional 2.0 L EcoBoost four-cylinder at 240 hp on premium fuel.',
    url:ford,factKey:'vehicle:2013:taurus:limited:horsepower'},
  {...vehicle,title:'2013 Ford Taurus Limited fuel economy',question:'What is the fuel economy of a 2013 Ford Taurus Limited?',
    text:'The U.S. EPA estimates for the standard 3.5-liter V6 differ by drivetrain. The FWD version is rated at 19 city and 29 highway mpg. The AWD version is rated at 18 city and 26 highway mpg. The optional front-wheel-drive 2.0-liter EcoBoost is a separate configuration.',
    shortAnswer:'Ford’s 2013 brochure lists the standard 3.5 L V6 at 19 city / 29 highway mpg with FWD and 18 city / 26 highway mpg with AWD. Ford projected 22 city / 32 highway mpg for the optional FWD 2.0 L EcoBoost. These are US mpg figures.',
    url:ford,
    factKey:'vehicle:2013:taurus:limited:economy'},
];

export function addVerifiedFacts(catalog: Catalog) {
  if (catalog.db.prepare('SELECT 1 FROM checkpoints WHERE key=?').get('curated-facts-v1')) return;
  for (const fact of rows) if (!catalog.fact(fact.factKey!)) catalog.put({...fact,origin:'curated'});
  catalog.db.prepare('INSERT OR IGNORE INTO checkpoints VALUES(?,?)').run('curated-facts-v1','done');
}
