/*
 * 抖店「商品管理」名单抓取（只在 fxg.jinritemai.com 上按需注入）
 *
 * 罗盘只列有数据的商品，零曝光的压根不出现。要判断「这条链接是真没数据，还是已经删了」，
 * 就得拿商品管理的在售名单对一遍 —— 这个脚本只负责把当前页的商品 ID、名称、上架时间抓回来。
 * 翻页由侧边栏循环发 ROSTER_NEXT 驱动，这样用户能看到进度，也能随时停在某一页。
 *
 * 定位一律靠文本与结构，不认死类名：商品 ID 的「ID: 1000…」、日期的「2026/11/26」、
 * 底部的「下一页」都是页面上的稳定信号。类名选择器只用来加速。
 */
(() => {
  let VERSION = '0';
  try {
    VERSION = chrome.runtime.getManifest().version;
  } catch {
    /* 忽略：拿不到就退回 0，仅影响握手提示 */
  }
  if (window.__productRoster) return;
  window.__productRoster = VERSION;

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  const norm = value => String(value === null || value === undefined ? '' : value)
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const compact = value => norm(value).replace(/\s+/g, '');

  function visible(element) {
    if (!element || !element.isConnected) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    return Number(style.opacity || 1) > 0.05;
  }

  function clickNode(element) {
    if (!element) return false;
    const node = element.closest('button, [role="button"], a, li') || element;
    try {
      node.click();
      return true;
    } catch {
      try {
        element.click();
        return true;
      } catch {
        return false;
      }
    }
  }

  /* ---------------- 识别 ---------------- */

  // 商品 ID 单独成行：「ID: 100000000000000001」「商品ID：1000…」
  const ID_ONLY = /^(?:商品)?ID[:：]\s*(\d{6,})$/;
  const DATE_RE = /(20\d{2})[/-](\d{1,2})[/-](\d{1,2})(?:\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)?/;

  // 行内这些短文本不是商品名：按钮、标签、表头、数字
  const NOT_TITLE = /^(?:商品)?ID[:：]|^[¥￥]|^[\d.,\s~-]+$|^(?:编辑|下架|更多|预览|复制链接|发布同款|发布相似品|新建渠道品|立即推广|查看活动|现货模式|发布时间|已售|库存|价格|销量|质量分|上架时间|操作|商品信息|共\d+条|全选)/;

  /**
   * 所有「文字正好是 ID: xxx」的最内层可见节点。
   * 只认最内层：外层行容器的 textContent 里也含这个 ID，跟着点会点到整行。
   * 有的版本把「ID:」和数字拆成两个节点，所以再补一轮「纯数字节点 + 前面是 ID 标签」。
   */
  function idNodes() {
    const hits = [];
    const seen = new Set();
    for (const node of document.querySelectorAll('span, div, p, td, i, em')) {
      const text = compact(node.textContent);
      if (!text || text.length > 40) continue;
      const match = text.match(ID_ONLY);
      if (!match || !visible(node) || seen.has(match[1])) continue;
      let hasInner = false;
      for (const child of node.children) {
        if (visible(child) && ID_ONLY.test(compact(child.textContent))) { hasInner = true; break; }
      }
      if (hasInner) continue;
      seen.add(match[1]);
      hits.push({ node, id: match[1] });
    }

    for (const node of document.querySelectorAll('span, b, strong, em, td, div, p')) {
      const text = compact(node.textContent);
      if (!/^\d{15,20}$/.test(text) || !visible(node) || seen.has(text)) continue;
      const prev = node.previousElementSibling ? compact(node.previousElementSibling.textContent) : '';
      const parent = node.parentElement ? compact(node.parentElement.textContent) : '';
      if (!/^(?:商品)?ID[:：]?$/.test(prev) && !/^(?:商品)?ID[:：]\d+$/.test(parent)) continue;
      seen.add(text);
      hits.push({ node, id: text });
    }
    // 两轮匹配拼起来的顺序不是文档顺序，按位置排回去，否则名单会错位
    hits.sort((left, right) => (
      left.node.compareDocumentPosition(right.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    ));
    return hits;
  }

  /** 从 ID 往上找「一行」：带复选框、高度像一行、宽度至少占内容区三成 */
  function rowOf(node) {
    const width = Math.max(window.innerWidth || 0, document.documentElement.clientWidth || 0);
    let element = node;
    for (let depth = 0; depth < 14 && element && element !== document.body; depth += 1) {
      const rect = element.getBoundingClientRect();
      const hasBox = Boolean(element.querySelector('input[type="checkbox"]'));
      if (hasBox && rect.width >= width * 0.3 && rect.height >= 36 && rect.height <= 420) return element;
      element = element.parentElement;
    }
    return node.closest('tr') || (node.parentElement && node.parentElement.parentElement) || null;
  }

  function pickTitle(row) {
    const named = [];
    for (const node of row.querySelectorAll('[class*="title"], [class*="name"], [class*="Name"], [class*="Title"]')) {
      if (!visible(node)) continue;
      const text = norm(node.textContent);
      if (text.length < 4 || text.length > 160 || NOT_TITLE.test(text)) continue;
      if (text.includes('ID:') || text.includes('ID：')) continue;
      named.push(text);
    }
    if (named.length) {
      named.sort((a, b) => b.length - a.length);
      return named[0];
    }
    // 没有语义类名时退回「行里最长的、不是数字/按钮的叶子文本」
    let best = '';
    for (const node of row.querySelectorAll('*')) {
      if (node.children.length) continue;
      if (!visible(node)) continue;
      const text = norm(node.textContent);
      if (text.length <= best.length || text.length > 160) continue;
      if (NOT_TITLE.test(text) || text.includes('ID:') || text.includes('ID：')) continue;
      if (DATE_RE.test(text) && text.length < 24) continue;
      best = text;
    }
    return best;
  }

  function pickDate(row) {
    // 先找「整格就是一个日期」的单元格，这比在整行文本里正则更准
    for (const node of row.querySelectorAll('*')) {
      if (node.children.length || !visible(node)) continue;
      const text = norm(node.textContent);
      if (!/^20\d{2}[/-]\d{1,2}[/-]\d{1,2}/.test(text)) continue;
      const match = text.match(DATE_RE);
      if (match) return format(match);
    }
    const match = norm(row.textContent).match(DATE_RE);
    return match ? format(match) : '';
  }

  function format(match) {
    const pad = number => String(number).padStart(2, '0');
    return `${match[1]}-${pad(match[2])}-${pad(match[3])}`;
  }

  /** 页头「共 46 条」 */
  function totalCount() {
    for (const node of document.querySelectorAll('span, div, p, b')) {
      const text = compact(node.textContent);
      const match = text.match(/^共(\d+)(?:条|件|个)$/);
      if (match && visible(node)) return Number(match[1]);
    }
    return 0;
  }

  function pageNumber() {
    const pool = document.querySelectorAll(
      '[class*="pagination"] [class*="active"], [class*="pagination"] [class*="current"], [aria-current="page"], .active[class*="page"]'
    );
    for (const node of pool) {
      const text = compact(node.textContent);
      if (/^\d{1,3}$/.test(text) && visible(node)) return Number(text);
    }
    return 0;
  }

  function disabled(node) {
    if (!node) return true;
    if (node.disabled) return true;
    if (node.getAttribute('aria-disabled') === 'true') return true;
    if (/disabled/i.test(String(node.className || ''))) return true;
    return Boolean(node.closest('[aria-disabled="true"], [class*="disabled"]'));
  }

  function nextButton() {
    const labelled = document.querySelectorAll(
      '[aria-label*="下一页"], [title*="下一页"], [class*="pagination"] [class*="next"]'
    );
    for (const node of labelled) {
      if (!visible(node)) continue;
      const clickable = node.closest('button, li, a, [role="button"]') || node;
      if (visible(clickable)) return clickable.querySelector('button') || clickable;
    }
    for (const node of document.querySelectorAll('[class*="pagination"] button, [class*="pagination"] li, [class*="pagination"] a')) {
      if (!visible(node)) continue;
      const text = compact(node.textContent);
      const label = compact(node.getAttribute('aria-label') || '') + compact(node.getAttribute('title') || '') + text;
      if (!/下一页|next/i.test(label) && text !== '>' && text !== '›') continue;
      return node.querySelector('button') || node;
    }
    return null;
  }

  /* ---------------- 抓取 ---------------- */

  function scrape() {
    const seen = new Set();
    const rows = [];
    const logs = [];
    for (const { node, id } of idNodes()) {
      if (seen.has(id)) continue;
      const row = rowOf(node);
      if (!row) { logs.push(`ID ${id} 找不到所在行`); continue; }
      seen.add(id);
      rows.push({
        id,
        name: pickTitle(row),
        listedAt: pickDate(row),
      });
    }
    const next = nextButton();
    return {
      rows,
      total: totalCount(),
      page: pageNumber(),
      hasNext: Boolean(next) && !disabled(next),
      logs,
    };
  }

  function probeInfo() {
    return `页面：${location.pathname}；可见复选框 ${document.querySelectorAll('input[type="checkbox"]').length} 个；`
      + `读到「共 N 条」${totalCount() ? '有' : '无'}；ID 节点 ${idNodes().length} 个`;
  }

  async function waitFor(fn, timeout, step = 300) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const value = fn();
      if (value) return value;
      await sleep(step);
    }
    return null;
  }

  function runScrape() {
    const data = scrape();
    if (!data.rows.length) {
      return { ok: false, error: `这一页没读到商品 ID。${probeInfo()}`, logs: data.logs };
    }
    return {
      ok: true,
      ...data,
      note: data.total ? `共 ${data.total} 条` : '',
    };
  }

  async function turnPage() {
    const before = scrape();
    const button = nextButton();
    if (!button) {
      return { ok: false, last: true, error: '没找到「下一页」按钮，可能已经是最后一页' };
    }
    if (disabled(button)) {
      return { ok: false, last: true, error: '「下一页」是灰的，已经是最后一页' };
    }
    const beforeIds = before.rows.map(item => item.id).join(',');
    if (!clickNode(button)) throw new Error('「下一页」点不动');
    const after = await waitFor(() => {
      const now = scrape();
      if (!now.rows.length) return null;
      if (beforeIds && now.rows.map(item => item.id).join(',') === beforeIds) return null;
      return now;
    }, 15000, 300);
    if (!after) throw new Error('点了「下一页」但列表没变化，可能还在加载；稍等再点一次');
    return { ok: true, ...after, logs: after.logs };
  }

  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (!message || !message.type) return undefined;
    if (message.type === 'ROSTER_PING') {
      reply({ ok: true, version: VERSION });
      return undefined;
    }
    let run;
    if (message.type === 'ROSTER_SCRAPE') run = runScrape;
    if (message.type === 'ROSTER_NEXT') run = turnPage;
    if (!run) return undefined;
    Promise.resolve()
      .then(run)
      .catch(error => ({ ok: false, error: error.message }))
      .then(result => reply(result));
    return true;
  });
})();
