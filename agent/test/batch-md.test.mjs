// 入队早于 Markdown 写入：核对悬空引用与校验值；正文编辑要保留更新和历史。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMerger} from '../batch-merge.mjs';

const fresh=()=>{const d=mkdtempSync(join(tmpdir(),'md-'));mkdirSync(join(d,'_batches','pending'),{recursive:true});return d;};
const T=(tid,floors,extra={})=>({tid:String(tid),fid:'152',title:'帖'+tid,url:`https://bbs.my0511.com/f152b-t${tid}z`,floors,...extra});

test('edited body after consumption keeps the update and preserves history',async()=>{
  const d=fresh();
  try{
    const m=createMerger(d,{sourceId:'src'});
    await m.applyBatch({batchId:'v1',createdAt:1,threads:[T(1,[{floor:1,text:'第一版',capturedAt:1000}])]});
    await m.applyBatch({batchId:'v2',createdAt:2,threads:[T(1,[{floor:1,text:'第二版',capturedAt:2000},{floor:2,text:'新楼',capturedAt:2000}])]});
    const rec=JSON.parse(readFileSync(join(d,'_data','threads','1.json'),'utf8'));
    assert.equal(rec.floors[0].text,'第二版','编辑后的正文要生效');
    assert.equal(rec.floors[0].history.at(-1).text,'第一版','旧正文进历史');
    assert.equal(rec.floors.length,2);
    assert.equal(rec.revision,2);
  }finally{rmSync(d,{recursive:true,force:true});}
});

test('queued batch whose markdown never landed leaves no dangling reference',async()=>{
  const d=fresh();
  try{
    const m=createMerger(d,{sourceId:'src'});
    await m.applyBatch({batchId:'b1',createdAt:1,threads:[
      T(1,[{floor:1,text:'甲'}],{mdFile:'2026-12-02 t1 帖.md',mdSha256:'f'.repeat(64)})]});
    const rec=JSON.parse(readFileSync(join(d,'_data','threads','1.json'),'utf8'));
    assert.equal(rec.mdFile,null,'Markdown 没写成功就不能留悬空文件名');
    assert.equal(rec.mdSha256,null);
    const man=JSON.parse(readFileSync(join(d,'_data','manifest.json'),'utf8'));
    assert.equal(man.threads['1'].mdFile,null);
    assert.ok(man.threads['1'],'帖子本身要照常入档');
  }finally{rmSync(d,{recursive:true,force:true});}
});

test('markdown checksum is recomputed from disk, mismatch corrected',async()=>{
  const d=fresh();
  try{
    const text='# 帖1\n';
    writeFileSync(join(d,'2026-12-02 t1 帖.md'),text);
    const real=createHash('sha256').update(Buffer.from(text)).digest('hex');
    await createMerger(d,{sourceId:'src'}).applyBatch({batchId:'b1',createdAt:1,threads:[
      T(1,[{floor:1,text:'甲'}],{mdFile:'2026-12-02 t1 帖.md',mdSha256:'0'.repeat(64)})]});
    const rec=JSON.parse(readFileSync(join(d,'_data','threads','1.json'),'utf8'));
    assert.equal(rec.mdFile,'2026-12-02 t1 帖.md');
    assert.equal(rec.mdSha256,real,'校验值必须与磁盘一致');
  }finally{rmSync(d,{recursive:true,force:true});}
});

test('batch without capturedAt still merges in order (no timestamp reconcile)',async()=>{
  const d=fresh();
  try{
    const m=createMerger(d,{sourceId:'src'});
    await m.applyBatch({batchId:'a',createdAt:1,threads:[T(1,[{floor:1,text:'甲'}])]});   // 无 capturedAt
    await m.applyBatch({batchId:'b',createdAt:2,threads:[T(1,[{floor:1,text:'乙'}])]});   // 无 capturedAt
    const rec=JSON.parse(readFileSync(join(d,'_data','threads','1.json'),'utf8'));
    assert.equal(rec.floors[0].text,'乙','无时间戳时按到货顺序覆盖');
    assert.equal(rec.floors[0].history.at(-1).text,'甲');
  }finally{rmSync(d,{recursive:true,force:true});}
});
