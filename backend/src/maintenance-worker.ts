import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { Catalog } from './catalog.js';
import { transaction } from './infra.js';

const {directory,action}=workerData as {directory:string;action:string};
const catalog=new Catalog(directory);
const post=(message:string)=>parentPort?.postMessage(message);
try {
  if(action==='verify' || action==='verify-full') {
    const dbs=[catalog.db,new DatabaseSync(join(directory,'profile.sqlite'),{readOnly:true,timeout:5000})];
    if(action==='verify-full') dbs.push(new DatabaseSync(join(directory,'knowledge.sqlite'),{readOnly:true,timeout:5000}));
    for(const db of dbs) {
      const result=db.prepare('PRAGMA quick_check(1)').get();
      if(!result || Object.values(result)[0]!=='ok') throw new Error('SQLite reported an integrity error.');
    }
    catalog.db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?)').run('health',JSON.stringify({status:'Passed',at:Date.now(),full:action==='verify-full'}));
    post('SQLite integrity check passed.');
  } else if(action==='rebuild') {
    transaction(catalog.db,()=>{
      catalog.db.exec('DELETE FROM section_fts');
      const batch=catalog.db.prepare(`SELECT p.rid,p.hash,p.heading,e.title,
        (SELECT group_concat(phrase,' ') FROM aliases WHERE entry=e.id) AS aliases
        FROM sections p JOIN entries e ON e.id=p.entry WHERE p.rid>? ORDER BY p.rid LIMIT 500`);
      const insert=catalog.db.prepare('INSERT INTO section_fts(rowid,title,body) VALUES(?,?,?)');
      let cursor=0;
      while(true) {
        const rows=batch.all(cursor);
        if(!rows.length) break;
        for(const row of rows) insert.run(row.rid,`${row.title} ${row.aliases??''} ${row.heading}`,catalog.read(String(row.hash)));
        cursor=Number(rows.at(-1)!.rid);
      }
      catalog.advance();
    });
    post('Managed full-text index rebuilt.');
  } else {
    catalog.maintenance();
    post('Optimized the managed index and removed unreferenced content and vectors.');
  }
} finally {catalog.db.close();}
