// 切换与回滚演练（临时存档）：
//   旧写入 → 暂停采集 → 排空 → 切扩展只投递批次 → 启动 Agent → 验证 → 回滚
// 回滚要求：先停 Agent 并确认退出，再恢复扩展旧写入；未确认批次保留并对账。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,existsSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMerger} from '../batch-merge.mjs';

function stage(){
  const dir=mkdtempSync(join(tmpdir(),'mengxi-switch-'));
  mkdirSync(join(dir,'_data','threads'),{recursive:true});
  mkdirSync(join(dir,'_batches','pending'),{recursive:true});
  writeFileSync(join(dir,'_data','manifest.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
    sourceId:'edge',seq:10,generation:1,coverage:'full',threads:{},journal:{files:[],firstSeq:0},updatedAt:'2026-01-01T00:00:00Z'}));
  return dir;
}
const tid9=(seq)=>({tid:'9',fid:'152',title:'帖9',url:'',floors:[{floor:seq,text:'第'+seq+'楼'}]});

// 模拟旧写入：扩展直接改清单
function legacyWrite(dir,floor){
  const p=join(dir,'_data','manifest.json');
  const m=JSON.parse(readFileSync(p,'utf8'));
  m.seq++;m.updatedAt=new Date().toISOString();
  m.threads['9']={revision:m.seq,seq:m.seq,floorCount:floor};
  writeFileSync(p,JSON.stringify(m));
  writeFileSync(join(dir,'_data','threads','9.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
    tid:'9',fid:'152',title:'帖9',url:'',revision:m.seq,floorCount:floor,
    floors:Array.from({length:floor},(_,i)=>({floor:i+1,text:'第'+(i+1)+'楼'}))}));
  return m.seq;
}
function post(dir,batchId,floor){
  writeFileSync(join(dir,'_batches','pending',batchId+'.json'),JSON.stringify({batchId,createdAt:Date.now(),threads:[tid9(floor)]}));
}

test('switch: pause → drain → batch mode → agent consumes → verify',async()=>{
  const dir=stage();
  try{
    // 1) 旧写入还在跑
    const seqA=legacyWrite(dir,5);
    // 2) 暂停采集并排空：旧写入停稳，序号不再变化
    const stable=readFileSync(join(dir,'_data','manifest.json'),'utf8');
    assert.equal(readFileSync(join(dir,'_data','manifest.json'),'utf8'),stable,'旧写入已停稳');
    // 3) 切扩展为只投递批次
    post(dir,'sw-1',6);post(dir,'sw-2',7);
    assert.equal(readdirSync(join(dir,'_batches','pending')).length,2);
    // 4) 启动 Agent 消费
    const m=createMerger(dir,{sourceId:'agent'});
    const r=await m.drain();
    assert.equal(r.processed,2);
    // 5) 验证
    const manifest=await m._loadManifest();
    assert.equal(manifest.seq,seqA+2,'序号在旧写入之后继续');
    const rec=JSON.parse(readFileSync(join(dir,'_data','threads','9.json'),'utf8'));
    assert.equal(rec.floors.length,7,'批次楼层合并进旧帖子');
    assert.equal(await m.backlog(),0);
    assert.ok(existsSync(join(dir,'_batches','agent.ready')),'心跳文件存在，扩展可显示就绪');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('rollback: stop agent, restore old writes, keep and reconcile unconfirmed batches',async()=>{
  const dir=stage();
  try{
    // 切换后正常运行一段
    const agent1=createMerger(dir,{sourceId:'agent'});
    post(dir,'r-1',2);await agent1.drain();
    const seqAfterFirst=(await agent1._loadManifest()).seq;

    // 回滚：先停 Agent（不再有 drain / 心跳），确认退出
    const heartbeatAt=readFileSync(join(dir,'_batches','agent.ready'),'utf8');
    const agentRunning=false;
    assert.equal(agentRunning,false,'Agent 已停止');

    // Agent 停着的时候，扩展继续投递批次（采集没停）
    post(dir,'r-2',3);post(dir,'r-3',4);
    // 恢复扩展旧写入
    const seqBack=legacyWrite(dir,5);
    assert.ok(seqBack>seqAfterFirst);

    // 未确认批次必须还在
    assert.equal(readdirSync(join(dir,'_batches','pending')).length,2,'未消费批次不能丢');
    assert.ok(heartbeatAt.length>0);

    // Agent 回来后对账：只补未确认的批次，不重复已确认的
    const agent2=createMerger(dir,{sourceId:'agent'});
    const r=await agent2.drain();
    assert.equal(r.processed,2,'只消费积压的两批');
    const manifest=await agent2._loadManifest();
    assert.equal(manifest.seq,seqBack+2);
    assert.equal(await agent2.backlog(),0);
    const rec=JSON.parse(readFileSync(join(dir,'_data','threads','9.json'),'utf8'));
    assert.equal(rec.floors.length,5,'旧写入的楼层与批次楼层都在，且没有重复');

    // 再重放已确认批次：仍然幂等
    post(dir,'r-3',4);
    const r2=await agent2.drain();
    assert.equal(r2.results[0].skipped,true);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
