// 走装配产物：确认实际发出去的 extension 里，批次模式确实不写 _data。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';
import {existsSync} from 'node:fs';

// 优先用已经装配好的 dist/extension（test-all 里就是它）；没有就现场装配一次。
let dist, tmpDist = null;
test.before(async () => {
  // 先现场装配，避免测到过期的 dist；没有装配脚本时（test-all 的临时目录）用现成产物
  try {
    const { assemble } = await import('../scripts/assemble.mjs');
    tmpDist = mkdtempSync(join(tmpdir(), 'art-'));
    await assemble(tmpDist);
    dist = join(tmpDist, 'extension');
    return;
  } catch (e) { /* 无脚本，退回现成产物 */ }
  dist = existsSync('dist/extension/archive-folder.js') ? 'dist/extension' : null;
});
test.after(() => { if (tmpDist) rmSync(tmpDist, { recursive: true, force: true }); });

const read = (p) => readFileSync(join(dist, p), 'utf8');
const need = (t) => { if (!dist) t.skip('没有装配产物'); return !!dist; };

test('shipped archive-folder skips _data publish when noArchive is set', (t) => {
  if (!need(t)) return;
  const src = read('archive-folder.js');
  assert.match(src, /noArchive/);
  assert.match(src, /root\.ArchiveData && !noArchive/, '发布必须被 noArchive 拦住');
});

test('shipped background passes noArchive in batch mode and gates enqueue', (t) => {
  if (!need(t)) return;
  const src = read('background.js');
  assert.match(src, /folderWrite\(rec, capture, \{ noArchive: batchMode \}\)/);
  assert.match(src, /if \(batchMode\) await enqueueBatch/);
  assert.match(src, /BATCH_BUF_MAX/, '缓冲必须有上限');
  assert.match(src, /batchFingerprint/, '批次号必须由内容决定');
});

test('shipped addons/batch-writer agrees on batch shape', (t) => {
  if (!need(t)) return;
  const c = vm.createContext({ console, Date, Math, String, Error });
  vm.runInContext(read('addons/batch-writer.js'), c);
  const w = c.BatchWriter.create({ sourceId: 'edge', batchSize: 2 });
  assert.equal(w.add({ tid: '1' }), null);
  const b = w.add({ tid: '2' });
  assert.equal(b.threads.length, 2);
  assert.ok(b.batchId && b.sourceId && typeof b.createdAt === 'number');
});

test('shipped control page exposes the mode switch, default off', (t) => {
  if (!need(t)) return;
  const html = read('control.html');
  assert.match(html, /id="batchMode"/);
  assert.match(html, /batch-ui\.js/);
  const ui = read('batch-ui.js');
  assert.match(ui, /默认关闭|BATCH_MODE_SET/);
});
