// 统一测试入口：每次都从「基础 extension/ + patches/」现组装到临时目录，
// 再跑上游 test/ 与下游 test-addons/  两套。
// 这样测试永远验证「本次组装出来的扩展」，不会因为 dist/ 过期而测到旧代码。
import {execFileSync} from 'node:child_process';
import {cpSync,mkdtempSync,rmSync,readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {assemble} from './assemble.mjs';

const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const stage=mkdtempSync(join(tmpdir(),'mengxi-test-'));
let ok=true;

const run=(files,label)=>{
  if(!files.length){console.log(`（${label} 没有用例）`);return;}
  console.log(`\n=== ${label}：${files.length} 个文件 ===`);
  try{
    execFileSync(process.execPath,['--test',...files],{cwd:stage,stdio:'inherit'});
  }catch{ok=false;}
};

try{
  // 1. 现组装（会先校验上游哈希，再打全部补丁）
  const info=assemble(stage);
  console.log(`组装完成：上游 ${info.upstreamFiles} 个文件校验通过，补丁 ${Object.keys(info.patched).length} 个。`);

  // 2. 带上两套测试
  for(const d of ['test','test-addons'])cpSync(join(root,d),join(stage,d),{recursive:true});
  cpSync(join(root,'agent'),join(stage,'agent'),{recursive:true,filter:(src)=>!src.includes('/runtime')});
  writeFileSync(join(stage,'.assembled-from'),`base extension/ + patches/ @ ${new Date().toISOString()}\n`);

  const upstream=readdirSync(join(stage,'test')).filter(f=>f.endsWith('.test.mjs')).map(f=>join('test',f));
  const downstream=readdirSync(join(stage,'test-addons')).filter(f=>f.endsWith('.test.mjs')).map(f=>join('test-addons',f));

  process.env.MENGXI_DIST=stage;   // 让装配产物测试跑真正的 dist
  const agentTests=readdirSync(join(stage,'agent','test')).filter(f=>f.endsWith('.test.mjs')).map(f=>join('agent','test',f));
  run(upstream,'上游');
  run(downstream,'下游扩展');
  run(agentTests,'Agent');

  console.log(ok?'\n全部通过':'\n有失败用例');
  process.exit(ok?0:1);
}finally{
  rmSync(stage,{recursive:true,force:true});
}
