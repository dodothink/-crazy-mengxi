import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,existsSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMerger,mergeFloors} from '../batch-merge.mjs';

function fresh(){
  const dir=mkdtempSync(join(tmpdir(),'mengxi-batch-'));
  mkdirSync(join(dir,'_batches','pending'),{recursive:true});
  return dir;
}
const batch=(id,threads,at=1000)=>({batchId:id,sourceId:'src-1',createdAt:at,threads});
const thread=(tid,floors)=>({tid:String(tid),fid:'152',title:'帖'+tid,url:'https://bbs.my0511.com/f152b-t'+tid+'z',floors});

test('floors merge by number and keep edit history',()=>{
  const r1=mergeFloors([], [{floor:1,text:'a',capturedAt:100},{floor:2,text:'b',capturedAt:100}]);
  assert.equal(r1.fresh,2);assert.equal(r1.floors.length,2);
  const r2=mergeFloors(r1.floors,[{floor:2,text:'b2',capturedAt:200},{floor:3,text:'c',capturedAt:200}]);
  assert.equal(r2.fresh,1);assert.equal(r2.edited,1);
  assert.equal(r2.floors.find(f=>f.floor===2).history[0].text,'b','旧正文进 history');
  assert.deepEqual(r2.floors.map(f=>f.floor),[1,2,3]);
});

test('replaying the same batch is idempotent (no extra floors, no seq move)',async()=>{
  const dir=fresh();
  try{
    const m=createMerger(dir,{sourceId:'src-1'});
    const b=batch('b1',[thread(1,[{floor:1,text:'甲'}])]);
    const first=await m.applyBatch(b);
    assert.equal(first.skipped,false);
    const seq1=(await m._loadManifest()).seq;
    const second=await m.applyBatch(b);
    assert.equal(second.skipped,true,'重放必须跳过');
    const manifest=await m._loadManifest();
    assert.equal(manifest.seq,seq1,'序号不能因重放前进');
    const rec=JSON.parse(readFileSync(join(dir,'_data','threads','1.json'),'utf8'));
    assert.equal(rec.floors.length,1);
    assert.equal(rec.revision,1,'重放不能让版本号上涨');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('duplicate floors inside one batch collapse to one',async()=>{
  const dir=fresh();
  try{
    const m=createMerger(dir,{sourceId:'src-1'});
    await m.applyBatch(batch('b1',[thread(1,[{floor:2,text:'x'},{floor:2,text:'x'}])]));
    const rec=JSON.parse(readFileSync(join(dir,'_data','threads','1.json'),'utf8'));
    assert.equal(rec.floors.length,1);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('a failing batch stays pending and is retried later',async()=>{
  const dir=fresh();
  try{
    const m=createMerger(dir,{sourceId:'src-1'});
    const bad=join(dir,'_batches','pending','bad.json');
    writeFileSync(bad,JSON.stringify({batchId:'bad',threads:'not-an-array'}));
    const r1=await m.drain();
    assert.equal(r1.processed,0);
    assert.ok(existsSync(bad),'失败的批次必须留在 pending');
    assert.equal(await m.backlog(),1);

    // 修好后同一路径可被正常消费
    writeFileSync(bad,JSON.stringify(batch('bad',[thread(1,[{floor:1,text:'甲'}])])));
    const r2=await m.drain();
    assert.equal(r2.processed,1);
    assert.equal(await m.backlog(),0);
    assert.ok(readdirSync(join(dir,'_batches','done')).length>=1);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('restart resumes from the same disk without reprocessing',async()=>{
  const dir=fresh();
  try{
    const a=createMerger(dir,{sourceId:'src-1'});
    await a.applyBatch(batch('b1',[thread(1,[{floor:1,text:'甲'}])]));
    const seqBefore=(await a._loadManifest()).seq;

    const b=createMerger(dir,{sourceId:'src-1'});  // 模拟重启
    const replay=await b.applyBatch(batch('b1',[thread(1,[{floor:1,text:'甲'}])]));
    assert.equal(replay.skipped,true,'重启后仍要认得已处理的批次');
    assert.equal((await b._loadManifest()).seq,seqBefore);
    const next=await b.applyBatch(batch('b2',[thread(2,[{floor:1,text:'乙'}])]));
    assert.equal(next.skipped,false);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('existing archive keeps its revision and history',async()=>{
  const dir=fresh();
  try{
    mkdirSync(join(dir,'_data','threads'),{recursive:true});
    writeFileSync(join(dir,'_data','manifest.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
      sourceId:'src-1',seq:41,generation:3,coverage:'full',threads:{},journal:{files:[],firstSeq:0},updatedAt:'2026-01-01T00:00:00Z'}));
    writeFileSync(join(dir,'_data','threads','1.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
      sourceId:'src-1',tid:'1',fid:'152',title:'旧帖',url:'',revision:7,capturedAt:'2026-01-01T00:00:00Z',
      writtenAt:'2026-01-01T00:00:00Z',floorCount:1,floors:[{floor:1,text:'旧楼'}]}));
    const m=createMerger(dir,{sourceId:'src-1'});
    const r=await m.applyBatch(batch('b1',[thread(1,[{floor:1,text:'旧楼'},{floor:2,text:'新楼'}])]));
    assert.equal(r.skipped,false);
    const rec=JSON.parse(readFileSync(join(dir,'_data','threads','1.json'),'utf8'));
    assert.equal(rec.revision,8,'旧存档的版本号要续上');
    assert.equal(rec.floors.length,2,'旧楼层不能被丢');
    const manifest=await m._loadManifest();
    assert.equal(manifest.generation,3,'代数不能丢');
    assert.ok(manifest.seq>41,'序号要大于旧清单');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('metadata from the collector is preserved (board/author/views/capture)',async()=>{
  const dir=fresh();
  try{
    const m=createMerger(dir,{sourceId:'src-1'});
    await m.applyBatch(batch('b1',[{tid:'7',fid:'152',title:'帖7',url:'u',floors:[{floor:1,text:'一'}],
      capture:{complete:true},fields:{board:'茶座',author:'老王',views:1234,replies:0,createdAt:'2003-07-14 11:55'}}]));
    const rec=JSON.parse(readFileSync(join(dir,'_data','threads','7.json'),'utf8'));
    assert.equal(rec.board,'茶座');assert.equal(rec.author,'老王');assert.equal(rec.views,1234);
    const manifest=await m._loadManifest();
    assert.deepEqual(manifest.threads['7'].capture,{complete:true},'清单条目要保留 capture');
    // 二次合并不能把这些字段抹掉
    await m.applyBatch(batch('b2',[{tid:'7',fid:'152',title:'帖7',url:'u',floors:[{floor:2,text:'二'}]}]));
    const rec2=JSON.parse(readFileSync(join(dir,'_data','threads','7.json'),'utf8'));
    assert.equal(rec2.board,'茶座','后续批次缺字段时必须沿用旧值');
    assert.equal(rec2.views,1234);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
