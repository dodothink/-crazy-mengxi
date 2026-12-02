async function aiSettingsUI(save=false){const button=ai$('aiSave');button.disabled=true;try{const config=save?{provider:ai$('aiProvider').value,model:ai$('aiModel').value.trim(),fallbackEnabled:ai$('aiFallbackOn').checked,fallbackModels:ai$('aiFallback').value.split(',').map(x=>x.trim()).filter(Boolean),paidDailyLimit:Number(ai$('aiPaidLimit').value),dailyLimit:Number(ai$('aiDailyLimit').value),batchSize:Number(ai$('aiBatchSize').value),reasoningEffort:ai$('aiEffort').value,maxCompletionTokens:Number(ai$('aiTokens').value),cacheTTL:ai$('aiCache').value}:undefined;const r=await aiSend({type:'ADDON_AI_CONFIG',action:save?'save':'status',config});const c=r.config;ai$('aiProvider').value=c.provider;ai$('aiModel').value=c.model;ai$('aiFallbackOn').checked=c.fallbackEnabled!==false;ai$('aiFallback').value=(c.fallbackModels||[]).join(',');ai$('aiPaidLimit').value=c.paidDailyLimit;ai$('aiDailyLimit').value=c.dailyLimit;ai$('aiBatchSize').value=c.batchSize;ai$('aiEffort').value=c.reasoningEffort;ai$('aiTokens').value=c.maxCompletionTokens;ai$('aiCache').value=c.cacheTTL;ai$('aiSettingsStatus').textContent=(save?'已保存，下一次请求生效。':'已读取。')+' 今日调用 '+r.usedToday+' / '+(c.dailyLimit||'不限')+'（UTC日期） · 回退 '+(c.fallbackEnabled?'开（'+(c.fallbackModels||[]).length+' 个）':'关');}catch(e){ai$('aiSettingsStatus').textContent=e.message;}finally{button.disabled=false;}}
ai$('aiSave').onclick=()=>aiSettingsUI(true);ai$('aiLoad').onclick=()=>aiSettingsUI();aiSettingsUI();

async function aiModelList(){
 const r=await aiSend({type:'ADDON_AI_MODELS'});
 const sel=ai$('aiModelPick');const current=ai$('aiModel').value.trim();
 sel.replaceChildren();
 const hint=document.createElement('option');hint.value='';hint.textContent='选择模型（共 '+r.models.length+' 个免费模型）';sel.append(hint);
 for(const m of r.models){
  const o=document.createElement('option');o.value=m.id;
  o.textContent=(m.test?(m.test.ok?'✅ '+(m.test.ms/1000).toFixed(1)+'s':'❌ 不可用')+'  ':'    ')+m.id;
  sel.append(o);
 }
 if(r.models.some(m=>m.id===current))sel.value=current;
 const usable=r.models.filter(m=>m.test?.ok).length;
 ai$('aiSettingsStatus').textContent='免费模型 '+r.models.length+' 个'+(usable?'，其中 '+usable+' 个已测通':'')+(r.cached?'（1 小时缓存）':'（刚从 OpenRouter 获取）');
}
ai$('aiModelPick').onchange=()=>{if(ai$('aiModelPick').value)ai$('aiModel').value=ai$('aiModelPick').value;};
ai$('aiModels').onclick=()=>aiAct(async()=>{const b=ai$('aiModels');b.disabled=true;try{await aiModelList();}catch(e){ai$('aiSettingsStatus').textContent=e.message;}finally{b.disabled=false;}});
ai$('aiTest').onclick=()=>aiAct(async()=>{
 const b=ai$('aiTest');b.disabled=true;ai$('aiTestResult').textContent='测试中…（推理型模型可能需要十几秒）';
 try{const r=await aiSend({type:'ADDON_AI_TEST'});
  ai$('aiTestResult').textContent=r.model+' · '+r.ms+' ms\n'+r.text+(r.usage?'\n用量 '+JSON.stringify(r.usage):'');
 }catch(e){ai$('aiTestResult').textContent='测试失败：'+e.message;}
 finally{b.disabled=false;}
});
aiModelList().catch(()=>{});
ai$('aiTestAll').onclick=()=>aiAct(async()=>{
 const b=ai$('aiTestAll');b.disabled=true;ai$('aiTestResult').textContent='正在并发测速（4 个一组，每个最多 20 秒）…';
 try{const r=await aiSend({type:'ADDON_AI_TEST_ALL'});
  const rows=r.results.map(x=>(x.ok?'✅ ':'❌ ')+String(x.ms).padStart(6)+'ms  '+x.id+(x.ok?'':'  — '+x.error));
  ai$('aiTestResult').textContent='可用 '+r.usable+' / '+r.total+'\n'+rows.join('\n');
  await aiModelList();
 }catch(e){ai$('aiTestResult').textContent='测速失败：'+e.message;}
 finally{b.disabled=false;}
});
