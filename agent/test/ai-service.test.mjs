import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync,readdirSync} from 'node:fs';
import {Store} from '../core.mjs';
import {aiSettings} from '../ai-config.mjs';
import {createFreeGateway,OPENROUTER_BASE} from '../openrouter-free.mjs';
import {createAIService} from '../ai-service.mjs';
import {freeQuota,utcDay} from '../free-quota.mjs';

const FREE='baidu/ernie-5.5-flash-preview:free',FREE2='google/gemma-4-31b-it:free',PAID='deepseek/deepseek-v4-flash';
const time=Date.UTC(2026,11,1,10,0);
const jsonReply=(model,text='模型正文')=>({ok:true,status:200,json:async()=>({model,choices:[{finish_reason:'stop',message:{content:text}}],usage:{cost:0}})});
const sseReply=(model,text='流式正文')=>{const enc=new TextEncoder(),chunks=[`data: ${JSON.stringify({model,choices:[{delta:{content:text}}]})}\n\n`,`data: ${JSON.stringify({model,choices:[{finish_reason:'stop'}],usage:{cost:0}})}\n\n`,'data: [DONE]\n\n'];return {ok:true,status:200,body:(async function*(){for(const c of chunks)yield enc.encode(c);})()};};
function fixture({model=FREE,fallback=null,fetchImpl}={}){
 const store=new Store(':memory:');
 aiSettings(store,{provider:'openrouter',model,fallbackEnabled:!!fallback,fallbackModels:fallback?[fallback]:[],maxCompletionTokens:2048,dailyLimit:0,batchSize:8,reasoningEffort:'low',cacheTTL:'5m',paidDailyLimit:50});
 const calls=[];
 const mock=async(url,init)=>{const body=JSON.parse(init.body);calls.push({url,body});return fetchImpl?fetchImpl(url,body):jsonReply(body.model);};
 const gateway=createFreeGateway({key:'k',store,fetchImpl:mock,now:()=>time});
 const ai=createAIService({store,gateway,now:()=>time});
 return {store,calls,ai,gateway};
}
test('summary and draft entry points both use the free gateway and consume quota',async()=>{
 const f=fixture();
 const s=await f.ai.generate({context:'存档资料',prompt:'概括',summary:true});
 assert.equal(s.text,'模型正文');assert.equal(f.calls.length,1);
 assert.equal(f.calls[0].url,OPENROUTER_BASE+'/chat/completions');assert.equal(f.calls[0].body.model,FREE);assert.equal(f.calls[0].body.model.endsWith(':free'),true);
 assert.equal(freeQuota(f.store,time).count,1);assert.equal(f.store.get('lastAIUsage').model,FREE);
 await f.ai.generate({context:'存档资料',prompt:'写回复'});
 assert.equal(f.calls.length,2);assert.equal(freeQuota(f.store,time).count,2);
});
test('digest entry streams through the same gateway and still counts once',async()=>{
 const f=fixture({fetchImpl:()=>sseReply(FREE)});
 const r=await f.ai.generate({context:'存档资料',prompt:'概括',summary:true,digest:true});
 assert.equal(r.text,'流式正文');assert.equal(f.calls[0].body.stream,true);
 assert.equal(f.calls[0].body.stream_options.include_usage,true);assert.equal(freeQuota(f.store,time).count,1);
});
test('paid primary is refused before any fetch and spends no quota',async()=>{
 const f=fixture({model:'kimi-k3.1-pro'});
 await assert.rejects(f.ai.generate({context:'资料',prompt:'概括',summary:true}),/没有 OpenRouter 免费模型|收费/);
 assert.equal(f.calls.length,0);assert.equal(freeQuota(f.store,time).count,0);
 assert.deepEqual(f.store.get('lastAIFreeNotice').dropped,['kimi-k3.1-pro']);
});
test('paid fallback is dropped before sending while the free primary still works',async()=>{
 const f=fixture({fallback:PAID});
 const r=await f.ai.generate({context:'资料',prompt:'概括',summary:true});
 assert.equal(r.model,FREE);assert.equal(f.calls.length,1);assert.equal(f.calls[0].body.model,FREE);
 assert.deepEqual(f.store.get('lastAIFreeNotice').dropped,[PAID]);assert.equal(freeQuota(f.store,time).count,1);
});
test('gateway itself fails closed on a paid model even when called directly',async()=>{
 const f=fixture();
 await assert.rejects(f.gateway.complete({models:[PAID],messages:[{role:'user',content:'x'}]}),/免费模型/);
 assert.equal(f.calls.length,0);assert.equal(freeQuota(f.store,time).count,0);
});
test('single-model test refuses paid selection before fetch',async()=>{
 const f=fixture({model:PAID});
 await assert.rejects(f.ai.test(),/没有 OpenRouter 免费模型|收费/);
 assert.equal(f.calls.length,0);assert.equal(freeQuota(f.store,time).count,0);
});
test('single-model test succeeds only for a free model',async()=>{
 const f=fixture();
 const r=await f.ai.test();
 assert.equal(r.model,FREE);assert.equal(r.ok,true);assert.equal(f.calls.length,1);assert.equal(f.store.get('aiTests')[FREE].ok,true);
});
test('batch speed test probes cached free models only and never a paid entry',async()=>{
 const f=fixture();
 f.store.set('openrouterModels',{at:time,models:[{id:FREE},{id:PAID},{id:FREE2}]});
 const r=await f.ai.testAll();
 assert.equal(r.total,2);assert.deepEqual(f.calls.map(c=>c.body.model).sort(),[FREE,FREE2].sort());
 assert.equal(freeQuota(f.store,time).count,2);assert.deepEqual(f.store.get('lastAIFreeNotice').dropped,[PAID]);
});
test('shared 1000/day cap stops generate, test and batch before fetch',async()=>{
 const f=fixture();
 f.store.set('openrouterFreeUsage.v1',{day:utcDay(time),count:999});
 await f.ai.generate({context:'资料',prompt:'概括',summary:true});
 assert.equal(freeQuota(f.store,time).count,1000);assert.equal(f.calls.length,1);
 await assert.rejects(f.ai.test(),/1000 次上限/);
 f.store.set('openrouterModels',{at:time,models:[{id:FREE},{id:FREE2}]});
 const r=await f.ai.testAll();
 assert.equal(r.usable,0);assert.equal(f.calls.length,1);assert.match(r.results[0].error,/1000 次上限/);
});
test('only the gateway file may contain a chat completions URL',()=>{
 const dir=new URL('../',import.meta.url);
 for(const name of readdirSync(dir).filter(n=>n.endsWith('.mjs'))){
  const src=readFileSync(new URL(name,dir),'utf8');
  if(name==='openrouter-free.mjs')assert.match(src,/chat\/completions/);
  else assert.equal(src.includes('chat/completions'),false,name);
 }
 const server=readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
 for(const call of ['aiService.generate','aiService.test()','aiService.testAll()'])assert.ok(server.includes(call),call);
});
