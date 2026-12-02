if(document.getElementById('coreControl'))document.getElementById('coreControl').onclick=()=>aiAct(async()=>{await aiRefresh();const box=document.getElementById('localPostRecords');box.hidden=!box.hidden;box.textContent=(aiLatest.posts||[]).map(p=>'帖子 '+p.tid+' · '+p.status+(p.error?' · '+p.error:'')).join('\n')||'暂无发表记录';});
const ai$=id=>document.getElementById(id);let aiLatest,threads=[],browserThreads=[],localThreads=[],archiveOffset=0,archiveQuery="";
async function aiSend(m){const r=await chrome.runtime.sendMessage(m);if(!r?.ok)throw new Error(r?.error||'后台没有响应');return r;}
async function aiRefresh(){aiLatest=await aiSend({type:'ADDON_STATUS'});
 const conn=ai$('connection');if(conn)conn.textContent=aiLatest.agentConnectedAt?'最近连接：'+TimeFmt.fmt(aiLatest.agentConnectedAt):'尚未连接本地服务';
}
async function aiAct(fn){const n=ai$('aiNotice');if(n)n.textContent='';try{await fn();}catch(e){if(n)n.textContent=e.message;}}
ai$('pair').onclick=()=>aiAct(async()=>{await aiSend({type:'ADDON_PAIR',code:ai$('pairCode').value});ai$('pairCode').value='';await aiRefresh();await loadSettings();});ai$('sync').onclick=()=>aiAct(async()=>{await aiSend({type:'ADDON_SYNC'});await aiRefresh();});
let generatedDrafts={short:'',normal:''},generatedFor='';
async function applyGenerated(kind){
 const key=ai$('threads').value,t=selectedThread(),text=generatedDrafts[kind];
 if(!text||!t||key!==generatedFor)throw new Error('请先为当前帖子生成草稿');
 await aiSend({type:'ADDON_INVALIDATE_APPROVAL',tid:t.tid});
 if(ai$('threads').value!==key)return;
 ai$('draft').value=text;ai$('aiNotice').textContent='回复草稿已填入，可直接修改、发送手机审核或填入论坛回复框。';
}
ai$('useShort').onclick=()=>aiAct(()=>applyGenerated('short'));
ai$('useNormal').onclick=()=>aiAct(()=>applyGenerated('normal'));
ai$('generate').onclick=()=>aiAct(async()=>{
 const t=selectedThread();if(!t)throw new Error('先选择已存档帖子');
 const key=ai$('threads').value,oldDraft=ai$('draft').value;
 ai$('generate').disabled=true;
 try{
  const prompt=Drafts.request(ai$('prompt').value);
  const r=await aiSend(t.source==='local'?{type:'ADDON_ARCHIVE_AI',id:t.id,prompt}:{type:'ADDON_AI',tid:t.tid,prompt});
  if(ai$('threads').value!==key){ai$('aiNotice').textContent='已切换帖子，本次结果没有填入其他帖子的回复框。';return;}
  ai$('analysis').textContent=r.text.replace(/<reply-short>/gi,'简短回复：').replace(/<reply-normal>/gi,'普通回复：').replace(/<\/reply-(short|normal)>/gi,'');
  generatedDrafts=Drafts.extract(r.text);generatedFor=key;
  ai$('useShort').hidden=!generatedDrafts.short;ai$('useNormal').hidden=!generatedDrafts.normal;
  ai$('draftChoices').hidden=!generatedDrafts.short&&!generatedDrafts.normal;
  const choice=generatedDrafts.normal?'normal':generatedDrafts.short?'short':null;
  if(!choice){ai$('aiNotice').textContent='AI 未返回可识别的独立草稿，请从上方结果复制所需正文，或重新生成。';return;}
  if(Drafts.canFill(key,ai$('threads').value,oldDraft,ai$('draft').value)){
   await aiSend({type:'ADDON_INVALIDATE_APPROVAL',tid:t.tid});
   if(Drafts.canFill(key,ai$('threads').value,oldDraft,ai$('draft').value)){ai$('draft').value=generatedDrafts[choice];ai$('aiNotice').textContent='已自动填入'+(choice==='normal'?'普通版':'简短版')+'回复，可直接编辑；也可用按钮切换版本。';}
  }else ai$('aiNotice').textContent='新草稿已生成，保留了你正在编辑的内容。点击下方版本按钮可替换。';
 }finally{ai$('generate').disabled=false;}
});
function draftMessage(){const t=selectedThread();if(!t||!ai$('draft').value.trim())throw new Error('请选择帖子并填写草稿');return {tid:String(t.tid),fid:String(t.thread.fid),message:ai$('draft').value};}
ai$('adopt').onclick=()=>aiAct(async()=>{await aiSend({type:'ADDON_ADOPT',...draftMessage()});ai$('aiNotice').textContent='已打开论坛回复页，正在等待页面加载并填入。请在论坛检查正文，最终由你点击发表。';});ai$('approval').onclick=()=>aiAct(async()=>{await aiSend({type:'ADDON_APPROVAL',...draftMessage()});ai$('aiNotice').textContent='已发送手机草稿审批。';});
aiAct(async()=>{await aiRefresh();const r=await aiSend({type:'ADDON_LIST'});browserThreads=r.list;renderThreads();await loadArchives().catch(e=>{ai$('archiveStatus').textContent=e.message;});});

