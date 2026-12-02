// 阶段一：Agent 接管楼层合并、机读归档与索引。
// 扩展只写「小批次」到 <存档>/_batches/pending/<batchId>.json，本模块增量消费：
//   1. 逐帖合并楼层（按楼号去重，保留编辑历史）
//   2. 写 threads/<tid>.json
//   3. 追加 journal 一行
//   4. 每个批次只重写一次 manifest（不是每帖一次）
// 幂等：批次 ID 落盘记录，重放同一批次不会再产生楼层或序号。
// 兼容：manifest/journal 结构与扩展端 _data 协议 v1 一致，旧存档可直接续用。
import {open,readFile,mkdir,readdir,rename,stat,writeFile,unlink} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';

const DATA='_data';
const sha=(b)=>createHash('sha256').update(b).digest('hex');
const nowISO=()=>new Date().toISOString().replace('Z','Z');

async function readJson(path,fallback=null){
  try{return JSON.parse(await readFile(path,'utf8'));}catch(e){return fallback;}
}
async function writeAtomic(path,text){
  const tmp=path+'.tmp-'+process.pid+'-'+Date.now();
  await writeFile(tmp,text);
  await rename(tmp,path);
}
async function ensureDir(p){await mkdir(p,{recursive:true});}

// 楼层合并：按楼号去重；正文变化时把旧版本推进 history
export function mergeFloors(existing, incoming){
  const by=new Map();
  for(const f of existing||[])by.set(String(f.floor),{...f});
  let fresh=0, edited=0;
  for(const f of incoming||[]){
    const key=String(f.floor);
    const old=by.get(key);
    if(!old){by.set(key,{...f,capturedAt:f.capturedAt||Date.now()});fresh++;continue;}
    const sameText=String(old.text||'')===String(f.text||'');
    const merged={...old,...f};
    if(!sameText){
      const history=Array.isArray(old.history)?old.history.slice():[];
      history.push({text:old.text||'',capturedAt:old.capturedAt||null,lastSeenAt:old.lastSeenAt||null,editedAt:old.editedAt||null});
      merged.history=history;
      edited++;
    }else if(Array.isArray(old.history))merged.history=old.history;
    by.set(key,merged);
  }
  const floors=[...by.values()].sort((a,b)=>(a.floor??1e12)-(b.floor??1e12));
  return {floors,fresh,edited};
}

