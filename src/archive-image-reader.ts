import type {DatabaseSync} from 'node:sqlite';
import {createArchiveCompat} from './harness-workflow/archive-compat.ts';
import {readCanonicalArtifact,readVerifiedArtifactFile} from './harness-workflow/artifact-read.ts';

/** The legacy URL resolves through the existing canonical identity. A present
 * typed descriptor is authoritative; a failed content read never uses old raw. */
export function readArchiveImage(db:DatabaseSync,archive:string,name:string) {
  const image=createArchiveCompat(db).image(archive,name),info=readCanonicalArtifact(db,image.artifact,false);
  if(info.availability==='retained'){
    const result=readCanonicalArtifact(db,image.artifact,true);
    if(!('content' in result)||!Buffer.isBuffer(result.content)||result.bytes!==image.bytes||result.sha256!==image.sha256)throw Error('Archive image logical identity differs');
    return {...image,content:result.content};
  }
  return {...image,content:readVerifiedArtifactFile(image.path,image.sha256,image.bytes,40*1024*1024)};
}
