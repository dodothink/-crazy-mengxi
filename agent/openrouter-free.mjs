// OpenRouter 免费模型唯一入口。只接受明确标价的免费模型（模型名以 :free 结尾），
// 回退链同样只允许免费模型；任何收费模型在发出请求前拒绝，疑似计费返回直接丢弃。
// 所有请求共享 UTC 日 1000 次上限：发送前先持久计数，失败与重试都占用额度。
import {reserveFreeRequest} from './free-quota.mjs';
import {readKimiStream} from './kimi-stream.mjs';
import {completionText} from './ai-config.mjs';

export const FREE_MODEL=/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*:free$/i;
export const OPENROUTER_BASE='https://openrouter.ai/api/v1';
export function isFreeModel(model){return typeof model==='string'&&FREE_MODEL.test(model);}
export function assertFreeModels(models){
 if(!Array.isArray(models)||!models.length||models.length>8)throw Error('OpenRouter 免费模型须为 1 至 8 个');
 for(const m of models)if(!isFreeModel(m))throw Error('仅允许 OpenRouter 明确免费模型（名称以 :free 结尾）：'+String(m).slice(0,120));
 if(new Set(models).size!==models.length)throw Error('OpenRouter 免费模型重复');
 return [...models];
}
// Callers may keep an old paid fallback in config; drop it before the gateway so it is never sent.
export function freeChain(models){
 const free=[],dropped=[];
 for(const m of models||[]){
  if(isFreeModel(m)){if(!free.includes(m))free.push(m);}
  else if(typeof m==='string'&&m.trim())dropped.push(m);
 }
 return {models:free,dropped};
}
function clean(messages){
 if(!Array.isArray(messages)||!messages.length||messages.length>4)throw Error('模型消息须为 1 至 4 条');
 let total=0;
 for(const m of messages){
  if(!m||!['system','user','assistant'].includes(m.role)||typeof m.content!=='string'||!m.content.trim())throw Error('模型消息格式无效');
  total+=m.content.length;
 }
 if(total>24000)throw Error('模型输入过长');
}
export function createFreeGateway({key,store,fetchImpl=fetch,baseUrl=OPENROUTER_BASE,timeoutMs=90000,now=Date.now}={}){
 if(baseUrl!==OPENROUTER_BASE)throw Error('只允许 OpenRouter 官方接口');
 if(!store)throw Error('OpenRouter 免费额度须使用本机持久存储计数');
 return {
  async complete({messages,models,maxTokens=1600,stream=false,timeout=timeoutMs}={}){
   const chain=assertFreeModels(models);clean(messages);
   const token=typeof key==='function'?key():key;
   if(!token)throw Error('OpenRouter 密钥尚未配置');
   if(!Number.isInteger(maxTokens)||maxTokens<256||maxTokens>4096)throw Error('输出预算须为 256 至 4096');
   const failures=[];
   for(const model of chain){
    // Reserve before every network attempt, including retries and failures.
    reserveFreeRequest(store,now());
    try{
     const res=await fetchImpl(baseUrl+'/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,'HTTP-Referer':'https://github.com/dodothink/-crazy-mengxi','X-Title':'Mengxi Echo'},body:JSON.stringify({model,messages,max_tokens:maxTokens,temperature:0.2,usage:{include:true},...(stream?{stream:true,stream_options:{include_usage:true}}:{})}),signal:AbortSignal.timeout(timeout)});
     if(!res.ok){failures.push(model+' HTTP '+res.status);continue;}
     const j=stream?await readKimiStream(res):await res.json();
     if(j?.error){failures.push(model+' '+String(j.error.message||j.error.code||'返回错误').slice(0,160));continue;}
     const served=stream?model:(typeof j?.model==='string'?j.model:model);
     // Defensive: a paid model answer is never used, even if the request named a free model.
     if(!isFreeModel(served)){failures.push(model+' 返回非免费模型 '+served.slice(0,120));continue;}
     const cost=j?.usage?.cost;
     if(typeof cost==='number'&&cost>0){failures.push(model+' 返回计费用量 '+cost);continue;}
     const text=completionText(j);
     return {ok:true,text,model:served,usage:j.usage||null,failures};
    }catch(e){failures.push(model+' '+(e?.message||'请求失败'));}
   }
   throw Error('OpenRouter 免费模型均不可用：'+failures.join('；'));
  }
 };
}
// Backwards-compatible name used by the roster digest and its tests.
export const openRouterFree=createFreeGateway;
