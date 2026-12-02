// 真实服务停机：消费中收到 SIGTERM，要等在途 drain 写完、释放写权再退出。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,existsSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';

const here=dirname(fileURLToPath(import.meta.url));
const server=join(here,'..','server.mjs');

function seedArchive(){
  const dir=mkdtempSync(join(tmpdir(),'srv-'));
  mkdirSync(join(dir,'_data','threads'),{recursive:true});
  mkdirSync(join(dir,'_data','journal'),{recursive:true});
  mkdirSync(join(dir,'_batches','pending'),{recursive:true});
  writeFileSync(join(dir,'_data','manifest.json'),JSON.stringify({format:'my0511-archive-data',formatVersion:1,
    sourceId:'src',seq:0,generation:1,coverage:'full',threads:{},journal:{files:[],firstSeq:0},updatedAt:'x'}));
  const threads=[];
  for(let i=1;i<=400;i++)threads.push({tid:String(i),fid:'152',title:'帖'+i,
    url:`https://bbs.my0511.com/f152b-t${i}z`,
    floors:[{floor:1,text:'正文'+i}]});
  writeFileSync(join(dir,'_batches','pending','big.json'),JSON.stringify({batchId:'big',sourceId:'edge',createdAt:1,threads}));
  return dir;
}
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));

test('SIGTERM during drain waits for the in-flight batch and releases the lease',{timeout:60000},async()=>{
  const dir=seedArchive();
  const runtime=mkdtempSync(join(tmpdir(),'srvrt-'));
  const port=19000+Math.floor(Math.random()*500);
  const child=spawn(process.execPath,[server],{env:{...process.env,MY0511_BATCH:'1',
    MY0511_ARCHIVES:dir,MY0511_RUNTIME:runtime,MY0511_PORT:String(port)},stdio:'ignore'});
  const exited=new Promise((res)=>child.on('exit',(code)=>res(code)));

  try{
    // 等 drain 真的开始（journal 出现）再发信号
    let started=false;
    for(let i=0;i<100;i++){
      const j=join(dir,'_data','journal');
      if(existsSync(j)&&readdirSync(j).some(n=>n.endsWith('.jsonl'))){
        const txt=readFileSync(join(j,'000001.jsonl'),'utf8');
        if(txt.split('\n').filter(Boolean).length<400){started=true;break;}   // 确保真的在途
      }
      await sleep(100);
    }
    assert.ok(started,'服务应在启动后开始消费批次');

    child.kill('SIGTERM');
    const code=await Promise.race([exited,sleep(30000).then(()=>'timeout')]);
    assert.notEqual(code,'timeout','收到 SIGTERM 后必须自行退出，不能挂住');
    assert.equal(code,0,'正常关闭应返回 0');

    assert.equal(existsSync(join(dir,'_data','writer.json')),false,'退出前必须释放写租约');

    const lines=readFileSync(join(dir,'_data','journal','000001.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    const seqs=lines.map(l=>l.seq);
    assert.equal(new Set(seqs).size,seqs.length,'journal 不能有重号');
    assert.equal(lines.length,400,'在途批次要写完');

    const man=JSON.parse(readFileSync(join(dir,'_data','manifest.json'),'utf8'));
    assert.equal(Object.keys(man.threads).length,400,'清单要与 journal 对齐');
    assert.equal(man.seq,Math.max(...seqs));
  }finally{
    try{child.kill('SIGKILL');}catch(e){}
    rmSync(dir,{recursive:true,force:true});
    rmSync(runtime,{recursive:true,force:true});
  }
});
