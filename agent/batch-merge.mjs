// 阶段一：Agent 接管楼层合并、机读归档与索引（单写入方）。
// 扩展只写 <存档>/_batches/pending/<batchId>.json，本模块增量消费。
//
// 关键保证（对应独立验收 P1–P13）：
//   P1/P13 崩溃幂等：逐帖打 batchId 戳，重放跳过已应用帖子，序号不重复
//   P2     禁重入：drain 串行，重叠调用直接返回「忙」
//   P3     旧批次不覆盖新正文：楼层按 capturedAt 比较，旧的只补缺不覆盖
//   P4     路径穿越：tid/fid 必须是纯数字
//   P5     幂等窗口：批次确认写追加日志，不随内存数组淘汰
//   P6/P7  严格读取：manifest 或逐帖 JSON 读失败/损坏一律抛错留队，绝不清空索引
//   P8     journal 追加：O(1) append，不再整份重写
//   P10    单写者：_data/writer.json 租约互斥
import {open,readFile,mkdir,readdir,rename,stat,writeFile,unlink} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {homedir} from 'node:os';

const DATA='_data';
const sha=(b)=>createHash('sha256').update(b).digest('hex');
const nowISO=()=>new Date().toISOString();
const TID_RE=/^\d{1,12}$/;
const BATCH_RE=/^[A-Za-z0-9._-]{1,80}$/;

class ArchiveReadError extends Error {
  constructor(path,detail){super(`存档读取失败（${path}）：${detail}`);this.name='ArchiveReadError';this.path=path;}
}

const MISSING=Symbol('missing');
async function readJsonStrict(path,{missing=MISSING}={}){
  let raw;
  try{raw=await readFile(path,'utf8');}
  catch(e){
    if(e.code==='ENOENT'){if(missing===MISSING)throw new ArchiveReadError(path,'文件不存在');return missing;}
    throw new ArchiveReadError(path,e.code||e.message);
  }
  try{return JSON.parse(raw);}catch(e){throw new ArchiveReadError(path,'JSON 解析失败');}
}
async function writeAtomic(path,text){
  const tmp=path+'.tmp-'+process.pid+'-'+Date.now();
  await writeFile(tmp,text);
  await rename(tmp,path);
}
const ensureDir=async(p)=>mkdir(p,{recursive:true});

// 楼层合并：按楼号去重；正文变化时把旧版本推进 history。
// 冲突按 capturedAt 判定：来件更旧则保留存档正文（P3），只在缺楼时补。
const tsOf=(f,fallback)=>{
  const v=f&&f.capturedAt;
  if(typeof v==='number'&&Number.isFinite(v))return v;
  if(typeof v==='string'&&v){const t=Date.parse(v.replace(' ','T'));if(Number.isFinite(t))return t;}
  const n=Number(fallback);return Number.isFinite(n)?n:0;      // 都定不了时用批次时间兜底
};

export function mergeFloors(existing,incoming,{batchAt=0,storedBatchAt=0}={}){
  const by=new Map();
  for(const f of existing||[])by.set(String(f.floor),{...f});
  let fresh=0,edited=0,stale=0;
  for(const f of incoming||[]){
    const key=String(f.floor);
    const old=by.get(key);
    if(!old){by.set(key,{...f,capturedAt:f.capturedAt||Date.now()});fresh++;continue;}
    // 真实采集记录里楼层的 capturedAt 常为空，此时用批次时间兜底，否则陈旧保护失效
    const inAt=tsOf(f,batchAt), oldAt=tsOf(old,storedBatchAt);
    const sameText=String(old.text||'')===String(f.text||'');
    if(sameText){if(Array.isArray(old.history)&&!Array.isArray(f.history))by.set(key,{...f,history:old.history});continue;}
    // 只有「双方都有时间戳且来件不旧」才覆盖；存档侧时间未知时保守保留（换写方那一刻尤其重要）
    if(oldAt===0||inAt<oldAt){stale++;continue;}
    const history=Array.isArray(old.history)?old.history.slice():[];
    history.push({text:old.text||'',capturedAt:old.capturedAt||null,editedAt:old.editedAt||null});
    by.set(key,{...old,...f,history});
    edited++;
  }
  const floors=[...by.values()].sort((a,b)=>(a.floor??1e12)-(b.floor??1e12));
  return {floors,fresh,edited,stale};
}

