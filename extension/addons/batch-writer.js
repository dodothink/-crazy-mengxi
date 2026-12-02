// 阶段一（扩展侧）：只负责采集 + 把小批次落到 _batches/pending/。
// 不做合并、不写清单、不维护索引——那些交给 Agent。
// 批次 ID 在创建时生成并固定，重试沿用同一个 ID，Agent 据此幂等去重。
var BatchWriter=(()=>{
 const DEFAULTS={batchSize:20,maxPending:2000};

 function makeId(at){
  const t=(at||Date.now()).toString(36);
  const r=Math.random().toString(36).slice(2,8);
  return `b${t}-${r}`;
 }

 // pending：当前积压批次数，由调用方从目录读出来后传入（避免在这里碰文件系统）
 function create(options={}){
  const cfg={...DEFAULTS,...options};
  let buffer=[];let id=null;let createdAt=0;

  function current(){
   if(!id){id=makeId();createdAt=Date.now();}
   return {batchId:id,sourceId:cfg.sourceId||'local',createdAt};
  }

  // 加入一个帖子（已含楼层与 Markdown 校验值）；返回该发出的批次或 null
  function add(thread,pending=0){
   if(pending>=cfg.maxPending)throw new Error(`积压已达上限 ${cfg.maxPending} 批，暂停入队，等 Agent 消费`);
   buffer.push(thread);
   if(buffer.length>=cfg.batchSize)return flush();
   return null;
  }

  function flush(){
   if(!buffer.length)return null;
   const head=current();
   const batch={...head,threads:buffer};
   buffer=[];id=null;createdAt=0;
   return batch;
  }

  function size(){return buffer.length;}
  return {add,flush,size,config:cfg};
 }

 return {create,makeId,DEFAULTS};
})();
