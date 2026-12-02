import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Store} from '../core.mjs';
import {accountRosterDigest,rosterDefaults,clock,rosterDue,nextRosterTime} from '../roster-digest.mjs';
import {openRouterFree} from '../openrouter-free.mjs';
import {freeQuota} from '../free-quota.mjs';

const DAY=86400000;
function fixture({count=160,active=60}={}){
 const store=new Store(':memory:');store.set('telegramBinding',{chatId:'1',userId:'2'});
 let time=Date.UTC(2026,11,1,8,30);
 const names=Array.from({length:count},(_,i)=>'合成账号'+String(i+1).padStart(3,'0'));
 const rows=[];let tid=1000;
 for(let i=0;i<active;i++){
  tid++;
  rows.push({tid:String(tid),fid:'152',title:'合成主题'+tid,url:'https://bbs.my0511.com/f152b-t'+tid+'z',writtenAt:'2026-12-01T08:20:00Z',floors:[
   {floor:1,author:names[i],text:'过去24小时的发言 '+names[i],time:'2026-12-01 15:55'},
   {floor:2,author:'旁观者',text:'跟帖',time:'2026-12-01 16:00'}]});
 }
 if(active)rows[0].floors.push(
  {floor:3,author:names[0],text:'隐藏内容',time:'2026-12-01 15:58',hidden:true},
  {floor:4,author:names[0],text:'时间未知内容',time:'未知'},
  {floor:5,author:names[0],text:'24小时前旧内容',time:'2026-11-30 10:00'});
 let aiCalls=0,seenModels=[],aiNames=[],failAt=0;
 const ai=async({messages,models})=>{
  aiCalls++;seenModels.push(...models);
  if(failAt==='all'||(failAt&&aiCalls===failAt))throw Error('模拟免费模型不可用');
  const found=[...messages[1].content.matchAll(/"account":"([^"]+)"/g)].map(m=>m[1]);
  aiNames.push(...found);
  return JSON.stringify({items:found.map(n=>({account:n,summary:'摘要：'+n}))});
 };
 const archives={sync:async()=>{},status:()=>({sourceId:'s',generation:1,cursor:1,total:rows.length,invalidCount:1}),records:async()=>rows};
 const parts=[];const notify=(id,text)=>parts.push({id,text});
 const service=accountRosterDigest({store,archives,notify,ai,now:()=>time});
 const all=()=>parts.filter(p=>/^roster:/.test(p.id));
 const errors=()=>parts.filter(p=>/^roster-error:/.test(p.id));
 return {store,names,rows,parts,all,errors,service,aiCalls:()=>aiCalls,seenModels:()=>seenModels,aiNames:()=>aiNames,fail:v=>failAt=(v===true?1:v),advance:ms=>time+=ms,setTime:v=>time=v,get time(){return time;},close:()=>store.close()};
}
function enable(f,accounts=null){f.service.save({accounts:(accounts||f.names).map(name=>({name,enabled:true})),enabled:true});}