// 阅读器遇到无效网址会整份存档读取失败（P12），所以入库前就规范化
export function normalizeUrl(thread){
  const url=String(thread.url||'').trim();
  if(/^https?:\/\/[^\s]+$/.test(url))return url;
  const tid=String(thread.tid||''),fid=String(thread.fid||'');
  if(TID_RE.test(tid)&&TID_RE.test(fid))return `https://bbs.my0511.com/f${fid}b-t${tid}z`;
  throw new Error(`帖子 ${tid} 网址无效且无法推导`);
}

export function validateBatch(batch){
  if(!batch||typeof batch!=='object')throw new Error('批次不是对象');
  if(typeof batch.batchId!=='string'||!BATCH_RE.test(batch.batchId))throw new Error(`批次号非法：${batch.batchId}`);
  if(!Array.isArray(batch.threads))throw new Error('批次 threads 必须是数组');
  if(batch.threads.length>500)throw new Error('单批帖子过多');
  for(const t of batch.threads){
    if(!t||typeof t!=='object')throw new Error('帖子条目不是对象');
    if(!TID_RE.test(String(t.tid||'')))throw new Error(`帖子号非法：${t.tid}`);   // P4
    if(t.fid!=null&&String(t.fid)!==''&&!TID_RE.test(String(t.fid)))throw new Error(`版块号非法：${t.fid}`);
    if(!Array.isArray(t.floors))throw new Error(`帖子 ${t.tid} 的楼层不是数组`);
    for(const f of t.floors){
      if(!Number.isFinite(Number(f.floor))||Number(f.floor)<0)throw new Error(`帖子 ${t.tid} 楼层号非法`);
      if(f.text!=null&&String(f.text).length>200000)throw new Error(`帖子 ${t.tid} 楼层正文过长`);
    }
    normalizeUrl(t);                     // 网址不合法且推不出来：整批拒收，避免污染存档（P12）
  }
  return true;
}

// 单写者租约：Agent 在 _data/writer.json 上取租，扩展在批次模式下不得写 _data（P10）
export async function acquireWriter(archiveRoot,{owner='agent',ttlMs=120000,pid=process.pid}={}){
  const dataDir=join(archiveRoot,DATA);
  const path=join(dataDir,'writer.json');
  await ensureDir(dataDir);
  const cur=await readJsonStrict(path,{missing:null});   // 严格：损坏的租约也不能当作没租约
  const now=Date.now();
  const holderAlive=(()=>{
    if(!cur)return false;
    const p=Number(cur.pid);
    if(!Number.isFinite(p)||p<=0)return Number(cur.at)+Number(cur.ttlMs||ttlMs)>now;  // 没记 pid（扩展写的）只看租期
    try{process.kill(p,0);return true;}catch(e){return false;}
  })();
  const held=cur&&holderAlive&&Number(cur.at)+Number(cur.ttlMs||ttlMs)>now;
  const mine=cur&&cur.owner===owner&&Number(cur.pid)===Number(pid);
  if(held&&!mine){
    throw new Error(`_data 已被 ${cur.owner}（pid ${cur.pid}）占用，拒绝成为第二个写入方`);
  }
  const write=()=>writeAtomic(path,JSON.stringify({owner,pid,at:Date.now(),ttlMs}));
  await write();
  return {path,lease:{owner,pid,ttlMs},async touch(){try{await write();}catch(e){}},
    async release(){try{await unlink(path);}catch(e){}}};
}