ai$('draft').addEventListener('input',()=>{if(ai$('threads').value)aiAct(()=>aiSend({type:'ADDON_INVALIDATE_APPROVAL',tid:selectedThread()?.tid}));});

function showSettings(r){
 ai$('settingsStatus').textContent=`Kimi：${r.kimiConfigured?'已配置':'未配置'} · OpenRouter：${r.openrouterConfigured?'已配置':'未配置'} · Telegram：${r.telegramConfigured?(r.telegramBound?'已绑定':'待绑定'):'未配置'}`;
 ai$('bindingCommand').hidden=ai$('copyBinding').hidden=!r.bindCode;
 ai$('bindingCommand').value=r.bindCode?'/start '+r.bindCode:'';
 ai$('bindingHelp').textContent=r.bindCode?'打开你自己的 Telegram 机器人，发送下方命令。绑定码 15 分钟有效，请勿分享。':r.telegramBound?'已绑定本人私人账号。':'保存 Token 后生成绑定码，或点击「生成新的绑定码」。';
 ai$('renewBind').disabled=!r.telegramConfigured||r.telegramBound;
}
async function loadSettings(){showSettings(await aiSend({type:'ADDON_SETTINGS',action:'status'}));}
ai$('loadSettings').onclick=()=>aiAct(loadSettings);
ai$('renewBind').onclick=()=>aiAct(async()=>showSettings(await aiSend({type:'ADDON_SETTINGS',action:'renew'})));
ai$('saveSettings').onclick=()=>aiAct(async()=>{
 ai$('saveSettings').disabled=true;
 try{const r=await aiSend({type:'ADDON_SETTINGS',action:'save',kimiKey:ai$('kimiKey').value,openrouterKey:ai$('openrouterKey').value,telegramToken:ai$('telegramToken').value});ai$('kimiKey').value='';ai$('openrouterKey').value='';ai$('telegramToken').value='';showSettings(r);ai$('aiNotice').textContent='已保存到本机。配置状态表示已保存，不代表外部认证已验证。';}
 finally{ai$('saveSettings').disabled=false;}
});
ai$('copyBinding').onclick=()=>aiAct(async()=>{await navigator.clipboard.writeText(ai$('bindingCommand').value);ai$('aiNotice').textContent='已复制，在自己的机器人私聊中发送即可。';});
loadSettings().catch(()=>{});