export function createMerger(archiveRoot,{sourceId,logger=()=>{}}={}){
  const dataDir=join(archiveRoot,DATA);
  const threadsDir=join(dataDir,'threads');
  const journalDir=join(dataDir,'journal');
  const manifestPath=join(dataDir,'manifest.json');
  const stateDir=join(archiveRoot,'_batches');
  const pendingDir=join(stateDir,'pending');
  const doneDir=join(stateDir,'done');
  const statePath=join(stateDir,'state.json');

  let cache=null;          // {stamp,manifest}
  let stats={batches:0,threads:0,floorsFresh:0,floorsEdited:0,manifestWrites:0};

  async function stamp(p){
    try{const s=await stat(p);return s.size+':'+Math.round(s.mtimeMs);}catch(e){return 'missing';}
  }

  async function loadManifest(){
    const s=await stamp(manifestPath);
    if(cache&&cache.stamp===s)return cache.manifest;
    const m=await readJson(manifestPath,null);
    if(!m||m.format!=='my0511-archive-data'||m.formatVersion!==1){
      const fresh={format:'my0511-archive-data',formatVersion:1,sourceId:sourceId||'agent-batch',seq:0,generation:1,
        coverage:'partial',threads:{},journal:{files:[],firstSeq:0},updatedAt:nowISO()};
      cache={stamp:'missing',manifest:fresh};
      return fresh;
    }
    cache={stamp:s,manifest:m};
    return m;
  }

  async function journalAppend(manifest,entry){
    await ensureDir(journalDir);
    const files=manifest.journal?.files||[];
    let cur=files[files.length-1];
    if(!cur){cur={name:'000001.jsonl',firstSeq:entry.seq};files.push(cur);manifest.journal={files,firstSeq:entry.seq};}
    const path=join(journalDir,cur.name);
    const line=JSON.stringify(entry)+'\n';
    let existing='';
    try{existing=await readFile(path,'utf8');}catch(e){/* 新文件 */}
    await writeAtomic(path,existing+line);
    cur.lastSeq=entry.seq;
    manifest.journal.files=files;
    manifest.journal.firstSeq=files[0].firstSeq;
  }

  async function applyThread(manifest,thread){
    const tid=String(thread.tid);
    const path=join(threadsDir,tid+'.json');
    const existing=await readJson(path,null);
    const legacy=existing&&existing.format==='my0511-archive-data'?existing:null; // 旧存档兼容
    const {floors,fresh,edited}=mergeFloors(legacy?.floors,thread.floors);
    const revision=(legacy?.revision||0)+1;
    const seq=++manifest.seq;
    // 协议字段由本模块管理，其余字段（board/author/views/capture 等）原样保留，
    // 否则切换写入方会丢掉扩展采集到的元数据。
    const record={
      ...(legacy||{}),...(thread.fields||{}),
      format:'my0511-archive-data',formatVersion:1,sourceId:manifest.sourceId,
      tid,fid:String(thread.fid||legacy?.fid||''),title:thread.title||legacy?.title||'',
      url:thread.url||legacy?.url||'',revision,writtenAt:nowISO(),
      capturedAt:thread.capturedAt||legacy?.capturedAt||nowISO(),
      floorCount:floors.length,floors
    };
    const jsonText=JSON.stringify(record);
    await ensureDir(threadsDir);
    await writeAtomic(path,jsonText);
    await journalAppend(manifest,{seq,gen:manifest.generation||1,at:record.writtenAt,type:'thread',
      tid,revision,mdFile:thread.mdFile||legacy?.mdFile||null,mdSha256:thread.mdSha256||legacy?.mdSha256||null,
      jsonSha256:sha(jsonText),complete:thread.complete!==false});
    const prevEntry=manifest.threads[tid]||{};
    manifest.threads[tid]={...prevEntry,revision,seq,mdFile:thread.mdFile||legacy?.mdFile||prevEntry.mdFile||null,
      mdSha256:thread.mdSha256||legacy?.mdSha256||prevEntry.mdSha256||null,jsonFile:`threads/${tid}.json`,jsonSha256:sha(jsonText),
      capturedAt:record.capturedAt,writtenAt:record.writtenAt,floorCount:floors.length,
      maxFloor:floors.length?floors[floors.length-1].floor:0,complete:thread.complete!==false,
      capture:thread.capture||prevEntry.capture||null,lastFailure:null};
    stats.floorsFresh+=fresh;stats.floorsEdited+=edited;stats.threads++;
    return {tid,revision,seq,fresh,edited};
  }

  async function loadState(){
    const s=await readJson(statePath,null);
    return s&&Array.isArray(s.acked)?s:{acked:[],cursor:0,batches:0};
  }
  async function saveState(state){
    await ensureDir(stateDir);
    state.acked=state.acked.slice(-5000);   // 幂等窗口
    await writeAtomic(statePath,JSON.stringify(state));
  }

  // 消费一个批次；已处理过则直接返回 skipped（幂等重放）
  async function applyBatch(batch){
    if(!batch||typeof batch.batchId!=='string'||!Array.isArray(batch.threads))
      throw new Error('批次格式无效');
    const state=await loadState();
    if(state.acked.includes(batch.batchId))return {batchId:batch.batchId,skipped:true,threads:0};
    const manifest=await loadManifest();
    const results=[];
    for(const t of batch.threads)results.push(await applyThread(manifest,t));
    manifest.updatedAt=nowISO();
    manifest.coverage=manifest.coverage||'partial';
    const text=JSON.stringify(manifest);
    await writeAtomic(manifestPath,text);       // 每批一次，不是每帖一次
    stats.manifestWrites++;stats.batches++;
    cache={stamp:await stamp(manifestPath),manifest};
    state.acked.push(batch.batchId);
    state.batches++;
    state.cursor=manifest.seq;
    await saveState(state);
    logger('batch',{batchId:batch.batchId,threads:results.length,seq:manifest.seq});
    return {batchId:batch.batchId,skipped:false,threads:results.length,seq:manifest.seq};
  }

  // 摄取目录里所有待处理批次：按 createdAt、batchId 排序，保证确定性顺序
  async function drain({limit=200}={}){
    await ensureDir(pendingDir);await ensureDir(doneDir);
    let names=[];
    try{names=(await readdir(pendingDir)).filter(n=>n.endsWith('.json'));}catch(e){return {processed:0,results:[]};}
    const metas=[];
    for(const n of names){
      const b=await readJson(join(pendingDir,n),null);
      if(!b)continue;
      metas.push({name:n,b,at:Number(b.createdAt)||0,id:String(b.batchId||n)});
    }
    metas.sort((x,y)=>x.at-y.at||x.id.localeCompare(y.id));
    const results=[];
    for(const m of metas.slice(0,limit)){
      try{
        const r=await applyBatch(m.b);
        results.push(r);
        await rename(join(pendingDir,m.name),join(doneDir,m.name)).catch(()=>{});
      }catch(e){
        results.push({batchId:m.id,error:String(e.message||e)}); // 失败留在 pending，下次重试
      }
    }
    await heartbeat();
    return {processed:results.filter(r=>!r.error).length,results};
  }

  // 心跳：扩展靠它判断 Agent 是否在消费（60 秒内有更新即视为就绪）
  async function heartbeat(){
    try{ await ensureDir(stateDir); await writeAtomic(join(stateDir,'agent.ready'),JSON.stringify({at:nowISO(),pid:process.pid})); }catch(e){}
  }

  async function backlog(){
    try{return (await readdir(pendingDir)).filter(n=>n.endsWith('.json')).length;}catch(e){return 0;}
  }

  return {applyBatch,drain,backlog,heartbeat,stats:()=>({...stats}),_loadManifest:loadManifest,_paths:{dataDir,pendingDir,doneDir,statePath,manifestPath}};
}
