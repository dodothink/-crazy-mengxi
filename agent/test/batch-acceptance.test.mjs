// 独立验收 P1–P13 的回归集合（对应 /tmp/rv-batch-*/probe2 的复现脚本）
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,existsSync,readdirSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMerger,acquireWriter,validateBatch} from '../batch-merge.mjs';

const fresh=()=>{const d=mkdtempSync(join(tmpdir(),'acc-'));mkdirSync(join(d,'_batches','pending'),{recursive:true});return d;};
const T=(tid,floors,extra={})=>({tid:String(tid),fid:'152',title:'t'+tid,url:'',floors,...extra});
const put=(dir,b)=>writeFileSync(join(dir,'_batches','pending',b.batchId+'.json'),JSON.stringify(b));

test('P1/P13 crash after journal, before manifest: replay keeps seq unique',async()=>{
  const dir=fresh();
  try{
    mkdirSync(join(dir,'_data','journal'),{recursive:true});
    mkdirSync(join(dir,'_data','threads'),{recursive:true});
    writeFileSync(join(dir,'_data','manifest.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
      sourceId:'src',seq:0,generation:1,coverage:'full',threads:{},journal:{files:[],firstSeq:0},updatedAt:'x'}));
    put(dir,{batchId:'b1',createdAt:1,threads:[T(1,[{floor:1,text:'甲'}]),T(2,[{floor:1,text:'乙'}])]});
    chmodSync(join(dir,'_data'),0o555);                       // 只让清单写入失败
    const m1=createMerger(dir,{sourceId:'src'});
    const r1=await m1.drain();
    chmodSync(join(dir,'_data'),0o755);
    assert.equal(r1.processed,0,'清单写不进去时不能算消费成功');

    const m2=createMerger(dir,{sourceId:'src'});              // 重启
    await m2.drain();
    const lines=readFileSync(join(dir,'_data','journal','000001.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    const seqs=lines.map(l=>l.seq);
    assert.equal(new Set(seqs).size,seqs.length,'journal 不能出现重号');
    const man=JSON.parse(readFileSync(join(dir,'_data','manifest.json'),'utf8'));
    assert.equal(man.seq,Math.max(...seqs),'清单序号要对上 journal');
    assert.equal(JSON.parse(readFileSync(join(dir,'_data','threads','1.json'),'utf8')).revision,1,'重放不能涨版本号');
    assert.ok(man.threads['1'],'崩溃后落盘的帖子要补回索引');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('P2 drain is not reentrant',async()=>{
  const dir=fresh();
  try{
    const threads=Array.from({length:40},(_,i)=>T(i+1,[{floor:1,text:'x'+i}]));
    put(dir,{batchId:'b1',createdAt:1,threads});
    const m=createMerger(dir,{sourceId:'src'});
    const [a,b]=await Promise.all([m.drain(),m.drain()]);
    assert.equal([a,b].filter(r=>r.busy).length,1,'重叠的第二次 drain 必须立刻返回 busy');
    const lines=readFileSync(join(dir,'_data','journal','000001.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(lines.length,40,'每帖只记一行');
    assert.equal(new Set(lines.map(l=>l.seq)).size,40);
    assert.equal(JSON.parse(readFileSync(join(dir,'_data','threads','1.json'),'utf8')).revision,1);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('P3 late old batch must not overwrite newer text',async()=>{
  const dir=fresh();
  try{
    const m=createMerger(dir,{sourceId:'src'});
    await m.applyBatch({batchId:'new',createdAt:2000,threads:[T(1,[{floor:1,text:'新正文',capturedAt:2000}])]});
    await m.applyBatch({batchId:'old',createdAt:1000,threads:[T(1,[{floor:1,text:'旧正文',capturedAt:1000}])]});
    const rec=JSON.parse(readFileSync(join(dir,'_data','threads','1.json'),'utf8'));
    assert.equal(rec.floors[0].text,'新正文');
    assert.equal((rec.floors[0].history||[]).length,0,'旧正文不能顶掉新正��进 history');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('P4 tid traversal and bad input are rejected without writing',async()=>{
  const dir=fresh();
  try{
    const m=createMerger(dir,{sourceId:'src'});
    const r=await m.applyBatch({batchId:'evil',createdAt:1,threads:[T('../../pwned',[{floor:1,text:'x'}])]});
    assert.equal(r.rejected,true);
    assert.equal(existsSync(join(dir,'..','pwned.json')),false);
    assert.throws(()=>validateBatch({batchId:'../x',threads:[]}),/批次号非法/);
    assert.throws(()=>validateBatch({batchId:'ok',threads:[{tid:'1',floors:[{floor:'x',text:''}]}]}),/楼层号非法/);
    assert.throws(()=>validateBatch({batchId:'ok',threads:[{tid:'1',floors:'x'}]}),/楼层不是数组/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('P6 corrupt thread JSON is not silently overwritten',async()=>{
  const dir=fresh();
  try{
    mkdirSync(join(dir,'_data','threads'),{recursive:true});
    writeFileSync(join(dir,'_data','manifest.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
      sourceId:'src',seq:5,generation:1,coverage:'full',threads:{},journal:{files:[],firstSeq:0},updatedAt:'x'}));
    writeFileSync(join(dir,'_data','threads','1.json'),'{"format":"my0511-archive-data","floors":[{"floor":1,"text":"半');
    put(dir,{batchId:'b1',createdAt:1,threads:[T(1,[{floor:2,text:'新楼'}])]});
    const m=createMerger(dir,{sourceId:'src'});
    const r=await m.drain();
    assert.equal(r.processed,0,'读不了的帖子必须留队');
    assert.equal(await m.backlog(),1);
    assert.match(r.results[0].error,/JSON 解析失败/);
    assert.ok(readFileSync(join(dir,'_data','threads','1.json'),'utf8').endsWith('"半'),'坏文件不能被覆盖');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('P7 corrupt manifest is never replaced by a fresh one',async()=>{
  const dir=fresh();
  try{
    mkdirSync(join(dir,'_data','threads'),{recursive:true});
    writeFileSync(join(dir,'_data','manifest.json'),'{"format":"my0511-archive-data","seq":');
    for(let i=1;i<=30;i++)writeFileSync(join(dir,'_data','threads',i+'.json'),'{}');
    put(dir,{batchId:'b1',createdAt:1,threads:[T(1,[{floor:1,text:'x'}])]});
    const m=createMerger(dir,{sourceId:'src'});
    const r=await m.drain();
    assert.equal(r.processed,0);
    assert.match(r.results[0].error,/清单|JSON/);
    assert.equal(readFileSync(join(dir,'_data','manifest.json'),'utf8'),'{"format":"my0511-archive-data","seq":','坏清单保持原样');
    // 清单缺失但已有帖子：同样拒绝重建
    const dir2=fresh();
    mkdirSync(join(dir2,'_data','threads'),{recursive:true});
    writeFileSync(join(dir2,'_data','threads','1.json'),'{}');
    await assert.rejects(()=>createMerger(dir2,{sourceId:'src'}).applyBatch({batchId:'b9',createdAt:1,threads:[T(1,[{floor:1,text:'x'}])]}),/拒绝重建索引/);
    assert.equal(existsSync(join(dir2,'_data','manifest.json')),false,'不能凭空新建清单');
    rmSync(dir2,{recursive:true,force:true});
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('P5 ack window survives restarts (append-only log)',async()=>{
  const dir=fresh();
  try{
    const m=createMerger(dir,{sourceId:'src'});
    await m.applyBatch({batchId:'b1',createdAt:1,threads:[T(1,[{floor:1,text:'x'}])]});
    const m2=createMerger(dir,{sourceId:'src'});
    const r=await m2.applyBatch({batchId:'b1',createdAt:1,threads:[T(1,[{floor:1,text:'x'}])]});
    assert.equal(r.skipped,true);
    assert.ok(readFileSync(join(dir,'_batches','acked.log'),'utf8').includes('b1'));
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('P10 second writer is refused while a lease is held',async()=>{
  const dir=fresh();
  try{
    const a=await acquireWriter(dir,{owner:'agent-batch'});
    await assert.rejects(()=>acquireWriter(dir,{owner:'extension'}),/拒绝成为第二个写入方|已被/);
    await a.release();
    const c=await acquireWriter(dir,{owner:'extension'});   // 释放后可以换手
    await c.release();
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('source/coverage and rotation',async()=>{
  const dir=fresh();
  try{
    const m=createMerger(dir,{sourceId:'src'});
    await m.applyBatch({batchId:'b1',sourceId:'edge',createdAt:1,threads:[T(1,[{floor:1,text:'x'}],{complete:true})]});
    const man=await m._loadManifest();
    assert.equal(man.sourceId,'src','既有 source 不被覆盖');
    await m.drain({rate:{maxBatches:100}});
    const r=await m.rotate({days:0});
    assert.ok(r.removed>=0);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