test('defaults are 08:30 Europe/Dublin and roster accepts 150+ but not unbounded input',()=>{
 assert.equal(rosterDefaults.time,'08:30');assert.equal(rosterDefaults.timezone,'Europe/Dublin');assert.equal(rosterDefaults.windowHours,24);
 const f=fixture();try{
  enable(f);assert.equal(f.service.status().config.accounts.length,160);
  assert.throws(()=>f.service.save({accounts:Array.from({length:501},(_,i)=>({name:'账号'+i,enabled:true}))}),/最多 500/);
  assert.throws(()=>f.service.save({models:['openai/gpt-4o']}),/免费/);
  f.service.save({models:['deepseek/deepseek-chat-v3-0324:free','meta-llama/llama-3.3-70b-instruct:free']});
  assert.equal(f.service.status().config.models.length,2);
 }finally{f.close();}
});
test('daily clock catches up after 08:30 once per Dublin date and survives DST',()=>{
 const c={...rosterDefaults,enabled:true};
 assert.equal(clock('Europe/Dublin',Date.UTC(2026,6,1,7,30)).minute,510); // 08:30 IST
 assert.equal(rosterDue(c,Date.UTC(2026,6,1,7,30),null),true);
 assert.equal(rosterDue(c,Date.UTC(2026,6,1,8,30),'2026-07-01'),false);
 assert.equal(rosterDue(c,Date.UTC(2026,9,25,9,0),'2026-10-25'),false); // fallback day already sent
 assert.equal(rosterDue(c,Date.UTC(2026,9,25,9,0),null),true);
 assert.ok(nextRosterTime(c,Date.UTC(2026,11,1,9,0))>Date.UTC(2026,11,1,9,0));
});
test('160-account report batches every active account once, keeps links and empty-window names',async()=>{
 const f=fixture();try{
  enable(f);f.service.request();await f.service.tick();
  assert.ok(f.aiCalls()>=8); // batches, not one unbounded call
  assert.equal(new Set(f.aiNames()).size,60);assert.equal(f.aiNames().length,60);
  const text=f.all().map(p=>p.text).join('\n');
  assert.match(text,/大名单日报/);assert.match(text,/合成账号001 · 1 楼/);assert.match(text,/摘要：合成账号001/);
  assert.match(text,/原帖：/);assert.match(text,/https:\/\/bbs\.my0511\.com\/f152b-t\d+z/);
  assert.match(text,/过去 24 小时无已采集发言（100 个账号/);assert.match(text,/合成账号160/);
  assert.ok(f.all().length>=1);assert.equal(f.errors().length,0);
  const run=f.service.status().lastRun;assert.equal(run.active,60);assert.equal(run.empty,100);assert.equal(run.summarized,60);
  const before=f.aiCalls(),parts=f.all().length;await f.service.tick();assert.equal(f.aiCalls(),before); // same day, no repeat
  f.setTime(f.time+DAY);await f.service.tick();assert.ok(f.all().length>parts); // next day auto (window is now empty)
 }finally{f.close();}
});
test('window, hidden floors and undated floors are explicit, not silently dropped',async()=>{
 const f=fixture({count:150,active:40});try{
  enable(f);f.service.request();await f.service.tick();
  const text=f.all().map(p=>p.text).join('\n');
  assert.doesNotMatch(text,/隐藏内容/);assert.doesNotMatch(text,/24小时前旧内容/);
  assert.match(text,/另有 1 楼时间无法识别，未纳入/);
  assert.match(text,/合成账号150/);
 }finally{f.close();}
});
test('accounts with only untimed floors are marked uncertain, not as empty windows',async()=>{
 const f=fixture({count:3,active:1});try{
  f.rows.push({tid:'9001',fid:'152',title:'无时间帖',url:'https://bbs.my0511.com/f152b-t9001z',writtenAt:'',floors:[{floor:1,author:f.names[1],text:'时间未知',time:'未知'}]});
  enable(f);f.service.request();await f.service.tick();
  const text=f.all().map(p=>p.text).join('\n');
  assert.match(text,/只有时间无法识别的已采集楼层/);assert.match(text,/合成账号002/);
  assert.match(text,/无已采集发言（1 个账号/);assert.match(text,/合成账号003/);
  assert.equal(f.service.status().lastRun.uncertain,1);assert.equal(f.service.status().lastRun.empty,1);
 }finally{f.close();}
});
test('total AI failure sends only a status hint, then retries with backoff',async()=>{
 const f=fixture();try{
  enable(f);f.fail('all');f.service.request();await f.service.tick();
  assert.equal(f.all().length,0);assert.equal(f.errors().length,1);
  assert.match(f.errors()[0].text,/未生成/);assert.doesNotMatch(f.errors()[0].text,/摘要：/);
  assert.match(f.service.status().lastError,/模拟免费模型不可用/);
  const calls=f.aiCalls();f.advance(60000);await f.service.tick();assert.equal(f.aiCalls(),calls); // inside backoff
  f.advance(16*60000);await f.service.tick();assert.ok(f.aiCalls()>calls); // retry allowed
 }finally{f.close();}
});
test('one failed batch is listed explicitly while other summaries still send',async()=>{
 const f=fixture();try{
  enable(f);f.fail(1);f.service.request();await f.service.tick();
  assert.equal(f.errors().length,0);assert.ok(f.all().length>=1);
  const text=f.all().map(p=>p.text).join('\n');
  assert.match(text,/有 1 个摘要批次失败/);assert.match(text,/模拟免费模型不可用/);
  const run=f.service.status().lastRun;assert.equal(run.failed,1);assert.equal(run.summarized,52);
 }finally{f.close();}
});
test('long reports are chunked with part numbers and lose no account',async()=>{
 const f=fixture({count:160,active:160});try{
  enable(f);f.service.request();await f.service.tick();
  const parts=f.all();assert.ok(parts.length>1);
  const n=parts.length;parts.forEach((p,i)=>assert.match(p.text,new RegExp(`大名单日报 ${i+1}/${n}`)));
  const text=parts.map(p=>p.text).join('\n');
  for(const name of f.names)assert.ok(text.includes(name),name);
 }finally{f.close();}
});
test('Telegram roster commands are authorized and validated',()=>{
 const f=fixture({count:10,active:0});try{
  let id=0;const msg=(text,user=2)=>({update_id:++id,message:{text,chat:{id:1,type:'private'},from:{id:user}}});
  assert.equal(f.service.handle(msg('/roster status',3)),false);
  assert.equal(f.service.handle(msg('/roster add '+Array.from({length:150},(_,i)=>'批量账号'+i).join(','))),true);
  assert.equal(f.service.status().config.accounts.length,150);
  f.service.handle(msg('/roster time 08:30 Europe/Dublin'));assert.equal(f.service.status().config.time,'08:30');
  f.service.handle(msg('/roster models openai/gpt-4o'));assert.match(f.parts.at(-1).text,/未执行/);
  f.service.handle(msg('/roster on'));assert.equal(f.service.status().config.enabled,true);
 }finally{f.close();}
});
test('OpenRouter end-to-end stays free, counts quota, and leaves other AI settings untouched',async()=>{
 const f=fixture({count:3,active:2});const dir=await mkdtemp(join(tmpdir(),'roster-quota-'));let persisted;
 try{
  const requests=[];
  const client=openRouterFree({key:'k',store:f.store,now:()=>f.time,fetchImpl:async(url,init)=>{
   const body=JSON.parse(init.body);requests.push({url,body});
   const {accounts}=JSON.parse(body.messages[1].content);
   return {ok:true,status:200,json:async()=>({model:body.model,choices:[{message:{content:JSON.stringify({items:accounts.map(a=>({account:a.account,summary:'免费摘要：'+a.account}))})}}],usage:{cost:0}})};
  }});
  const service=accountRosterDigest({store:f.store,archives:{sync:async()=>{},status:()=>({sourceId:'s',generation:1,cursor:1,total:2,invalidCount:0}),records:async()=>f.rows},notify:(id,text)=>f.parts.push({id,text}),ai:({messages,models,maxTokens})=>client.complete({messages,models,maxTokens}).then(r=>r.text),now:()=>f.time});
  service.save({accounts:f.names.map(name=>({name,enabled:true})),enabled:true});service.request();await service.tick();
  assert.ok(requests.length>=1);
  for(const r of requests){assert.equal(r.url,'https://openrouter.ai/api/v1/chat/completions');assert.match(r.body.model,/:free$/);}
  assert.equal(freeQuota(f.store,f.time).count,requests.length);
  assert.equal(f.store.get('aiConfig'),null);assert.equal(f.store.get('lastAIUsage'),null);
  persisted=new Store(join(dir,'q.sqlite'));persisted.set('openrouterFreeUsage.v1',{day:freeQuota(persisted).day,count:777});
  const path=join(dir,'q.sqlite');persisted.close();
  const reopened=new Store(path);assert.equal(freeQuota(reopened).count,777);reopened.close();
 }finally{f.close();await rm(dir,{recursive:true,force:true});}
});
