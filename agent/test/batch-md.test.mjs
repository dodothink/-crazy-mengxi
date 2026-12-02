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

test('without any timestamp the stored body is kept (conservative, matches D1-4/D1-5)',async()=>{
  const d=fresh();
  try{
    const m=createMerger(d,{sourceId:'src'});
    await m.applyBatch({batchId:'a',createdAt:1,threads:[T(1,[{floor:1,text:'甲'}])]});   // 无 capturedAt
    await m.applyBatch({batchId:'b',createdAt:2,threads:[T(1,[{floor:1,text:'乙'}])]});   // 无 capturedAt
    const rec=JSON.parse(readFileSync(join(d,'_data','threads','1.json'),'utf8'));
    assert.equal(rec.floors[0].text,'甲','时间未知时保留存档正文，避免旧批次顶掉新正文');
    assert.equal((rec.floors[0].history||[]).length,0);
  }finally{rmSync(d,{recursive:true,force:true});}
});

test('crash reconcile does not resurrect a markdown file that has since vanished',async()=>{
  const d=fresh();
  const fs=await import('node:fs');
  try{
    fs.writeFileSync(join(d,'t1.md'),'# 帖1\n');
    const real=createHash('sha256').update(Buffer.from('# 帖1\n')).digest('hex');
    fs.mkdirSync(join(d,'_data','journal'),{recursive:true});
    fs.mkdirSync(join(d,'_data','threads'),{recursive:true});
    fs.writeFileSync(join(d,'_data','manifest.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
      sourceId:'src',seq:0,generation:1,coverage:'full',threads:{},journal:{files:[],firstSeq:0},updatedAt:'x'}));
    fs.writeFileSync(join(d,'_data','source.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,sourceId:'src'}));
    fs.chmodSync(join(d,'_data'),0o555);            // 让清单写不进去，制造「journal 有、清单没有」
    await createMerger(d,{sourceId:'src'}).applyBatch({batchId:'b1',createdAt:1,threads:[
      T(1,[{floor:1,text:'甲'}],{mdFile:'t1.md',mdSha256:real})]}).catch(()=>{});
    fs.chmodSync(join(d,'_data'),0o755);
    fs.unlinkSync(join(d,'t1.md'));                 // Markdown 随后消失

    const m=createMerger(d,{sourceId:'src'});       // 重启触发对账
    const man=await m._loadManifest();
    assert.equal(man.threads['1'].mdFile,null,'对账不能复活已删的 Markdown');
    assert.equal(man.threads['1'].mdSha256,null);
    await m.applyBatch({batchId:'b2',createdAt:2,threads:[T(1,[{floor:2,text:'乙'}])]});
    const man2=JSON.parse(fs.readFileSync(join(d,'_data','manifest.json'),'utf8'));
    assert.equal(man2.threads['1'].mdFile,null,'后续合并也不能把旧引用带回来');
  }finally{rmSync(d,{recursive:true,force:true});}
});
