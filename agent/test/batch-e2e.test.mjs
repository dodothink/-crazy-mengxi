// 端到端：扩展侧 BatchWriter 产出批次 → 落盘 → Agent 消费。
// 覆盖：重启、重复投递、故障恢复、旧档兼容、积压上限。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,readFileSync,writeFileSync,existsSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';
import {createMerger} from '../batch-merge.mjs';

const EXT=new URL('../../extension/addons/batch-writer.js',import.meta.url);

function ctx(){
  const c=vm.createContext({console,Date,Math,String,Error});
  vm.runInContext(readFileSync(EXT,'utf8'),c);
  return c;
}
function archive(legacy=false){
  const dir=mkdtempSync(join(tmpdir(),'mengxi-e2e-'));
  mkdirSync(join(dir,'_batches','pending'),{recursive:true});
  if(legacy){
    mkdirSync(join(dir,'_data','threads'),{recursive:true});
    writeFileSync(join(dir,'_data','manifest.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
      sourceId:'edge',seq:900,generation:2,coverage:'full',threads:{},journal:{files:[],firstSeq:0},updatedAt:'2026-01-01T00:00:00Z'}));
    writeFileSync(join(dir,'_data','threads','42.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
      tid:'42',fid:'152',title:'旧帖',url:'',revision:3,capturedAt:'2026-01-01T00:00:00Z',writtenAt:'2026-01-01T00:00:00Z',
      floorCount:1,floors:[{floor:1,text:'旧楼'}]}));
  }
  return dir;
}
// 模拟扩展：攒批并写入 pending
function drop(w,thread){
  const b=w.add(thread);
  if(!b)return null;
  const p=w._dir||null;
  return b;
}
function writeBatch(dir,b){
  writeFileSync(join(dir,'_batches','pending',b.batchId+'.json'),JSON.stringify(b));
  return join(dir,'_batches','pending',b.batchId+'.json');
}
const th=(tid,floor,text)=>({tid:String(tid),fid:'152',title:'帖'+tid,url:'',floors:[{floor,text}],complete:true});

test('extension batches are consumed by the agent end to end',async()=>{
  const dir=archive();
  try{
    const c=ctx();
    const w=c.BatchWriter.create({sourceId:'edge',batchSize:2});
    assert.equal(w.add(th(1,1,'甲')),null,'未满一批不产出');
    writeBatch(dir,w.add(th(2,1,'乙')));   // 第 2 条触发 flush → 返回整批
    const m=createMerger(dir,{sourceId:'agent'});
    const r=await m.drain();
    assert.equal(r.processed,1);
    const rec1=JSON.parse(readFileSync(join(dir,'_data','threads','1.json'),'utf8'));
    assert.equal(rec1.floors[0].text,'甲');
    assert.equal(await m.backlog(),0);
    assert.equal(readdirSync(join(dir,'_batches','done')).length,1);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('duplicate delivery of the same batch file is absorbed',async()=>{
  const dir=archive();
  try{
    const m=createMerger(dir,{sourceId:'agent'});
    const b={batchId:'dup-1',sourceId:'edge',createdAt:1,threads:[th(1,2,'新楼')]};
    const path=writeBatch(dir,b);
    await m.drain();
    const seqAfter=(await m._loadManifest()).seq;
    writeFileSync(path,JSON.stringify(b));      // 同一批次再次投递
    const r2=await m.drain();
    assert.equal(r2.results[0].skipped,true,'重复投递必须被识别');
    const rec=JSON.parse(readFileSync(join(dir,'_data','threads','1.json'),'utf8'));
    assert.equal(rec.floors.length,1,'不能重复加楼层');
    assert.equal((await m._loadManifest()).seq,seqAfter,'序号不能前进');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('malformed batch is quarantined, good batches still flow, retry succeeds',async()=>{
  const dir=archive();
  try{
    const m=createMerger(dir,{sourceId:'agent'});
    const bad=join(dir,'_batches','pending','bad.json');
    writeFileSync(bad,'{"batchId":"bad","threads":');
    writeBatch(dir,{batchId:'ok-1',createdAt:2,threads:[th(5,1,'好')]});
    const r=await m.drain();
    assert.equal(r.processed,1,'好批次不受坏批次影响');
    assert.ok(existsSync(bad),'坏批次留队待人工处理');
    assert.equal(await m.backlog(),1);

    writeFileSync(bad,JSON.stringify({batchId:'bad',createdAt:1,threads:[th(6,1,'修复后')]}));
    const r2=await m.drain();
    assert.equal(r2.processed,1);
    assert.equal(await m.backlog(),0);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('offline backlog accumulates then drains in order after restart',async()=>{
  const dir=archive();
  try{
    for(let i=1;i<=30;i++)writeBatch(dir,{batchId:'b'+String(i).padStart(3,'0'),createdAt:i,threads:[th(i,1,'楼'+i)]});
    assert.equal(await createMerger(dir,{sourceId:'agent'}).backlog(),30);

    const first=createMerger(dir,{sourceId:'agent'});
    await first.drain({limit:10});                 // 只消费 10 批就「重启」
    const second=createMerger(dir,{sourceId:'agent'});
    await second.drain();
    assert.equal(await second.backlog(),0);
    const manifest=await second._loadManifest();
    const tids=Object.keys(manifest.threads).sort((a,b)=>a-b);
    assert.equal(tids.length,30,'30 批全部合并');
    assert.equal(manifest.threads['1'].seq<manifest.threads['30'].seq,true,'按 createdAt 顺序消费');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('legacy archive survives the switch to batch ingest',async()=>{
  const dir=archive(true);
  try{
    const m=createMerger(dir,{sourceId:'agent'});
    writeBatch(dir,{batchId:'sw-1',createdAt:1,threads:[th(42,2,'切换后的新楼'),th(99,1,'新帖')]});
    await m.drain();
    const rec42=JSON.parse(readFileSync(join(dir,'_data','threads','42.json'),'utf8'));
    assert.equal(rec42.revision,4,'旧帖版本号续上');
    assert.deepEqual(rec42.floors.map(f=>f.floor),[1,2],'旧楼层保留');
    const manifest=await m._loadManifest();
    assert.equal(manifest.generation,2,'代数保留');
    assert.ok(manifest.seq>900,'序号接在旧清单之后');
    assert.ok(manifest.threads['99'],'新帖正常入档');
  }finally{rmSync(dir,{recursive:true,force:true});}
});