export function createMerger(archiveRoot,{sourceId,logger=()=>{}}={}){
  const dataDir=join(archiveRoot,DATA);
  const threadsDir=join(dataDir,'threads');
  const journalDir=join(dataDir,'journal');
  const manifestPath=join(dataDir,'manifest.json');
  const stateDir=join(archiveRoot,'_batches');
  const pendingDir=join(stateDir,'pending');
  const doneDir=join(stateDir,'done');
  const ackPath=join(stateDir,'acked.log');
  const rlPath=join(stateDir,'ratelimit.json');

  let cache=null;
  let draining=false;                       // P2 重入锁
  let acked=null;                           // P5 追加日志 + 内存集合
  const stats={batches:0,threads:0,floorsFresh:0,floorsEdited:0,floorsStale:0,manifestWrites:0};

  const stamp=async(p)=>{try{const s=await stat(p);return s.size+':'+Math.round(s.mtimeMs);}catch(e){return 'missing';}};

  // P7：清单读失败绝不新建覆盖。只有「文件不存在且没有任何帖子文件」才允许初始化。
  async function loadManifest(){
    const s=await stamp(manifestPath);
    if(cache&&cache.stamp===s)return cache.manifest;
    const existing=await readJsonStrict(manifestPath,{missing:null});
    if(existing===null){
      let threadCount=0;
      try{threadCount=(await readdir(threadsDir)).filter(n=>n.endsWith('.json')).length;}catch(e){threadCount=0;}
      if(threadCount>0)throw new ArchiveReadError(manifestPath,`清单缺失但已有 ${threadCount} 个帖子文件，拒绝重建索引`);
      const fresh={format:'my0511-archive-data',formatVersion:1,sourceId:sourceId||'agent-batch',seq:0,generation:1,
        coverage:'partial',threads:{},journal:{files:[],firstSeq:0},updatedAt:nowISO()};
      cache={stamp:'missing',manifest:fresh};
      await ensureDir(dataDir);
      await writeAtomic(join(dataDir,'source.json'),JSON.stringify({format:'my0511-archive-data',
        formatVersion:1,sourceId:fresh.sourceId}));
      return fresh;
    }
    if(existing.format!=='my0511-archive-data'||existing.formatVersion!==1)
      throw new ArchiveReadError(manifestPath,'格式或版本不符');
    if(!existing.threads||typeof existing.threads!=='object')
      throw new ArchiveReadError(manifestPath,'缺少 threads 索引');
    // 老的存档可能没有 source.json（扩展端只有 publish 时才写），补一份，否则阅读器读不了
    try{ await readFile(join(dataDir,'source.json'),'utf8'); }
    catch(e){
      if(e.code==='ENOENT'){ await ensureDir(dataDir);
        await writeAtomic(join(dataDir,'source.json'),JSON.stringify({format:'my0511-archive-data',
          formatVersion:1,sourceId:existing.sourceId||sourceId||'agent-batch'})); }
    }
    await reconcile(existing);              // 崩溃后：用 journal 补 seq 与缺失索引
    cache={stamp:await stamp(manifestPath),manifest:existing};
    return existing;
  }

  // 崩溃对账：journal 是先行写；清单若落后，用 journal 的 seq 与 tid 补齐索引。
  async function journalTailSeq(){
    // 只读最后一个 journal 文件的尾部，避免启动时全量扫描
    let names=[];
    try{names=(await readdir(journalDir)).filter(n=>n.endsWith('.jsonl')).sort();}catch(e){return {maxSeq:0,lastName:null};}
    if(!names.length)return {maxSeq:0,lastName:null};
    const path=join(journalDir,names[names.length-1]);
    try{
      const fh=await open(path,'r');
      try{
        const st=await fh.stat();
        const len=Math.min(4096,st.size);
        const buf=Buffer.alloc(len);
        await fh.read(buf,0,len,Math.max(0,st.size-len));
        const lines=buf.toString('utf8').split('\n').filter(Boolean);
        const last=JSON.parse(lines[lines.length-1]);
        return {maxSeq:Number(last.seq)||0,lastName:names[names.length-1],hadNewline:true};
      }finally{await fh.close();}
    }catch(e){return {maxSeq:0,lastName:names[names.length-1],broken:true};}  // 尾读失败：走全量对账，绝不编造序号
  }

  // 崩溃对账：journal 先行写、逐帖 JSON 先行写都可能领先于清单。
  // 以磁盘为准重建缺失条目，并补上校验值/完整性，最后落盘（否则内存修好、文件还是旧的）。
  async function reconcile(manifest){
    let maxSeq=Number(manifest.seq)||0;
    const tail=await journalTailSeq();
    if(tail.maxSeq>maxSeq)maxSeq=tail.maxSeq;

    let names=[];
    try{names=(await readdir(threadsDir)).filter(n=>n.endsWith('.json'));}catch(e){names=[];}
    const known=Object.keys(manifest.threads||{}).length;
    const stale=tail.broken||names.length>known||maxSeq>Number(manifest.seq);
    if(!stale)return false;

    // journal 里每帖的最新 seq / md 信息（tail 之后的部分也要）
    const journalInfo=new Map();
    try{
      for(const f of (await readdir(journalDir)).filter(n=>n.endsWith('.jsonl')).sort()){
        const txt=await readFile(join(journalDir,f),'utf8');
        for(const line of txt.split('\n')){
          if(!line)continue;
          let e;try{e=JSON.parse(line);}catch(x){continue;}
          const sq=Number(e.seq);
          if(Number.isSafeInteger(sq)&&sq>maxSeq)maxSeq=sq;     // 半行/垃圾行不能污染序号
          if(e.type==='thread')journalInfo.set(String(e.tid),e);
        }
      }
    }catch(e){}

    let repaired=0;
    for(const n of names){
      const tid=n.replace(/\.json$/,'');
      if(!TID_RE.test(tid))continue;
      const prev=manifest.threads[tid];
      const info=journalInfo.get(tid);
      const prevSeq=Number(prev?.seq)||0;
      if(prev&&(!info||Number(info.seq)<=prevSeq))continue;      // 清单已是最新
      let txt=null,rec=null;
      try{txt=await readFile(join(threadsDir,n),'utf8');rec=JSON.parse(txt);}
      catch(e){continue;}                                        // 读不了就留给下次
      if(!rec||rec.format&&rec.format!=='my0511-archive-data')continue;

      let mf=rec.mdFile??null, ms=rec.mdSha256??null;
      if(mf){
        try{ms=sha(await readFile(join(archiveRoot,mf)));}
        catch(e){if(e.code==='ENOENT'){mf=null;ms=null;}}
      }
      const p=prev||{};
      manifest.threads[tid]={...p,revision:rec.revision??p.revision??1,seq:Number(info?.seq)||maxSeq,
        jsonFile:`threads/${tid}.json`,jsonSha256:sha(Buffer.from(txt)),
        capturedAt:rec.capturedAt??p.capturedAt??null,writtenAt:rec.writtenAt??p.writtenAt??null,
        floorCount:rec.floorCount??rec.floors?.length??0,
        maxFloor:rec.floors?.length?rec.floors[rec.floors.length-1].floor:(p.maxFloor??0),
        complete:rec.complete!==false,capture:rec.capture??p.capture??null,lastFailure:null,
        mdFile:mf,mdSha256:ms};
      repaired++;
    }
    if(Number.isSafeInteger(maxSeq)&&maxSeq>Number(manifest.seq))manifest.seq=maxSeq;
    if(repaired||maxSeq>Number(manifest.seq)){
      manifest.updatedAt=nowISO();
      await ensureDir(dataDir);
      await writeAtomic(manifestPath,JSON.stringify(manifest));   // 对账结果必须落盘
      cache={stamp:await stamp(manifestPath),manifest};
    }
    if(repaired)logger('reconcile',{repaired});
    return repaired>0;
  }

  async function appendLine(path,line){
    const fh=await open(path,'a');
    try{await fh.write(line);}finally{await fh.close();}
  }

  // P5：确认记录走追加日志，重启后重建成集合；不随内存淘汰丢窗口
  async function loadAcked(){
    if(acked)return acked;
    acked=new Set();
    try{
      const txt=await readFile(ackPath,'utf8');
      for(const line of txt.split('\n'))if(line)acked.add(line.trim());
    }catch(e){if(e.code!=='ENOENT')throw e;}
    return acked;
  }

  async function applyThread(manifest,thread,batch){
    const tid=String(thread.tid);
    if(!TID_RE.test(tid))throw new Error(`帖子号非法：${tid}`);
    const path=join(threadsDir,tid+'.json');
    const existing=await readJsonStrict(path,{missing:null});     // P6：读失败直接抛，留队
    if(existing&&existing.format&&existing.format!=='my0511-archive-data')
      throw new ArchiveReadError(path,'格式不符');
    // 已应用过这一批：跳过，序号与版本号都不再前进（P1/P13）
    const marks=Array.isArray(existing?.batchMarks)?existing.batchMarks:[];
    if(marks.includes(batch.batchId))return {tid,skipped:true};

    const batchAt=Number(batch.createdAt)||0;
    const {floors,fresh,edited,stale}=mergeFloors(existing?.floors,thread.floors,
      {batchAt,storedBatchAt:Number(existing?.lastBatchAt)||Date.parse(existing?.capturedAt)||0});
    const revision=(Number(existing?.revision)||0)+1;
    const seq=++manifest.seq;
    const record={
      ...(existing||{}),...(thread.fields||{}),
      format:'my0511-archive-data',formatVersion:1,sourceId:manifest.sourceId,
      tid,fid:String(thread.fid||existing?.fid||''),title:thread.title||existing?.title||'',
      url:normalizeUrl(thread),revision,writtenAt:nowISO(),
      capturedAt:thread.capturedAt||existing?.capturedAt||nowISO(),
      floorCount:floors.length,floors,
      lastBatchAt:Math.max(batchAt,Number(existing?.lastBatchAt)||0),
      batchMarks:[...marks,batch.batchId].slice(-50)
    };
    // 入队先于 Markdown 写入：Markdown 可能没写成功，校验值也可能对不上。
    // 以磁盘为准核对，别把悬空引用写进归档。
    let mdFile=thread.mdFile||existing?.mdFile||null,
        mdSha=thread.mdSha256||existing?.mdSha256||null, mdState='ok';
    if(mdFile){
      try{
        const buf=await readFile(join(archiveRoot,mdFile));
        const actual=sha(buf);
        if(!mdSha||mdSha!==actual){ mdSha=actual; mdState=mdSha&&record.mdSha256?'mismatch':'computed'; }
      }catch(e){
        if(e.code==='ENOENT'){ mdFile=null; mdSha=null; mdState='missing'; }
      }
    }
    record.mdFile=mdFile; record.mdSha256=mdSha;
    const jsonText=JSON.stringify(record);
    await ensureDir(threadsDir);
    await writeAtomic(path,jsonText);                    // 边界①：逐帖 JSON（自带 batchId 戳）
    await journalAppend(manifest,{seq,gen:manifest.generation||1,at:record.writtenAt,type:'thread',
      tid,revision,batchId:batch.batchId,mdFile,mdSha256:mdSha,
      mdState,jsonSha256:sha(jsonText),
      complete:thread.complete!==false});                 // 边界②：journal 追加
    const prevEntry=manifest.threads[tid]||{};
    manifest.threads[tid]={...prevEntry,revision,seq,mdFile,mdSha256:mdSha,
      jsonFile:`threads/${tid}.json`,jsonSha256:sha(jsonText),
      capturedAt:record.capturedAt,writtenAt:record.writtenAt,floorCount:floors.length,
      maxFloor:floors.length?floors[floors.length-1].floor:0,complete:thread.complete!==false,
      capture:thread.capture||prevEntry.capture||null,lastFailure:null};
    stats.floorsFresh+=fresh;stats.floorsEdited+=edited;stats.floorsStale+=stale;stats.threads++;
    return {tid,revision,seq,fresh,edited,stale};
  }

  async function journalAppend(manifest,entry){
    await ensureDir(journalDir);
    let files=manifest.journal?.files||[];
    try{
      const onDisk=(await readdir(journalDir)).filter(n=>n.endsWith('.jsonl')).sort();
      const known=new Set(files.map(f=>f.name));
      for(const n of onDisk)if(!known.has(n))files=[...files,{name:n,firstSeq:0}];
    }catch(e){}
    let cur=files[files.length-1];
    if(!cur){cur={name:'000001.jsonl',firstSeq:entry.seq};files.push(cur);manifest.journal={files,firstSeq:entry.seq};}
    await appendLine(join(journalDir,cur.name),JSON.stringify(entry)+'\n');   // P8：追加，不重写
    cur.lastSeq=entry.seq;
    manifest.journal.files=files;
    manifest.journal.firstSeq=files[0].firstSeq;
  }

  // 持久限流：窗口与计数写盘，重启不清零
  async function rateCheck({maxBatches=120,windowMs=60000}={}){
    const now=Date.now();
    let rl=null;
    try{rl=JSON.parse(await readFile(rlPath,'utf8'));}catch(e){rl=null;}
    if(!rl||now-Number(rl.start||0)>windowMs)rl={start:now,count:0};
    if(rl.count>=maxBatches)return {ok:false,retryAfter:Math.max(0,windowMs-(now-rl.start))};
    rl.count++;
    await ensureDir(stateDir);
    await writeAtomic(rlPath,JSON.stringify(rl));
    return {ok:true};
  }

  async function applyBatch(batch){
    try{validateBatch(batch);}
    catch(e){return {batchId:String(batch?.batchId||'?'),rejected:true,error:String(e.message||e),threads:0};}
    const done=await loadAcked();
    if(done.has(batch.batchId))return {batchId:batch.batchId,skipped:true,threads:0};
    const manifest=await loadManifest();
    const results=[];
    for(const t of batch.threads)results.push(await applyThread(manifest,t,batch));
    // 边界④：manifest 落盘（提交点，沿用既有语义）
    manifest.updatedAt=nowISO();
    if(batch.sourceId&&!manifest.sourceId)manifest.sourceId=batch.sourceId;
    // coverage 表示「整份存档是否被完整扫过」，不是「每条都完整」。
    // 已经 full 的存档不能被增量采集降级；未 full 的可以因数据齐全而升上去。
    if(manifest.coverage!=='full'){
      const entries=Object.values(manifest.threads);
      if(entries.length&&entries.every(e=>e.complete!==false))manifest.coverage='full';
      else manifest.coverage='partial';
    }
    const text=JSON.stringify(manifest);
    await ensureDir(dataDir);
    await writeAtomic(manifestPath,text);
    stats.manifestWrites++;stats.batches++;
    cache={stamp:await stamp(manifestPath),manifest};
    // 边界⑤：确认日志（追加，幂等窗口不淘汰）
    await ensureDir(stateDir);
    await appendLine(ackPath,batch.batchId+'\n');
    done.add(batch.batchId);
    try{
      await writeAtomic(join(stateDir,'state.json'),JSON.stringify({acked:[...done].slice(-5000),
        cursor:manifest.seq,batches:(Number(manifest.seq)||0)>0?stats.batches:stats.batches}));
    }catch(e){}
    logger('batch',{batchId:batch.batchId,threads:results.length,seq:manifest.seq});
    return {batchId:batch.batchId,skipped:false,threads:results.length,seq:manifest.seq};
  }

  async function heartbeat(){
    try{await ensureDir(stateDir);await writeAtomic(join(stateDir,'agent.ready'),JSON.stringify({at:nowISO(),pid:process.pid}));}catch(e){}
  }

  // P2：drain 不可重入。重叠调用立刻返回 busy，不做任何写入。
  async function drain({limit=200,rate}={}){
    if(draining)return {processed:0,results:[],busy:true};
    draining=true;
    try{
      const rl=await rateCheck(rate||{});
      if(!rl.ok)return {processed:0,results:[],throttled:rl.retryAfter};
      await ensureDir(pendingDir);await ensureDir(doneDir);
      let names=[];
      try{names=(await readdir(pendingDir)).filter(n=>n.endsWith('.json'));}catch(e){return {processed:0,results:[]};}
      const metas=[];const results=[];
      for(const n of names){
        let b=null;
        try{b=await readJsonStrict(join(pendingDir,n),{missing:null});}
        catch(e){results.push({batchId:n,error:String(e.message||e)});continue;}   // 坏文件留队
        if(!b)continue;
        metas.push({name:n,b,at:Number(b.createdAt)||0,id:String(b.batchId||n)});
      }
      metas.sort((x,y)=>x.at-y.at||x.id.localeCompare(y.id));
      for(const m of metas.slice(0,limit)){
        try{
          const r=await applyBatch(m.b);
          if(r.rejected){results.push({batchId:m.id,error:r.error,rejected:true});continue;}  // 留队
          results.push(r);
          await rename(join(pendingDir,m.name),join(doneDir,m.name)).catch(()=>{});
        }catch(e){
          results.push({batchId:m.id,error:String(e.message||e)});   // 留队重试
        }
      }
      await heartbeat();
      return {processed:results.filter(r=>!r.error).length,results};
    }finally{draining=false;}
  }

  async function backlog(){
    try{return (await readdir(pendingDir)).filter(n=>n.endsWith('.json')).length;}catch(e){return 0;}
  }

  // 日志轮转：done/ 里的旧批次定期清理（保留 days 天），acked.log 同步压缩
  async function rotate({days=14,keepAcked=50000}={}){
    const cutoff=Date.now()-days*86400000;
    let removed=0;
    try{
      for(const n of await readdir(doneDir)){
        const p=join(doneDir,n);
        const s=await stat(p);
        if(s.mtimeMs<cutoff){await unlink(p);removed++;}
      }
    }catch(e){/* 目录不存在 */}
    try{
      const lines=(await readFile(ackPath,'utf8')).split('\n').filter(Boolean);
      if(lines.length>keepAcked){await writeAtomic(ackPath,lines.slice(-keepAcked).join('\n')+'\n');acked=new Set(lines.slice(-keepAcked));}
    }catch(e){}
    return {removed};
  }

  return {applyBatch,drain,backlog,heartbeat,rotate,validateBatch,stats:()=>({...stats}),
    _loadManifest:loadManifest,_paths:{dataDir,pendingDir,doneDir,ackPath,manifestPath}};
}
