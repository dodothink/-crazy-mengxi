// 只做一件事：把 HTML 文本解析成结构化数据（service worker 里没有 DOM）
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen' || msg.type !== 'PARSE') return;
  try {
    // 论坛页面自带 onclick/onerror 等内联属性，DOMParser 会让浏览器按扩展 CSP 记录违规日志。
    // 只在标签内部剥掉事件属性，正文文本（含 &lt; 转义）不受影响。
    const safeHtml = String(msg.html).replace(/<[^>]*>/g, tag => tag.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, ''));
    const doc = new DOMParser().parseFromString(safeHtml, 'text/html');
    if (msg.kind === 'list') {
      sendResponse({ ok: true, threads: self.MY0511.parseThreadLinks(doc) });
    } else if (msg.kind === 'board') {
      sendResponse({ ok: true, rows: self.MY0511.parseBoardRows(doc) });
    } else {
      sendResponse({ ok: true, meta: self.MY0511.parseMeta(doc, msg.tid, msg.page), floors: self.MY0511.parseFloors(doc) });
    }
  } catch (e) {
    sendResponse({ ok: false, error: String(e.message || e) });
  }
  return true;
});

// 4.0：后台自动写存档。offscreen 是页面环境，能用已授权的文件夹句柄；没授权时不弹窗，只回报。
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen' || !['BATCH_WRITE', 'BATCH_STATS', 'ARCHIVE_WRITE', 'ARCHIVE_INDEX', 'ARCHIVE_KNOWN', 'ARCHIVE_BINARY', 'ARCHIVE_STATUS', 'ARCHIVE_DATA_FAIL', 'ARCHIVE_DATA_REBUILD', 'ARCHIVE_DATA_STATUS'].includes(msg.type)) return;
  (async () => {
    if (msg.type === 'ARCHIVE_STATUS') { const s = await self.FS.handleState(); return { ok: true, has: !!s.has, name: s.name || null, perm: s.perm || null }; }
    const f = await self.ArchiveFolder.folder(false);
    if (!f.ok) return f;
    if (msg.type === 'ARCHIVE_WRITE') return self.ArchiveFolder.writeMerged(f.dir, msg);
    if (msg.type === 'BATCH_STATS') {
      try {
        const base = await f.dir.getDirectoryHandle('_batches', { create: false });
        const pend = await base.getDirectoryHandle('pending', { create: false });
        let n = 0, last = null;
        for await (const [, h] of pend.entries()) {
          n++;
          const file = await h.getFile();
          if (!last || file.lastModified > last.lastModified) last = { name: h.name, lastModified: file.lastModified };
        }
        let agentReady = false;
        try {
          const hb = await base.getFileHandle('agent.ready', { create: false });
          const meta = await hb.getFile();
          agentReady = Date.now() - meta.lastModified < 60000;   // 60 秒内有心跳
        } catch (e) { agentReady = false; }
        return { ok: true, pending: n, last, agentReady };
      } catch (e) { return { ok: true, pending: 0, last: null }; }
    }
    if (msg.type === 'BATCH_WRITE') {
      // 只允许写到 _batches/ 下，且只写到 pending 目录
      if (!/^_batches\/pending\/[A-Za-z0-9-]+\.json$/.test(String(msg.name || ''))) return { ok: false, error: '批次路径无效' };
      const parts = msg.name.split('/');
      const base = await f.dir.getDirectoryHandle('_batches', { create: true });
      const pend = await base.getDirectoryHandle(parts[1], { create: true });
      const fh = await pend.getFileHandle(parts[2], { create: true });
      const w = await fh.createWritable();
      try { await w.write(new Blob([msg.text], { type: 'application/json' })); await w.close(); } catch (e) { try { await w.abort(); } catch (x) {} throw e; }
      return { ok: true, name: msg.name };
    }
    if (msg.type === 'ARCHIVE_DATA_FAIL') return { ok: true, ...(await self.ArchiveData.recordFailure(f.dir, msg)) };
    if (msg.type === 'ARCHIVE_DATA_REBUILD') return { ok: true, ...(await self.ArchiveData.rebuildBatch(f.dir, msg)) };
    if (msg.type === 'ARCHIVE_DATA_STATUS') return self.ArchiveData.status(f.dir);
    if (msg.type === 'ARCHIVE_BINARY') { const bin = atob(msg.b64); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); return self.ArchiveFolder.writeBinary(f.dir, msg.path, bytes); }
    if (msg.type === 'ARCHIVE_KNOWN') return { ok: true, known: await self.ArchiveFolder.knownFloors(f.dir, msg.tids) };
    return { ok: true, count: await self.ArchiveFolder.buildIndex(f.dir, msg.watch) };
  })().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e.message || e),
    // 按设计被闸门挡下 ≠ 真失败：把标志带回去，调用方据此不重试、不报红
    agentOwned: !!(e && e.agentOwned), batchMode: !!(e && e.batchMode) }));
  return true;
});
