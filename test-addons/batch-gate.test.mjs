// 批次模式闸门：装配产物 + 真实 acquireWriter 夹具。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,existsSync,mkdirSync,writeFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';
import {acquireWriter} from '../agent/batch-merge.mjs';

let dist,tmp=null;
const read=(p)=>readFileSync(join(dist,p),'utf8');

// 用真实磁盘当目录句柄
function nodeDir(root){
  return {
    kind:'directory', name:'root',
    async getDirectoryHandle(name){const p=join(root,name);mkdirSync(p,{recursive:true});return nodeDir(p);},
    async getFileHandle(name,{create}={}){
      const p=join(root,name);
      if(!existsSync(p)&&!create){const e=new Error('NotFound');e.name='NotFoundError';throw e;}
      return {
        kind:'file', name,
        async getFile(){const st=readFileSync(p);return {size:st.length,lastModified:0,
          text:async()=>st.toString('utf8'),arrayBuffer:async()=>st};},
        async createWritable(){let buf='';return {
          async write(x){buf+=typeof x==='string'?x:await x.text();},
          async close(){writeFileSync(p,buf);},async abort(){}};}
      };
    },
    async *entries(){for(const n of readdirSync(root,{withFileTypes:true}))
      yield [n.name,{kind:n.isDirectory()?'directory':'file',name:n.name,
        async getFile(){const st=readFileSync(join(root,n.name));return {size:st.length,lastModified:0,
          text:async()=>st.toString('utf8'),arrayBuffer:async()=>st};}}];},
    async removeEntry(name){},
    async queryPermission(){return 'granted';},
    async requestPermission(){return 'granted';}
  };
}

function loadExt({batchMode=false}={}){
  const sandbox={console,Date,Math,JSON,String,Number,Error,Promise,Blob,TextEncoder,crypto:globalThis.crypto,
    setTimeout,Array,Object,Uint8Array,TextDecoder,
    navigator:{},self:{},
    chrome:{storage:{local:{get:async(k)=>({safety380:{profileId:'ext-1'},
      ...(k==='batchMode'?{batchMode}:{})})}}}};
  sandbox.self=sandbox; vm.createContext(sandbox);
  for(const f of ['md.js','archive-merge.js','archive-data.js'])
    vm.runInContext(read(f),sandbox);
  return sandbox;
}
const thread=(tid)=>({tid:String(tid),fid:'152',title:'帖'+tid,url:`https://bbs.my0511.com/f152b-t${tid}z`,floors:[{floor:1,text:'正文'}]});

test.before(async()=>{
  if(process.env.MENGXI_DIST){dist=join(process.env.MENGXI_DIST,'extension');return;}
  try{const {assemble}=await import('../scripts/assemble.mjs');
    tmp=mkdtempSync(join(tmpdir(),'gate-'));await assemble(tmp);dist=join(tmp,'extension');
  }catch(e){dist=existsSync('dist/extension/archive-data.js')?'dist/extension':null;}
});
test.after(()=>{if(tmp)rmSync(tmp,{recursive:true,force:true});});

test('batch mode on, agent offline: extension writes are refused', async (t) => {
  if(!dist) return t.skip('没有装配产物');
  const root=mkdtempSync(join(tmpdir(),'arc-'));
  try{
    const S=loadExt({batchMode:true});
    const dir=nodeDir(root);
    let err=null;
    try{ await S.ArchiveData.recordFailure(dir,{tid:'1',fid:'152',reason:'x'}); }
    catch(e){ err=e; }
    assert.ok(err,'批次模式下 Agent 离线也必须拒绝写 _data');
    assert.equal(err.batchMode,true);
    assert.equal(existsSync(join(root,'_data','manifest.json')),false,'不能留下任何机读写入');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('agent holds the real lease: even with batch mode off, writes are blocked', async (t) => {
  if(!dist) return t.skip('没有装配产物');
  const root=mkdtempSync(join(tmpdir(),'arc2-'));
  try{
    mkdirSync(join(root,'_data','journal'),{recursive:true});
    const lease=await acquireWriter(root,{owner:'agent-batch',ttlMs:30000});   // 真实租约
    const S=loadExt({batchMode:false});
    const dir=nodeDir(root);
    await assert.rejects(()=>S.ArchiveData.recordFailure(dir,{tid:'1',fid:'152',reason:'x'}),/Agent 写入/);
    await assert.rejects(()=>S.ArchiveData.rebuildBatch(dir,{}),/Agent 写入/);
    await lease.release();
    let after=null;
    try{ after=await S.ArchiveData.recordFailure(dir,{tid:'1',fid:'152',reason:'x'}); }
    catch(e){ after={err:String(e.message||e)}; }
    assert.ok(!/Agent 写入/.test(String(after&&after.err||'')),'释放租约后旧模式可以继续写（不再被闸门拦）');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('shipped background drains in-flight work before switching mode', (t) => {
  if(!dist) return t.skip('没有装配产物');
  const src=read('background.js');
  assert.match(src,/inflightOp/,'切换模式前要能等在途操作');
  const drainAt=src.indexOf("while (inflightOp)");
  const setAt=src.indexOf("await set('batchMode', next)");
  assert.ok(drainAt>0&&setAt>drainAt,'必须先排空再改模式');
});
