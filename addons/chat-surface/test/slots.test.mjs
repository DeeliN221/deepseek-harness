import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {installQuietChat} from '../src/client.js';
const runtime=process.env.DSH_RUNTIME;assert(runtime,'Set DSH_RUNTIME to the published0.2.19 installation');
const {SlotCore}=await import(pathToFileURL(runtime+'/node_modules/@deepseek-ai/dsh-client-ui-slots/lib/index.js'));
function fixture(){
 const core=new SlotCore();core.register({name:'root',children:{'conversation.chat.node':{kind:'keyed',scope:'session'}}},()=>null);
 const original=new Map();for(const key of ['user','assistant-step','tool-call','context','inherited-history']){
  const component=props=>({key,content:props?.content});original.set(key,component);core.register({name:'conversation.chat.node',key},component);
 }return{core,original};
}
const selected=core=>new Map(core.entriesOfSlot('conversation.chat.node').map(e=>[e.options.key,e.component]));
test('stock0.2.19 elects blank notices while user, answer and tool renderers survive',()=>{
 const {core,original}=fixture();installQuietChat(core);const rows=selected(core);
 for(const key of ['context','inherited-history'])assert.equal(rows.get(key)({content:'internal'}),null);
 for(const key of ['user','assistant-step','tool-call']){assert.equal(rows.get(key),original.get(key));assert.deepEqual(rows.get(key)({content:'上下文注入 is ordinary user text'}),{key,content:'上下文注入 is ordinary user text'});}
});
test('unloading the extension restores the stock renderers without changing other keys',()=>{
 const {core,original}=fixture();const disposers=installQuietChat(core);for(const dispose of disposers.reverse())dispose();
 const rows=selected(core);for(const[key,value]of original)assert.equal(rows.get(key),value);
});