function selectedThread(){return threads.find(t=>(t.source==='local'?'local:'+t.id:String(t.tid))===ai$('threads').value);}
function renderThreads(){const current=ai$('threads').value;threads=[...browserThreads,...localThreads];ai$('threads').replaceChildren(new Option('请选择',''));for(const t of threads){const option=new Option((t.source==='local'?'本机文件 · ':'浏览器 · ')+(t.thread.title||t.tid),t.source==='local'?'local:'+t.id:String(t.tid));ai$('threads').append(option);}if([...ai$('threads').options].some(o=>o.value===current))ai$('threads').value=current;}
async function loadArchives(refresh=false,more=false){const query=ai$('archiveSearch').value.trim();const offset=more&&query===archiveQuery?archiveOffset:0;const r=await aiSend({type:'ADDON_ARCHIVES',query,offset,refresh});const incoming=r.items.map(t=>({...t,source:'local',thread:{title:t.title,fid:t.fid,url:t.url}}));localThreads=offset?[...localThreads,...incoming]:incoming;archiveQuery=query;archiveOffset=offset+r.items.length;renderThreads();ai$('archiveStatus').textContent=`本机目录：${r.directory}\n机读存档 v1 · ${r.reader?.coverage==='full'?'覆盖全部':'覆盖部分'} · 已校验 ${r.total} 帖 · 不完整或完整性未知 ${r.reader?.incomplete||0} 帖 · 不可用 ${r.skipped} 帖。匹配 ${r.matched} 帖，已显示 ${localThreads.length} 帖。`;ai$('moreArchives').hidden=!r.hasMore;}
ai$('searchArchives').onclick=()=>aiAct(()=>loadArchives());
ai$('scanArchives').onclick=()=>aiAct(async()=>{ai$('scanArchives').disabled=true;try{await loadArchives(true);}finally{ai$('scanArchives').disabled=false;}});
ai$('moreArchives').onclick=()=>aiAct(()=>loadArchives(false,true));
ai$('archiveSearch').onkeydown=e=>{if(e.key==='Enter')aiAct(()=>loadArchives());};
ai$('previewArchive').onclick=()=>aiAct(async()=>{const t=selectedThread();if(!t)throw new Error('请选择帖子');if(t.source!=='local')throw new Error('请选择带“本机文件”标记的存档');const r=await aiSend({type:'ADDON_ARCHIVE',id:t.id});ai$('archivePreview').textContent=r.text+(r.truncated?'\n\n（预览仅显示前 60000 字符，原文件未修改）':'');ai$('archivePreview').parentElement.open=true;});
ai$('threads').addEventListener('change',()=>{generatedDrafts={short:'',normal:''};generatedFor='';ai$('draftChoices').hidden=true;ai$('archivePreview').textContent='';ai$('analysis').textContent='';ai$('draft').value='';});

let autoState={enabled:false,task:null};
function showAuto(r){
 autoState=r;const t=r.task;
 ai$('autoReplyToggle').setAttribute('aria-pressed',String(r.enabled));
 ai$('autoReplyToggle').textContent=r.enabled?'超时自动发表 · 已开启（5 分钟无回复即发表）':'逐条确认后发送 · 超时不发表';ai$('autoReplyToggle').disabled=false;
 const active=t&&['waiting_notice','countdown','claiming','sending'].includes(t.state);
 ai$('cancelAutoReply').hidden=!active;
 let text=r.enabled?'已开启。新跟踪草稿自动送审，通知送达后计时；手动草稿需点击送审。':'已关闭，所有回复由你在论坛确认发表。';
 if(t){
  const prefix='帖子 '+t.tid+' · ';
  if(t.state==='waiting_notice')text=prefix+'等待手机通知确认送达，尚未开始倒计时';
  else if(t.state==='countdown'){const seconds=Math.max(0,Math.ceil((t.dueAt-Date.now())/1000));text=prefix+(seconds?'剩余 '+Math.floor(seconds/60)+' 分 '+seconds%60+' 秒':'倒计时已结束，正在检查手机审核结果');}
  else if(['claiming','sending'].includes(t.state))text=prefix+'正在检查并尝试发表；已提交的内容无法撤回';
  else if(t.state==='done')text=prefix+'已确认发表成功';
  else text=prefix+(t.reason||'已停止，请查看发帖记录');
 }
 ai$('autoReplyStatus').textContent=text;
}
async function refreshAuto(){showAuto(await aiSend({type:'ADDON_AUTO_STATUS'}));}
ai$('autoReplyToggle').onclick=()=>aiAct(async()=>{
 ai$('autoReplyToggle').disabled=true;
 try{showAuto(await aiSend({type:'ADDON_AUTO_SET',enabled:!autoState.enabled}));}
 finally{ai$('autoReplyToggle').disabled=false;}
});
ai$('cancelAutoReply').onclick=()=>aiAct(async()=>showAuto(await aiSend({type:'ADDON_AUTO_CANCEL'})));
ai$('approval').onclick=()=>aiAct(async()=>{
 ai$('approval').disabled=true;
 try{const r=await aiSend({type:'ADDON_APPROVAL',...draftMessage()});ai$('aiNotice').textContent=r.automatic?'审核通知已排队；确认送达后开始 5 分钟倒计时。':'手机审核已排队，仅采用草稿，不自动发表。';await refreshAuto();}
 finally{ai$('approval').disabled=false;}
});
refreshAuto().catch(()=>{});
setInterval(()=>{if(!document.hidden)refreshAuto().catch(()=>{ai$('autoReplyStatus').textContent='无法读取任务状态，请重新打开工作台；需要时暂停发帖。';});},1000);

