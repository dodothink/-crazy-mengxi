// 走装配产物：offscreen 的真实消息入口必须接受 BATCH_WRITE / BATCH_STATS。
// b2848eb 的 bug：白名单漏了这两个类型，消息被静默忽略。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';

let dist, tmp = null;
const read = (p) => readFileSync(join(dist, p), 'utf8');

// 内存里的假文件夹句柄，够 offscreen 的写入/统计用
function fakeDir(){
  const files=new Map();
  const dirHandle=(prefix)=>({
    async getDirectoryHandle(name){
      const p=prefix?prefix+'/'+name:name;
      return dirHandle(p);
    },
    async getFileHandle(name,{create}={}){
      if(!create&&!files.has(prefix+'/'+name)){const e=new Error('NotFound');e.name='NotFoundError';throw e;}
      return {
        name,
        async getFile(){const p=prefix+'/'+name;if(!files.has(p)){const e=new Error('NotFound');e.name='NotFoundError';throw e;}
          return {lastModified:files.get(p).at, size:files.get(p).text.length};},
        async createWritable(){return {
          async write(blob){files.set(prefix+'/'+name,{text:await blob.text(),at:Date.now()});},
          async close(){}, async abort(){}};}
      };
    },
    async *entries(){
      for(const [k,v] of files) if(k.startsWith(prefix+'/'))
        yield [k.slice(prefix.length+1),{name:k.slice(prefix.length+1),async getFile(){return {lastModified:v.at,size:v.text.length};}}];
    }
  });
  return {dir:dirHandle(''),files};
}

function loadOffscreen(){
  const sandbox={console,Blob,atob,btoa,Uint8Array,Date,JSON,Math,String,RegExp,Promise,Error,setTimeout,Array,Number,Object};
  sandbox.self=sandbox;
  sandbox.chrome={runtime:{onMessage:{addListener(fn){sandbox.__listener=fn;}}}};
  const f=fakeDir();
  sandbox.FS={handleState:async()=>({has:true,name:'x',perm:'granted'})};
  sandbox.ArchiveFolder={folder:async()=>({ok:true,dir:f.dir})};
  sandbox.ArchiveData={};
  vm.runInContext(read('offscreen.js'),vm.createContext(sandbox));
  return {sandbox,files:f.files};
}
const ask=(sandbox,msg)=>new Promise((res)=>{sandbox.__listener(msg,{},res);});

test.before(async () => {
  if (process.env.MENGXI_DIST) { dist = join(process.env.MENGXI_DIST, 'extension'); return; }
  try{
    const {assemble}=await import('../scripts/assemble.mjs');
    tmp=mkdtempSync(join(tmpdir(),'off-'));
    await assemble(tmp);
    dist=join(tmp,'extension');
  }catch(e){
    dist=existsSync('dist/extension/offscreen.js')?'dist/extension':null;
  }
});
test.after(()=>{ if(tmp)rmSync(tmp,{recursive:true,force:true}); });

test('BATCH_WRITE is accepted by the real offscreen listener', async (t) => {
  if(!dist)return t.skip('没有装配产物');
  const {sandbox,files}=loadOffscreen();
  const batch={batchId:'b1abc',sourceId:'edge-collector',createdAt:1,threads:[{tid:'1',floors:[{floor:1,text:'甲'}]}]};
  const r=await ask(sandbox,{target:'offscreen',type:'BATCH_WRITE',name:'_batches/pending/b1abc.json',text:JSON.stringify(batch)});
  assert.equal(r&&r.ok,true,'真实入口必须接受 BATCH_WRITE：'+JSON.stringify(r));
  assert.ok(files.has('_batches/pending/b1abc.json'),'批次要真的落盘');
  assert.equal(JSON.parse(files.get('_batches/pending/b1abc.json').text).batchId,'b1abc');
});

test('BATCH_STATS counts what was written and rejects path escape', async (t) => {
  if(!dist)return t.skip('没有装配产物');
  const {sandbox}=loadOffscreen();
  await ask(sandbox,{target:'offscreen',type:'BATCH_WRITE',name:'_batches/pending/b1a.json',text:'{}'});
  await ask(sandbox,{target:'offscreen',type:'BATCH_WRITE',name:'_batches/pending/b2a.json',text:'{}'});
  const s=await ask(sandbox,{target:'offscreen',type:'BATCH_STATS'});
  assert.equal(s.ok,true);
  assert.equal(s.pending,2,'待处理数要等于磁盘上的批次数');
  const bad=await ask(sandbox,{target:'offscreen',type:'BATCH_WRITE',name:'../evil.json',text:'{}'});
  assert.equal(bad.ok,false,'路径穿越必须被拒');
});
