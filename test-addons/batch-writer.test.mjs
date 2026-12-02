// 扩展侧批次写出：稳定 ID、按批切分、积压上限
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

function load(){
  const c=vm.createContext({console,Date,Math,String,Error});
  vm.runInContext(readFileSync(new URL('../extension/addons/batch-writer.js',import.meta.url),'utf8'),c);
  return c;
}

test('flushes on batch size and keeps a stable id per batch',()=>{
  const c=load();
  const w=c.BatchWriter.create({sourceId:'s1',batchSize:3});
  assert.equal(w.add({tid:'1'}),null);
  assert.equal(w.add({tid:'2'}),null);
  const b=w.add({tid:'3'});
  assert.ok(b,'满 3 条应发出');
  assert.equal(b.threads.length,3);
  assert.equal(b.sourceId,'s1');
  assert.match(b.batchId,/^b[0-9a-z]+-[0-9a-z]+$/);
  assert.equal(new Set([b.batchId]).size,1);
});

test('partial batch is flushed on demand and id differs per batch',()=>{
  const c=load();
  const w=c.BatchWriter.create({batchSize:10});
  w.add({tid:'1'});
  const a=w.flush();
  assert.equal(a.threads.length,1);
  w.add({tid:'2'});
  const b=w.flush();
  assert.notEqual(a.batchId,b.batchId,'不同批次不能复用 ID');
  assert.equal(w.flush(),null,'空缓冲不再产出批次');
});

test('backlog cap stops enqueuing instead of growing without bound',()=>{
  const c=load();
  const w=c.BatchWriter.create({batchSize:5,maxPending:2});
  assert.throws(()=>w.add({tid:'1'},2),/积压已达上限/,'达到上限必须拒绝入队');
  assert.equal(w.size(),0,'被拒绝的条目不能留在缓冲里');
});
