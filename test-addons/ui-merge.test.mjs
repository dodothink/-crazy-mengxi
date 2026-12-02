// 界面融合：控制台单页、无重复 ID、入口指向新地址、公共控件只由根脚本绑定
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';

const read=(p)=>readFileSync(new URL('../extension/'+p,import.meta.url),'utf8');

test('merged console: one page, no duplicate ids, AI section present',()=>{
  const html=read('control.html');
  const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);
  const dup=ids.filter((id,i)=>ids.indexOf(id)!==i);
  assert.deepEqual([...new Set(dup)],[],'控制台不能有重复 ID');
  assert.match(html,/id="ai"/,'必须有 AI 区块');
  assert.doesNotMatch(html,/control-addon\.js/,'iframe 注入脚本必须移除');
  // 公共控件只保留一份
  for(const id of ['status','pause','resumeCollect','resumePost','verifyChallenge','notice','events','human','reason','refresh']){
    assert.equal(ids.filter(x=>x===id).length,1,`${id} 应当只有一个`);
  }
});

test('old workbench url redirects to the merged console',()=>{
  const wb=read('addons/workbench.html');
  assert.match(wb,/control\.html#ai/,'旧工作台必须跳转到控制台');
  assert.doesNotMatch(wb,/id="ai"/,'旧地址不再承载界面');
});

test('launcher and popup point at the merged console',()=>{
  const launcher=read('addons/launcher.js');
  assert.doesNotMatch(launcher,/addons\/workbench\.html/,'launcher 不应再指向旧地址');
  assert.match(launcher,/control\.html/);
  const popup=read('popup.js');
  assert.doesNotMatch(popup,/addons\/workbench\.html/,'弹窗不应再指向旧地址');
});

test('console controls are bound only by the core script',()=>{
  const core=read('control-ui.js');
  const ai=read('addons/control-ui.js');
  // 直接绑定的
  for(const id of ['pause','verifyChallenge','refresh','status','events','human','reason']){
    assert.match(core,new RegExp("\\$\\('"+id+"'\\)"),`核心脚本应绑定 ${id}`);
    assert.doesNotMatch(ai,new RegExp("ai\\$\\('"+id+"'\\)"),`AI 脚本不得再绑定 ${id}`);
  }
  // 通过 scope 数组绑定的
  for(const scope of ['collect','post']){
    assert.match(core,new RegExp("\\['resume"+scope[0].toUpperCase()+scope.slice(1)+"','"+scope+"'\\]"),`核心脚本应绑定 resume/${scope}`);
    assert.doesNotMatch(ai,new RegExp("resume"+scope[0].toUpperCase()+scope.slice(1)),`AI 脚本不得再绑定 resume/${scope}`);
  }
  assert.doesNotMatch(ai,/\bconst \$=/,'AI 脚本不能重复声明 $');
});

test('AI script keeps its own notice and connection status',()=>{
  const ai=read('addons/control-ui.js');
  assert.match(ai,/aiNotice/,'AI 区要有独立提示条');
  assert.doesNotMatch(ai,/ai\$\('notice'\)/,'不得写控制台的 #notice');
});
