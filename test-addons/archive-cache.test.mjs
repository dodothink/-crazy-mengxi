// 4.3.0：机读存档（_data/：逐帖 JSON、版本化清单、变更日志）
import test from 'node:test';import assert from 'node:assert/strict';import vm from 'node:vm';import {readFileSync} from 'node:fs';import {webcrypto,createHash} from 'node:crypto';
function load(){const c=vm.createContext({Blob,console,Date,Promise,Map,Set,JSON,RegExp,Math,String,Number,Error,TextEncoder,TextDecoder,crypto:webcrypto,Uint8Array,Array,Object,setTimeout});c.self=c;
 for(const f of ['archive-merge.js','archive-folder.js','archive-data.js'])vm.runInContext(readFileSync(new URL('../extension/'+f,import.meta.url),'utf8'),c,{filename:f});return c;}
let clock=1000;
function dirHandle(name='存档'){const files=new Map(),dirs=new Map();
 const fh=(n)=>({kind:'file',name:n,async getFile(){if(d.failRead&&d.failRead[n]>0){d.failRead[n]--;const er=new Error('The requested file could not be read');er.name=d.failReadName||'NotReadableError';throw er;}const e=files.get(n);if(!e){const er=new Error('NotFound');er.name='NotFoundError';throw er;}const b=new Blob([e.text]);return Object.assign(b,{lastModified:e.mtime,name:n});},
  async createWritable(o={}){let buf=o.keepExistingData&&files.has(n)?files.get(n).text:'';let pos=buf.length;
   return {seek:async p=>{pos=p;},write:async x=>{const s=typeof x==='string'?x:await x.text();buf=buf.slice(0,pos)+s;pos=buf.length;},abort:async()=>{},close:async()=>{if(failJournalOn&&n.endsWith('.jsonl')){const e=new Error('disk full');e.name='QuotaExceededError';throw e;}if(d.failWrites)throw Error('NotAllowedError');if(d.busy>0){d.busy--;const e=new Error('An attempt was made to write to a file or directory which could not be modified due to the state of the underlying filesystem.');e.name='InvalidStateError';throw e;}files.set(n,{text:buf,mtime:++clock});}};}});
 const d={kind:'directory',name,files,dirs,failWrites:false,failJournal:false,busy:0,
  async *entries(){for(const n of [...files.keys()])yield [n,fh(n)];for(const [n,x] of dirs)yield [n,x];},
  async getFileHandle(n,o={}){if(!files.has(n)){if(!o.create){const er=new Error('NotFound');er.name='NotFoundError';throw er;}files.set(n,{text:'',mtime:++clock});}return fh(n);},
  async getDirectoryHandle(n,o={}){if(!dirs.has(n)){if(!o.create){const er=new Error('NotFound');er.name='NotFoundError';throw er;}dirs.set(n,dirHandle(n));}return dirs.get(n);},
  async removeEntry(n){if(!files.delete(n))throw Error('NotFound');},
  put(n,t){files.set(n,{text:t,mtime:++clock});},get(n){return files.get(n)?.text;}};return d;}
let failJournalOn=false; // 子目录句柄是新建对象，用文件级开关
const doc=(tid,cap,floors,{title='测试帖',author='甲'}={})=>`---\n标题: ${JSON.stringify(title)}\n网址: https://bbs.my0511.com/f152b-t${tid}z\ntid: ${tid}\n版块: 百姓话题\n查看: 10\n回复: ${floors.length-1}\n首帖: 2026-9-1 10:01\n已存楼数: ${floors.length}\n采集时间: ${cap}\n---\n\n# ${title}\n\n${floors.length} 楼 · 2 人 · 2026-09-01 至 2026-09-01\n\n## 参与者\n\n| 作者 | 地区 | 注册 | 发言数 | 发言楼层 |\n|---|---|---|---|---|\n| ${author} | 江苏省 | 2020-1-1 | 1 | x |\n\n## 正文\n\n`+floors.map(([n,t,a])=>`### ${n}楼 · ${a||(n===1?author:'乙')} · 2026-9-1 10:0${n} · 江苏省 · iPhone <a id="f${n}"></a>\n\n${t}\n`).join('\n');
const name=(tid,title='测试帖')=>`2026-09-01 t${tid} ${title}.md`;
const sha=t=>createHash('sha256').update(t,'utf8').digest('hex');
const data=d=>d.dirs.get('_data');
const manifest=d=>JSON.parse(data(d).get('manifest.json'));
const journal=d=>{const j=data(d).dirs.get('journal');return [...j.files.keys()].sort().flatMap(n=>j.get(n).trim().split('\n').map(l=>JSON.parse(l)));};
const write=(c,d,tid,cap,floors,extra={})=>c.ArchiveFolder.writeMerged(d,{tid:String(tid),fileName:name(tid,extra.title),markdown:doc(tid,cap,floors,extra),capture:extra.capture,floorSeqs:extra.floorSeqs});

