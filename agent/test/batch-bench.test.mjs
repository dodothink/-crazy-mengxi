// 合成万帖规模的归档，验证阶段一的热路径：
//   - 不再「每帖重写整份清单」（清单写入次数 == 批次数）
//   - 不再遍历全部存档（只碰批次里涉及的帖子）
// 同时记录吞吐与内存，作为迁移前的对照数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readdirSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMerger} from '../batch-merge.mjs';

const THREADS=10000, BATCHES=10, PER_BATCH=20;

function buildArchive(){
  const dir=mkdtempSync(join(tmpdir(),'mengxi-bench-'));
  mkdirSync(join(dir,'_data','threads'),{recursive:true});
  mkdirSync(join(dir,'_batches','pending'),{recursive:true});
  const threads={};
  for(let i=1;i<=THREADS;i++){
    threads[String(i)]={revision:1,seq:i,mdFile:`2026-01-01 t${i} 帖.md`,mdSha256:'a'.repeat(64),
      jsonFile:`threads/${i}.json`,jsonSha256:'b'.repeat(64),capturedAt:'2026-01-01T00:00:00Z',
      writtenAt:'2026-01-01T00:00:00Z',floorCount:5,maxFloor:5,replies:4,complete:true,lastFull:null,lastFailure:null};
  }
  writeFileSync(join(dir,'_data','manifest.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
    sourceId:'bench',seq:THREADS,generation:1,coverage:'full',threads,
    journal:{files:[{name:'000001.jsonl',firstSeq:1,lastSeq:THREADS}],firstSeq:1},
    updatedAt:'2026-01-01T00:00:00Z'}));
  return dir;
}

function batchesFor(){
  const out=[];
  for(let b=0;b<BATCHES;b++){
    const threads=[];
    for(let j=0;j<PER_BATCH;j++){
      const tid=String(1+b*PER_BATCH+j);
      threads.push({tid,fid:'152',title:'帖'+tid,url:'https://bbs.my0511.com/f152b-t'+tid+'z',
        floors:[{floor:6,text:'新楼 '+tid},{floor:7,text:'再一楼 '+tid}]});
    }
    out.push({batchId:'bench-'+b,sourceId:'bench',createdAt:1000+b,threads});
  }
  return out;
}

test('10k archive: manifest is written once per batch, not per thread',async()=>{
  const dir=buildArchive();
  try{
    const sizeBytes=statSync(join(dir,'_data','manifest.json')).size;
    const m=createMerger(dir,{sourceId:'bench'});
    const batches=batchesFor();

    const rss0=process.memoryUsage().rss;
    const t0=process.hrtime.bigint();
    for(const b of batches)await m.applyBatch(b);
    const ms=Number(process.hrtime.bigint()-t0)/1e6;
    const rss1=process.memoryUsage().rss;

    const s=m.stats();
    const threadFiles=readdirSync(join(dir,'_data','threads')).length;
    const perThreadCost=ms/(BATCHES*PER_BATCH);

    console.log(`  归档规模: ${THREADS} 帖 / 清单 ${(sizeBytes/1048576).toFixed(1)} MiB`);
    console.log(`  处理: ${BATCHES} 批 × ${PER_BATCH} 帖 = ${BATCHES*PER_BATCH} 帖，${ms.toFixed(0)} ms`);
    console.log(`  单帖均耗: ${perThreadCost.toFixed(2)} ms | 清单写入: ${s.manifestWrites} 次`);
    console.log(`  内存增量: ${((rss1-rss0)/1048576).toFixed(1)} MiB`);

    assert.equal(s.manifestWrites,BATCHES,'清单必须每批只写一次');
    assert.equal(s.batches,BATCHES);
    assert.equal(threadFiles,BATCHES*PER_BATCH,'只应写入批次涉及的帖子，不遍历全部');
    assert.equal(s.floorsFresh,BATCHES*PER_BATCH*2,'新楼层数应与批次一致');
    assert.ok(perThreadCost<200,`单帖耗时应远小于整库重写（实测 ${perThreadCost.toFixed(1)} ms）`);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('baseline: rewriting the whole manifest per thread costs far more',async()=>{
  // 对照：旧写法＝每帖读一次清单、改、整份写回
  const dir=buildArchive();
  try{
    const manifestPath=join(dir,'_data','manifest.json');
    const {readFileSync,writeFileSync}=await import('node:fs');
    const N=20;
    const t0=process.hrtime.bigint();
    for(let i=0;i<N;i++){
      const raw=readFileSync(manifestPath,'utf8');
      const m=JSON.parse(raw);
      m.seq++;
      m.threads['x'+i]={revision:1,seq:m.seq};
      writeFileSync(manifestPath,JSON.stringify(m));
    }
    const oldMs=Number(process.hrtime.bigint()-t0)/1e6;
    const oldPerThread=oldMs/N;
    console.log(`  旧写法单帖均耗: ${oldPerThread.toFixed(1)} ms（整份读改写）`);
    assert.ok(oldPerThread>1,'旧写法单帖应当明显更贵');
  }finally{rmSync(dir,{recursive:true,force:true});}
});
