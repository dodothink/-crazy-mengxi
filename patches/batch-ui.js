// 归档写入模式：开关与状态显示。默认关闭，切换由用户手动确认。
(() => {
  const box = document.getElementById('batchMode');
  const state = document.getElementById('batchState');
  if (!box || !state) return;

  const ask = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (r) => res(r || {})));

  async function render() {
    const s = await ask({ type: 'BATCH_STATE' });
    box.checked = !!s.batchMode;
    const parts = [];
    parts.push(s.batchMode ? '模式：批次（Agent 合并）' : '模式：整库写入（扩展自写）');
    parts.push(`待处理 ${s.pending ?? '—'} 批 / 缓冲 ${s.buffered ?? 0} 条`);
    parts.push(s.lastBatch ? `最近投递 ${new Date(s.lastBatch.at).toLocaleTimeString('zh-CN', { hour12: false })}（${s.lastBatch.id}，${s.lastBatch.threads} 帖）` : '尚未投递批次');
    if (s.lastError) parts.push(`上次错误：${s.lastError.error}（${new Date(s.lastError.at).toLocaleTimeString('zh-CN', { hour12: false })}）`);
    if (!s.batchMode && (s.pending || 0) > 0) parts.push('注意：待处理批次还没被 Agent 消费');
    state.textContent = parts.join(' · ');
  }

  box.addEventListener('change', async () => {
    if (box.checked) {
      const s = await ask({ type: 'BATCH_STATE' });
      if (!s.agentReady) {
        const go = confirm('Agent 还没就绪（未开启批次消费）。开启后扩展将停止写整库，采集结果会攒成批次等 Agent 处理。\n\n仍要开启吗？');
        if (!go) { box.checked = false; return; }
      }
    }
    await ask({ type: 'BATCH_MODE_SET', value: box.checked });
    await render();
  });

  document.getElementById('flushBatch')?.addEventListener('click', async () => {
    const r = await ask({ type: 'BATCH_FLUSH' });
    if (!r.ok) alert('排空失败：' + (r.error || '未知错误'));
    await render();
  });
  document.getElementById('batchRefresh')?.addEventListener('click', render);

  render();
  setInterval(render, 15000);
})();
