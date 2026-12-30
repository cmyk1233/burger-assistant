import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { link, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { mib } from './infra.js';

export type LibraryManifest={bytes:number;compressedBytes?:number;sha256:string;collections:Record<string,number>};
export const partSize=1792*mib;
export const partName=(index:number)=>`burger-knowledge.zst.part${String(index+1).padStart(2,'0')}`;

export async function releaseManifest() {
  const file=resolve(process.argv[1],'../../knowledge/release-library.json');
  const manifest=JSON.parse(await readFile(file,'utf8')) as LibraryManifest;
  if(!Number.isSafeInteger(manifest.bytes)||manifest.bytes<=0||!/^[0-9a-f]{64}$/.test(manifest.sha256))
    throw new Error('The release library manifest is invalid.');
  return manifest;
}

export async function installLibrary(source:string|Readable,directory:string,pack:LibraryManifest,signal:AbortSignal,
  progress:(bytes:number)=>void) {
  const target=join(directory,'knowledge.sqlite');
  if(existsSync(target)) throw new Error('The destination already has a knowledge library. Choose an empty data location to install another copy.');
  const partial=target+'.release-part';
  // Remove the previous incomplete output. This staged file is never opened by SQLite.
  await rm(partial,{force:true});
  const hash=createHash('sha256');
  let written=0,reported=0;
  const verify=new Transform({transform(buffer:Buffer,_encoding,callback){
    written+=buffer.length;
    if(written>pack.bytes){callback(new Error('The expanded library exceeds its expected size.'));return;}
    hash.update(buffer);
    if(written-reported>=32*mib){progress(written);reported=written;}
    callback(null,buffer);
  }});
  try {
    await pipeline(typeof source==='string'?createReadStream(source):source,createZstdDecompress(),verify,createWriteStream(partial,{flags:'wx'}),{signal});
    if(written!==pack.bytes||hash.digest('hex')!==pack.sha256)throw new Error('Library verification failed. Check that the download finished.');
    const db=new DatabaseSync(partial,{readOnly:true});
    try{db.prepare('SELECT id FROM documents LIMIT 1').get();}finally{db.close();}
    signal.throwIfAborted();
    await link(partial,target);
    progress(written);
  } finally {await rm(partial,{force:true});}
}
