import {mkdir,copyFile,readFile,writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
for (const file of ['src/host.mjs','src/client.js']) {
  const r=spawnSync(process.execPath,['--check',file],{stdio:'inherit'});
  if(r.status!==0)process.exit(r.status??1);
}
await mkdir('lib',{recursive:true});await mkdir('client',{recursive:true});
await copyFile('src/host.mjs','lib/host.mjs');
const source=(await readFile('src/client.js','utf8')).replace(/^export (?=(?:const|function)\b)/gm,'');
if (/^\s*(?:import|export)\b/m.test(source)) throw new Error('Unsupported client module syntax');
const bundle="window.__ModuleLoader__.load({id:'dsh-chat-surface',factory(require){\n"+source+"\nreturn {inject,apply};\n}});\n";
await writeFile('client/index.js',bundle);
