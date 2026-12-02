// P11/P12：批次写出的存档，必须能被 Agent 真正的阅读器读到。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMerger} from '../batch-merge.mjs';
import {archiveDataLibrary} from '../archive-data.mjs';

const env=()=>{
  const d=mkdtempSync(join(tmpdir(),'rd-'));
  mkdirSync(join(d,'_batches','pending'),{recursive:true});
  mkdirSync(join(d,'_data'),{recursive:true});
  writeFileSync(join(d,'_data','manifest.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
    sourceId:'8f2c1e40-aaaa-bbbb-cccc-1234567890ab',seq:0,generation:1,coverage:'full',threads:{},
    journal:{files:[],firstSeq:0},updatedAt:'x'}));
  return d;
};
const reader=(d)=>archiveDataLibrary(d,{get:()=>null,set(){}});

test('reader sees threads written by the batch pipeline',async()=>{
  const d=env();
  try{
    await createMerger(d,{sourceId:'agent-batch'}).applyBatch({batchId:'b1',createdAt:1,threads:[
      {tid:'1',fid:'152',title:'帖1',url:'https://bbs.my0511.com/f152b-t1z',floors:[{floor:1,text:'楼一',author:'甲',time:'2026-01-01 00:00'}]},
      {tid:'2',fid:'152',title:'帖2',url:'https://bbs.my0511.com/f152b-t2z',floors:[{floor:1,text:'楼二'}]}]});
    const r=await reader(d).list({});
    assert.equal(r.total,2,'阅读器要能列出批次写入的帖子');
    assert.ok(r.items.some(i=>i.title==='帖1'));
  }finally{rmSync(d,{recursive:true,force:true});}
});

test('missing url is normalized so one bad entry cannot break the whole archive',async()=>{
  const d=env();
  try{
    await createMerger(d,{sourceId:'agent-batch'}).applyBatch({batchId:'b1',createdAt:1,threads:[
      {tid:'1',fid:'152',title:'帖1',url:'',floors:[{floor:1,text:'楼一'}]},
      {tid:'2',fid:'152',title:'帖2',url:undefined,floors:[{floor:1,text:'楼二'}]}]});
    const r=await reader(d).list({});          // 修复前：整个存档报「网址无效」
    assert.equal(r.total,2);
  }finally{rmSync(d,{recursive:true,force:true});}
});

test('a thread whose url cannot be derived is rejected, archive stays readable',async()=>{
  const d=env();
  try{
    const m=createMerger(d,{sourceId:'agent-batch'});
    const bad=await m.applyBatch({batchId:'b1',createdAt:1,threads:[
      {tid:'3',fid:'',title:'坏',url:'不是网址',floors:[{floor:1,text:'x'}]}]});
    assert.equal(bad.rejected,true);
    const man=JSON.parse((await import('node:fs')).readFileSync(join(d,'_data','manifest.json'),'utf8'));
    assert.equal(Object.keys(man.threads).length,0,'坏条目不能进存档');
  }finally{rmSync(d,{recursive:true,force:true});}
});
