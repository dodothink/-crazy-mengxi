// 批次号：同一投递重试沿用 ID；同楼层正文改动必须生成新 ID。
// 走装配产物里的 background.js（真实入口）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';

let dist,tmp=null;
const read=(p)=>readFileSync(join(dist,p),'utf8');

function loadId(){
  const src=read('background.js');
  const fn=/function canonicalBatchContent\(entry\) \{[\s\S]*?\n\}/.exec(src);
  const id=/async function threadBatchId\(entry\) \{[\s\S]*?\n\}/.exec(src);
  assert.ok(fn&&id,'background 里应有规范的批次号函数');
  const sandbox={crypto:globalThis.crypto,TextEncoder,TextDecoder,JSON,Object,Array,Number,String,Uint8Array};
  sandbox.self=sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fn[0]+'\n'+id[0]+'\n;this.__id=threadBatchId;',sandbox);
  return sandbox.__id;
}
const entry=(floors,extra={})=>({tid:'1',fid:'152',title:'帖1',url:'https://bbs.my0511.com/f152b-t1z',
  floors,mdFile:null,mdSha256:null,capturedAt:null,complete:true,
  fields:{board:'茶座',author:'甲',views:10},...extra});

test.before(async()=>{
  if(process.env.MENGXI_DIST){dist=join(process.env.MENGXI_DIST,'extension');return;}
  try{
    const {assemble}=await import('../scripts/assemble.mjs');
    tmp=mkdtempSync(join(tmpdir(),'bid-'));await assemble(tmp);dist=join(tmp,'extension');
  }catch(e){dist=existsSync('dist/extension/background.js')?'dist/extension':null;}
});
test.after(()=>{if(tmp)rmSync(tmp,{recursive:true,force:true});});

test('same delivery retried keeps the same id (no clock, no random)',async(t)=>{
  if(!dist)return t.skip('没有装配产物');
  const id=loadId();
  const e=entry([{floor:1,text:'甲'},{floor:2,text:'乙'}]);
  assert.equal(await id(e),await id(JSON.parse(JSON.stringify(e))));
  assert.equal(await id({...e,capturedAt:'2026-12-02 10:00'}),await id(e),'capturedAt 不影响 ID');
});

test('same floor count and max floor but edited body yields a new id',async(t)=>{
  if(!dist)return t.skip('没有装配产物');
  const id=loadId();
  const a=await id(entry([{floor:1,text:'改前'},{floor:2,text:'乙'}]));
  const b=await id(entry([{floor:1,text:'改后'},{floor:2,text:'乙'}]));
  const c=await id(entry([{floor:1,text:'改前'},{floor:2,text:'乙'}]));
  assert.notEqual(a,b,'正文不同必须是不同批次（这正是 b1fd1fxg 的坑）');
  assert.equal(a,c,'正文一致仍是同一批');
});

test('history and archive-affecting fields participate in the id',async(t)=>{
  if(!dist)return t.skip('没有装配产物');
  const id=loadId();
  const base=entry([{floor:1,text:'甲'}]);
  assert.notEqual(await id(base),await id({...base,title:'帖1改'}),'标题影响归档');
  assert.notEqual(await id(base),await id({...base,url:'https://bbs.my0511.com/f152b-t1z?x=1'}));
  assert.notEqual(await id(base),await id(entry([{floor:1,text:'甲',history:[{text:'旧甲'}]}])),'历史影响归档');
  assert.notEqual(await id(base),await id({...base,fields:{...base.fields,views:11}}));
});

test('completeness change with identical body yields a new id', async (t) => {
  if (!dist) return t.skip('没有装配产物');
  const id = loadId();
  const inc = entry([{ floor: 1, text: '甲' }], { complete: false, capture: { known: true } });
  const full = entry([{ floor: 1, text: '甲' }], { complete: true, capture: { known: true } });
  assert.notEqual(await id(inc), await id(full), '增量→完整必须重新入档，不能被当重投跳过');
  const capA = entry([{ floor: 1, text: '甲' }], { capture: { known: true } });
  const capB = entry([{ floor: 1, text: '甲' }], { capture: { known: true, floorSeqs: { 1: 9 } } });
  assert.notEqual(await id(capA), await id(capB), 'capture 决定持久化内容，必须参与身份');
});
