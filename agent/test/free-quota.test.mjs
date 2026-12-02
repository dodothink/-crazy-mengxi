import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Store} from '../core.mjs';
import {FREE_DAILY_LIMIT,reserveFreeRequest,freeQuota,utcDay} from '../free-quota.mjs';

test('shared quota counts every reservation up to the UTC-day cap',()=>{
 const store=new Store(':memory:');const now=Date.UTC(2026,11,1,12,0);
 for(let i=1;i<=FREE_DAILY_LIMIT;i++)assert.equal(reserveFreeRequest(store,now),i);
 assert.throws(()=>reserveFreeRequest(store,now),/1000 次上限/);
 assert.equal(freeQuota(store,now).count,FREE_DAILY_LIMIT);
 assert.equal(freeQuota(store,now).remaining,0);
 store.close();
});
test('quota survives restart and resets on the next UTC day',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'free-quota-'));const path=join(dir,'q.sqlite');
 try{
  const day=utcDay(Date.UTC(2026,11,1,23,0));
  let store=new Store(path);reserveFreeRequest(store,Date.UTC(2026,11,1,23,0));reserveFreeRequest(store,Date.UTC(2026,11,1,23,1));store.close();
  store=new Store(path);assert.equal(freeQuota(store,Date.UTC(2026,11,1,23,59)).count,2);
  assert.equal(freeQuota(store,Date.UTC(2026,11,2,0,0)).count,0);
  assert.equal(reserveFreeRequest(store,Date.UTC(2026,11,2,0,0)),1);
  assert.equal(freeQuota(store,Date.UTC(2026,11,2,0,0)).day,'2026-12-02');
  assert.equal(day,'2026-12-01');store.close();
 }finally{await rm(dir,{recursive:true,force:true});}
});