// 回归：发布中途失败后，清单缓存必须丢弃，否则下次发布会跳过号
// （评审发现：日志写入失败时磁盘 seq 仍是 1，下一次成功发布却写出 3）
test('a failed publish drops the manifest cache so seq never skips', async () => {
  const c = load(), d = dirHandle();
  const cap = { known: true, ok: true, complete: true, scope: 'full', pagesRead: [1, 1], totalPages: 1 };

  await write(c, d, 123, cap, [[1, '第一帖']]);
  assert.equal(manifest(d).seq, 1, '第一篇应当是 seq 1');

  // 模拟写盘故障：日志追加失败（清单此时还没写）
  failJournalOn = true;
  await write(c, d, 124, cap, [[1, '第二帖']]).catch(() => null);
  failJournalOn = false;

  // 磁盘上仍然是 seq 1（清单没写成）
  assert.equal(manifest(d).seq, 1, '失败的发布不应推进磁盘清单');

  await write(c, d, 125, cap, [[1, '第三帖']]);
  assert.equal(manifest(d).seq, 2, '失败后必须从磁盘序号继续，不能跳到 3');

  const seqs = journal(d).map((entry) => entry.seq); // journal() 已解析
  assert.deepEqual(seqs, [1, 2], '变更日志不能断号');
});

// 回归：日志已提交、清单写入失败后，下次发布不得重用已写入的序号
// （评审复现：日志 seq=2 已落盘，manifest 写失败，恢复后从磁盘 seq=1 续写 → 日志 [1,2,2]）
test('a manifest write failure reconciles with the journal tail instead of reusing a seq', async () => {
  const c = load(), d = dirHandle();
  const cap = { known: true, ok: true, complete: true, scope: 'full', pagesRead: [1, 1], totalPages: 1 };

  await write(c, d, 123, cap, [[1, '第一帖']]);
  assert.equal(manifest(d).seq, 1);

  // 只让 manifest.json 这一次写入失败（日志此时已经提交）
  const dataDir = data(d);
  const origGet = dataDir.getFileHandle.bind(dataDir);
  let failManifest = true;
  dataDir.getFileHandle = async (...args) => {
    const handle = await origGet(...args);
    if (failManifest && args[0] === 'manifest.json') {
      const origCreate = handle.createWritable.bind(handle);
      handle.createWritable = async (...opts) => {
        const writer = await origCreate(...opts);
        writer.close = async () => { throw new Error('simulated manifest commit failure'); };
        return writer;
      };
    }
    return handle;
  };

  const failed = await write(c, d, 124, cap, [[1, '第二帖']]);
  assert.match(String(failed.dataError || ''), /simulated manifest commit failure/, '应当报出清单写入失败');
  failManifest = false;
  dataDir.getFileHandle = origGet;

  // 磁盘清单仍停在 1，但日志里已经有 seq 2
  assert.equal(manifest(d).seq, 1);

  await write(c, d, 125, cap, [[1, '第三帖']]);
  const seqs = journal(d).map((e) => e.seq);
  assert.deepEqual(seqs, [1, 2, 3], '日志不能出现重复序号');
  assert.equal(manifest(d).seq, 3, '恢复后应从日志尾部continue');
});

// 回归：恢复不能依赖内存状态。日志已提交、清单失败后，
// 用新的 VM 上下文（模拟 service worker 被回收后重启）继续使用同一份假磁盘。
test('recovery survives a restart: a new VM context reconciles with the journal tail', async () => {
  const d = dirHandle();
  const cap = { known: true, ok: true, complete: true, scope: 'full', pagesRead: [1, 1], totalPages: 1 };

  let c = load();
  await write(c, d, 123, cap, [[1, '第一帖']]);
  assert.equal(manifest(d).seq, 1);

  const dataDir = data(d);
  const origGet = dataDir.getFileHandle.bind(dataDir);
  let failManifest = true;
  dataDir.getFileHandle = async (...args) => {
    const handle = await origGet(...args);
    if (failManifest && args[0] === 'manifest.json') {
      const origCreate = handle.createWritable.bind(handle);
      handle.createWritable = async (...opts) => {
        const writer = await origCreate(...opts);
        writer.close = async () => { throw new Error('simulated manifest commit failure'); };
        return writer;
      };
    }
    return handle;
  };
  const failed = await write(c, d, 124, cap, [[1, '第二帖']]);
  assert.match(String(failed.dataError || ''), /simulated manifest/);
  failManifest = false;
  dataDir.getFileHandle = origGet;

  // 清单停在 1，日志已有 [1,2]
  assert.equal(manifest(d).seq, 1);
  assert.deepEqual(journal(d).map((e) => e.seq), [1, 2]);

  // 全新 VM 上下文 + 同一份磁盘：内存里的 pendingReconcile 已经不存在
  c = load();
  await write(c, d, 125, cap, [[1, '第三帖']]);

  assert.deepEqual(journal(d).map((e) => e.seq), [1, 2, 3], '重启后仍不能重用序号');
  assert.equal(manifest(d).seq, 3, '重启后应继续到 3');
});