// 插件角色：采集端 / 回复端 / 未设置（页面通过消息读写，AddonState 只在后台存在）
(function roleUI(){
 const sel=document.getElementById('roleSelect');if(!sel)return;
 const status=document.getElementById('roleStatus');
 const label=v=>v==='collector'?'采集端':v==='responder'?'回复端':'未设置（与纯插件版一致）';
 (async()=>{
  try{const r=await aiSend({type:'ADDON_ROLE_GET'});sel.value=r||'';status.textContent='当前：'+label(r);}
  catch(e){status.textContent='读取角色失败：'+e.message;}
 })();
 document.getElementById('roleSave').onclick=()=>aiAct(async()=>{
  const btn=document.getElementById('roleSave');btn.disabled=true;
  try{
   const v=sel.value||null;
   await aiSend({type:'ADDON_ROLE_SET',role:v});
   status.textContent='已保存：'+label(v)+'。重新加载扩展后完全生效。';
  }catch(e){status.textContent='保存失败：'+e.message;}
  finally{btn.disabled=false;}
 });
})();

// 采集日志：读取 background 写入的 collectLog / collectStats
(function collectLogUI(){
 const el=id=>document.getElementById(id);
 if(!el('logList'))return;
 const pad=n=>String(n).padStart(2,'0');
 const fmt=ts=>{const d=new Date(ts+8*3600000);return `${pad(d.getUTCMonth()+1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;};
 async function render(){
  const d=await chrome.storage.local.get(['collectLog','collectStats','gapMult']);
  const list=d.collectLog||[], stats=d.collectStats||{}, mult=d.gapMult||1;
  const hours=Object.keys(stats).sort().slice(-24);
  const t=hours.reduce((a,h)=>{const x=stats[h];a.ok+=x.ok||0;a.s503+=x.s503||0;a.other+=(x.challenge||0)+(x.net||0)+(x.other||0);return a;},{ok:0,s503:0,other:0});
  el('logSummary').textContent=`最近 24 小时：成功 ${t.ok} 次 · 503 ${t.s503} 次 · 其他失败 ${t.other} 次 · 当前间隔 ${mult}×（基准 20~30 秒）`;
  el('logList').textContent=list.slice(-40).reverse().map(e=>{
   const flag=e.ok?'✓':(e.status===503?'503':(e.challenge?'验证':(e.net?'网络':'失败')));
   const page=e.url?String(e.url).split('/').pop().slice(0,26):'';
   return `${fmt(e.at)}  ${flag.padEnd(4)} ${String(e.ms||0).padStart(6)}ms  ${page.padEnd(26)} ${e.reason||''}`;
  }).join('\n')||'（暂无记录）';
 }
 el('logRefresh').onclick=()=>render().catch(e=>{el('logSummary').textContent='读取失败：'+e.message;});
 el('logExport').onclick=async()=>{
  const d=await chrome.storage.local.get(['collectLog','collectStats','gapMult']);
  const blob=new Blob([JSON.stringify(d,null,2)],{type:'application/json'});
  const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='collect-log-'+Date.now()+'.json';a.click();
 };
 render().catch(()=>{});
})();

// 存储与内存体检
(function storageUI(){
 const info=document.getElementById('storageInfo');
 if(!info)return;
 const send2=(m)=>new Promise((res,rej)=>chrome.runtime.sendMessage({target:'background',...m},r=>r?.ok?res(r):rej(new Error(r?.error||'后台无响应'))));
 document.getElementById('storageCheck').onclick=async()=>{
  info.textContent='读取中…';
  try{
   const r=await send2({type:'STORAGE_INFO'});
   const mb=(r.bytes/1048576).toFixed(1);
   info.textContent=`本地存储 ${mb} MB · 帖子 ${r.threads} 个 · 楼层 ${r.floors} 条 · 编辑历史 ${r.history} 条`+(r.bytes>100*1048576?'\n⚠️ 超过 100 MB，建议清理历史版本或减少跟踪任务':'');
  }catch(e){info.textContent='读取失败：'+e.message;}
 };
 document.getElementById('storagePrune').onclick=async()=>{
  if(!confirm('只保留每层楼最近 5 个编辑版本，更早的会被删除（Markdown 存档不受影响）。继续？'))return;
  info.textContent='清理中…';
  try{const r=await send2({type:'PRUNE_HISTORY'});info.textContent=`已清理 ${r.trimmed} 条历史版本。`;}
  catch(e){info.textContent='清理失败：'+e.message;}
 };
})();
