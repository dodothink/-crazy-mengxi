import test from 'node:test';import assert from 'node:assert/strict';
import {Store} from '../core.mjs';
import {FREE_DAILY_LIMIT,reserveFreeRequest,freeQuota,utcDay} from '../free-quota.mjs';
import {openRouterFree,assertFreeModels,OPENROUTER_BASE} from '../openrouter-free.mjs';

const free=['deepseek/deepseek-chat-v3-0324:free','meta-llama/llama-3.3-70b-instruct:free'];
function reply(model,content='摘要正文'){return {ok:true,status:200,json:async()=>({model,choices:[{message:{content}}],usage:{prompt_tokens:1,completion_tokens:1,cost:0}})};}
test('only explicitly free model ids are accepted, including every fallback',()=>{
 assert.deepEqual(assertFreeModels(free),free);
 for(const bad of [['openai/gpt-4o'],['deepseek/deepseek-chat'],['foo:free'],['a/b:free:extra'],[]])assert.throws(()=>assertFreeModels(bad),/免费|1 至 8/);
 assert.throws(()=>assertFreeModels([free[0],free[0]]),/重复/);
});
test('requests reserve before sending; retries and failures consume the shared UTC quota',async()=>{
 const store=new Store(':memory:');const models=[];let fetchCalls=0;
 const client=openRouterFree({key:'k',store,fetchImpl:async(url,init)=>{fetchCalls++;models.push(JSON.parse(init.body).model);return fetchCalls===1?{ok:false,status:429,json:async()=>({})}:reply(free[1]);}});
 const r=await client.complete({messages:[{role:'user',content:'资料'}],models:free});
 assert.equal(r.text,'摘要正文');assert.deepEqual(models,free);assert.equal(freeQuota(store).count,2);
 const failing=openRouterFree({key:'k',store,fetchImpl:async()=>{throw Error('网络失败');}});
 await assert.rejects(failing.complete({messages:[{role:'user',content:'资料'}],models:free}),/免费模型均不可用/);
 assert.equal(freeQuota(store).count,4);
});
test('paid-looking model or positive cost is discarded, never used',async()=>{
 const store=new Store(':memory:');let calls=0;
 const client=openRouterFree({key:'k',store,fetchImpl:async()=>{calls++;return calls===1?reply('openai/gpt-4o','付费内容'):reply(free[1],'免费正文');}});
 const costly=openRouterFree({key:'k',store,fetchImpl:async()=>({ok:true,status:200,json:async()=>({model:free[0],choices:[{message:{content:'计费内容'}}],usage:{cost:0.002}})})});
 await assert.rejects(costly.complete({messages:[{role:'user',content:'资料'}],models:[free[0]]}),/均不可用/);
 const r=await client.complete({messages:[{role:'user',content:'资料'}],models:free});
 assert.equal(r.text,'免费正文');assert.equal(r.model,free[1]);assert.equal(freeQuota(store).count,3);
});
test('quota exhaustion stops before fetch and does not switch to a paid model',async()=>{
 const store=new Store(':memory:');const day=utcDay(Date.now());store.set('openrouterFreeUsage.v1',{day,count:FREE_DAILY_LIMIT-1});
 let calls=0;const client=openRouterFree({key:'k',store,fetchImpl:async()=>{calls++;return reply(free[0]);}});
 await client.complete({messages:[{role:'user',content:'资料'}],models:[free[0]]});
 assert.equal(freeQuota(store).count,FREE_DAILY_LIMIT);
 await assert.rejects(client.complete({messages:[{role:'user',content:'资料'}],models:free}),/1000 次上限/);
 assert.equal(calls,1);
});
test('missing key or missing store never sends nor consumes quota',async()=>{
 const store=new Store(':memory:');
 await assert.rejects(openRouterFree({key:'',store,fetchImpl:async()=>reply(free[0])}).complete({messages:[{role:'user',content:'x'}],models:[free[0]]}),/密钥/);
 assert.equal(freeQuota(store).count,0);
 assert.throws(()=>openRouterFree({key:'k'}),/持久存储/);
 assert.throws(()=>openRouterFree({key:'k',store,baseUrl:'https://example.com/v1'}),/官方接口/);
 assert.equal(OPENROUTER_BASE,'https://openrouter.ai/api/v1');
});
