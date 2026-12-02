import {mkdir,copyFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
for (const file of ['src/host.mjs','src/client.js']) {
  const r=spawnSync(process.execPath,['--check',file],{stdio:'inherit'});
  if(r.status!==0)process.exit(r.status??1);
}
await mkdir('lib',{recursive:true});await mkdir('client',{recursive:true});
await copyFile('src/host.mjs','lib/host.mjs');await copyFile('src/client.js','client/index.js');
