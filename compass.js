/*
 * 电商罗盘「商品」板块 · 一键导出
 *
 * 为什么单独一份脚本：similar.js 跑在抖店后台（fxg），罗盘是另一个域
 * （compass.jinritemai.com），页面结构完全不同 —— 那边是商品编辑，这边是报表导出。
 *
 * 它只做一件事：按侧边栏存好的「导出列预设」，把罗盘导出弹窗里的列勾好，然后点导出。
 * 数据本身不经过它 —— 导出的文件仍由用户拖进「商品体检」，全程在本机。
 *
 * DOM 定位一律靠文本兜底（导出明细 / 确定 / 近30天）：罗盘换组件库、改类名时，
 * 只要按钮上的字还在，这里就还能跑。类名选择器只用来加速，不用来判断。
 */
(() => {
  let VERSION = '0';
  try {
    VERSION = chrome.runtime.getManifest().version;
  } catch {
    /* 忽略：拿不到就退回 0，仅影响握手提示 */
  }
  if (window.__compassExport) return;
  window.__compassExport = VERSION;

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  const norm = value => String(value === null || value === undefined ? '' : value)
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  /** 去掉所有空白再比：按钮文案有时渲染成「导 出」 */
  const compact = value => norm(value).replace(/\s+/g, '');

  /** 列名归一：空白、全角括号、大小写都抹平，「曝光支付率(人数)」与「曝光支付率（人数）」等价 */
  const normLabel = value => norm(value)
    .toLowerCase()
    .replace(/（/g, '(')
    .replace(/）/g, ')');

  /** 去掉尾部括号，宽松匹配用 */
  const looseOf = value => normLabel(value).replace(/\(.*?\)$/, '');

  function visible(element) {
    if (!element || !element.isConnected) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    return Number(style.opacity || 1) > 0.05;
  }

  /** 复选框的可点区域：Auxo 用 label 包 input，input 自己常常是 0×0 */
  function wrapOf(input) {
    if (!input || !input.parentElement) return input;
    return input.closest('label')
      || input.parentElement.closest('[class*="checkbox-wrapper"], [role="checkbox"]')
      || input.parentElement;
  }

  function clickNode(element) {
    if (!element) return false;
    const node = element.closest('button, [role="button"], a, label') || element;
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

  /* ---------------- 找「导出明细」入口 ---------------- */

  const STRONG_TRIGGER = [/^导出明细$/, /^导出数据$/, /^导出报表$/, /^批量导出$/, /^下载明细$/];
  const WEAK_TRIGGER = [/^导出$/, /^导\s*出$/];

  /**
   * 找出所有「文字完全等于某类关键词」的最内层可见节点。
   * 只认最内层，否则整块工具栏（文本里也含"导出"）会被当成按钮点掉。
   */
  function deepestMatches(patterns, root = document) {
    const hits = [];
    for (const element of root.querySelectorAll('button, a, [role="button"], [role="menuitem"], li, span, div')) {
      if (!visible(element)) continue;
      const text = compact(element.textContent);
      if (!text || text.length > 12) continue;
      if (!patterns.some(pattern => pattern.test(text))) continue;
      let hasInner = false;
      for (const child of element.children) {
        if (!visible(child)) continue;
        const inner = compact(child.textContent);
        if (inner && patterns.some(pattern => pattern.test(inner))) { hasInner = true; break; }
      }
      if (!hasInner) hits.push(element);
    }
    return hits;
  }

  function exportTrigger(exclude) {
    const pool = list => list.filter(element => element !== exclude);
    const strong = pool(deepestMatches(STRONG_TRIGGER));
    if (strong.length) return strong[0];
    const weak = pool(deepestMatches(WEAK_TRIGGER));
    // 「导出记录」「导出中心」这种已经被 ^导出$ 挡掉了
    return weak[0] || null;
  }

  /* ---------------- 找导出弹窗 ---------------- */

  function checkboxInputs(root = document) {
    return Array.from(root.querySelectorAll('input[type="checkbox"]'))
      .filter(input => visible(wrapOf(input)));
  }

  /**
   * 弹窗容器：包含最多复选框、占地最小、里面还有按钮、自己写着「导出」的那个祖先。
   *
   * 「写着导出」这条是必须的：商品列表的筛选浮层里也有一堆复选框，
   * 认错了会在筛选条件里乱勾一通 —— 比直接报错糟得多。
   * 不用 .auxo-modal 硬编码，罗盘换弹层实现时这条路还能走。
   */
  function findDialog() {
    const inputs = checkboxInputs();
    if (!inputs.length) return null;

    const limit = window.innerWidth * window.innerHeight * 0.92;
    const candidates = [];
    for (const input of inputs) {
      let node = wrapOf(input);
      for (let depth = 0; depth < 12 && node && node !== document.body; depth += 1) {
        const boxes = node.querySelectorAll('input[type="checkbox"]').length;
        if (boxes >= Math.min(3, inputs.length)) {
          const rect = node.getBoundingClientRect();
          const area = rect.width * rect.height;
          if (area > 0 && area < limit) {
            const text = compact(node.textContent).slice(0, 6000);
            const buttons = Array.from(node.querySelectorAll('button, [role="button"]'))
              .map(item => compact(item.textContent));
            candidates.push({
              node,
              boxes,
              area,
              hasButton: buttons.length > 0,
              // 得自己写着「导出」，或者底部就有一个「确定导出」——
              // 光看「全选」不够：筛选浮层里也有全选
              isExport: /导出|下载明细/.test(text)
                || buttons.some(item => /^(确定导出|确认导出|立即导出|导出|下载)$/.test(item)),
            });
          }
        }
        node = node.parentElement;
      }
    }
    if (!candidates.length) {
      // 列很少（比如只有两三个 checkbox）时退回弹层选择器
      const layers = Array.from(document.querySelectorAll(
        '.auxo-modal, .auxo-modal-content, .auxo-drawer, .auxo-drawer-content, .ant-modal-content, [role="dialog"]'
      )).filter(visible);
      return layers.find(layer =>
        layer.querySelector('input[type="checkbox"]')
        && (/导出|下载明细/.test(compact(layer.textContent).slice(0, 6000))
          || Array.from(layer.querySelectorAll('button')).some(node => /^(确定导出|确认导出|导出)$/.test(compact(node.textContent))))) || null;
    }
    const valid = candidates.filter(item => item.isExport);
    if (!valid.length) return null;
    valid.sort((a, b) => (b.boxes - a.boxes) || (a.area - b.area));
    const withButton = valid.filter(item => item.hasButton);
    return (withButton[0] || valid[0]).node;
  }

  async function waitFor(fn, timeout, step = 200) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const value = fn();
      if (value) return value;
      await sleep(step);
    }
    return null;
  }

  /**
   * 出错时把「页面上到底有什么」说清楚。
   * 罗盘改版时，用户回传这一行就能定位是按钮改名了、还是弹窗换了实现。
   */
  function probeInfo() {
    const triggers = deepestMatches([...STRONG_TRIGGER, ...WEAK_TRIGGER])
      .map(element => compact(element.textContent))
      .slice(0, 6);
    const boxes = checkboxInputs().length;
    const layers = Array.from(document.querySelectorAll(
      '[role="dialog"], [class*="modal"], [class*="Modal"], [class*="drawer"], [class*="Drawer"], [class*="dialog"]'
    )).filter(visible).length;
    const frames = document.querySelectorAll('iframe').length;
    return `页面上：导出类按钮 ${triggers.length ? triggers.join(' / ') : '没找到'}；可见复选框 ${boxes} 个；可见弹层 ${layers} 个${frames ? `；iframe ${frames} 个（内容可能不在主文档里）` : ''}`;
  }

  /** 打开（或复用）导出弹窗 */
  async function ensureDialog(log) {
    const opened = findDialog();
    if (opened) {
      log('导出弹窗已经是打开的，直接用它');
      return opened;
    }
    const first = exportTrigger();
    if (!first) throw new Error(`页面上没找到「导出明细」按钮，先确认当前标签页是 电商罗盘 › 商品 列表。${probeInfo()}`);
    clickNode(first);
    log(`已点「${compact(first.textContent)}」，等弹窗…`);

    let dialog = await waitFor(findDialog, 9000, 250);
    if (dialog) return dialog;

    // 有些版本「导出」是个下拉，真正的「导出明细」在菜单里
    const menuItem = exportTrigger(first);
    if (menuItem) {
      clickNode(menuItem);
      log(`菜单里再点「${compact(menuItem.textContent)}」`);
      dialog = await waitFor(findDialog, 9000, 250);
      if (dialog) return dialog;
    }
    throw new Error(`点了导出，但没等到带列选项的弹窗。${probeInfo()}`);
  }

  /* ---------------- 读列 ---------------- */

  /** 弹窗里的一个复选框 → 一条列记录 */
  function collectItems(dialog) {
    const out = [];
    const seen = new Map();
    for (const input of dialog.querySelectorAll('input[type="checkbox"]')) {
      const wrap = wrapOf(input);
      if (!visible(wrap)) continue;
      let text = norm(wrap.textContent);
      if (!text) text = norm(input.getAttribute('aria-label') || input.title || '');
      if (!text) {
        const sibling = wrap.nextElementSibling;
        if (sibling) text = norm(sibling.textContent);
      }
      if (!text || text.length > 40) continue;
      const key = normLabel(text);
      const dup = seen.get(key) || 0;
      seen.set(key, dup + 1);
      out.push({
        label: dup ? `${text}#${dup + 1}` : text,
        checked: Boolean(input.checked),
        isAll: /^(全选|全不选|全部|全选本页)$/.test(compact(text)),
        input,
        wrap,
      });
    }
    return out;
  }

  /** 弹窗里的分组 tab（有的版本把列按「基础/流量/交易」分页放） */
  function tabNodes(dialog) {
    const selector = '.auxo-tabs-tab, [role="tab"], [class*="tabs-tab"], [class*="tab-item"], [class*="TabItem"]';
    const found = Array.from(dialog.querySelectorAll(selector)).filter(visible);
    const out = [];
    for (const element of found) {
      if (out.some(item => item.contains(element))) continue;
      if (element.querySelector(selector)) continue;
      out.push(element);
    }
    // 页面上常见的「商品/直播」这类大 tab 不会出现在弹窗里；多于 8 个基本是误认
    return out.length >= 2 && out.length <= 8 ? out : [];
  }

  async function scanAll(dialog) {
    const tabs = tabNodes(dialog);
    const items = [];
    const absorb = () => {
      for (const item of collectItems(dialog)) {
        if (!items.some(exist => exist.label === item.label)) {
          items.push({ label: item.label, checked: item.checked, isAll: item.isAll });
        }
      }
    };
    if (tabs.length) {
      for (const tab of tabs) {
        clickNode(tab);
        await sleep(260);
        absorb();
      }
    } else {
      absorb();
    }
    return { items, tabCount: tabs.length };
  }

  /* ---------------- 预设 → 勾选方案 ---------------- */

  /** 商品体检分析要用的列：用户就算没选，也补上，否则导出表分析不了 */
  const ESSENTIAL = [
    { label: '商品编码', names: ['商品编码', '商品ID', '商品编号'] },
    { label: '商品名称', names: ['商品名称', '商品名'] },
    { label: '上架时间', names: ['上架时间', '首次上架时间', '创建时间'] },
    { label: '商品曝光人数', names: ['商品曝光人数', '曝光人数'] },
    { label: '成交订单数', names: ['成交订单数', '订单数', '成交单数'] },
    { label: '成交金额', names: ['成交金额', '支付金额', '成交额'] },
  ];

  function ensureEssential(columns) {
    const list = Array.isArray(columns) ? columns.map(item => norm(item)).filter(Boolean) : [];
    const added = [];
    for (const essential of ESSENTIAL) {
      const has = list.some(item => essential.names.some(name => normLabel(item) === normLabel(name)));
      if (!has) added.push(essential.label);
    }
    return [...added, ...list];
  }

  /** 同一指标的不同叫法：罗盘改过名，用户预设里也可能是旧叫法 */
  const ALIAS_GROUPS = [
    ['商品编码', '商品ID', '商品编号'],
    ['商品名称', '商品名', '商品标题'],
    ['上架时间', '上架日期', '首次上架时间', '创建时间'],
    ['商品曝光人数', '曝光人数', '曝光UV'],
    ['商品点击人数', '点击人数', '点击UV'],
    ['成交人数', '支付人数'],
    ['成交订单数', '成交单数', '订单数', '支付订单数', '成交单量'],
    ['成交金额', '支付金额', '成交额'],
    ['曝光支付率（人数）', '曝光支付率', '支付率'],
    ['曝光点击率（人数）', '曝光点击率', '点击率'],
    ['点击支付率（人数）', '点击支付率', '转化率'],
  ];

  /** 先按字面匹配，匹配不上再换同义词试一次 */
  function pickDirect(want, pool) {
    const target = normLabel(want);
    const loose = looseOf(want);
    let hit = pool.find(item => normLabel(item) === target);
    if (hit) return hit;
    hit = pool.find(item => looseOf(item) === loose);
    if (hit) return hit;
    const candidates = pool.filter(item => {
      const value = looseOf(item);
      if (!value || value.length < 4 || loose.length < 4) return false;
      return value.includes(loose) || loose.includes(value);
    });
    if (!candidates.length) return null;
    candidates.sort((a, b) =>
      Math.abs(looseOf(a).length - loose.length) - Math.abs(looseOf(b).length - loose.length));
    return candidates[0];
  }

  /** 把一个想要的列名对到页面上真实存在的列名；对不上返回 null */
  function pickMatch(want, pool) {
    const direct = pickDirect(want, pool);
    if (direct) return direct;
    const key = looseOf(want);
    const group = ALIAS_GROUPS.find(list => list.some(name => looseOf(name) === key));
    if (!group) return null;
    for (const name of group) {
      if (looseOf(name) === key) continue;
      const hit = pickDirect(name, pool);
      if (hit) return hit;
    }
    return null;
  }

  function planColumns(items, preset) {
    const rows = items.filter(item => !item.isAll);
    const pool = rows.map(item => item.label);
    const wanted = ensureEssential(preset && preset.columns);
    const on = [];
    const missing = [];
    const rest = pool.slice();
    for (const want of wanted) {
      const hit = pickMatch(want, rest);
      if (hit) {
        if (!on.includes(hit)) on.push(hit);
        rest.splice(rest.indexOf(hit), 1);
      } else {
        missing.push(want);
      }
    }
    // 宽松模式：页面本来勾着、但预设没提的列保留下来
    if (preset && preset.strict === false) {
      for (const row of rows) {
        if (row.checked && !on.includes(row.label)) on.push(row.label);
      }
    }
    const off = pool.filter(label => !on.includes(label));
    return { on, off, missing };
  }

  /* ---------------- 勾选 ---------------- */

  async function setChecked(item, want) {
    if (item.checked === want) return true;
    try {
      item.input.click();
    } catch {
      clickNode(item.wrap);
    }
    await sleep(60);
    if (item.input.checked !== want) {
      clickNode(item.wrap);
      await sleep(80);
    }
    item.checked = Boolean(item.input.checked);
    return item.checked === want;
  }

  /** 统计周期（近7天/近30天…）：能找到就点，找不到只提示，不改别的 */
  async function applyPeriod(dialog, period) {
    const want = compact(period);
    if (!want) return '';
    const hits = Array.from(dialog.querySelectorAll('*')).filter(element => {
      if (!visible(element)) return false;
      if (element.children.length > 2) return false;
      return compact(element.textContent) === want;
    });
    if (!hits.length) return `没找到「${norm(period)}」这个选项，统计周期保持页面当前设置`;
    const target = hits[hits.length - 1];
    clickNode(target.closest('label') || target);
    await sleep(400);
    return `统计周期已切到「${norm(period)}」`;
  }

  /* ---------------- 点导出 ---------------- */

  function findSubmit(dialog) {
    const words = [/^确定导出$/, /^确认导出$/, /^立即导出$/, /^导出$/, /^确定$/, /^下载$/];
    const buttons = Array.from(dialog.querySelectorAll('button, [role="button"], a')).filter(visible);
    for (const pattern of words) {
      const hit = buttons.find(button => {
        const text = compact(button.textContent);
        return pattern.test(text) && !button.disabled && !/取消|重置|关闭|上一步/.test(text);
      });
      if (hit) return hit;
    }
    return null;
  }

  async function waitToast(timeout = 8000) {
    const started = Date.now();
    const selector = '.auxo-message, .auxo-notification, [class*="message"], [class*="toast"], [class*="notification"]';
    while (Date.now() - started < timeout) {
      const texts = Array.from(document.querySelectorAll(selector))
        .filter(visible)
        .map(element => norm(element.textContent))
        .filter(text => text && text.length <= 60 && /导出|下载|提交|成功|失败/.test(text));
      if (texts.length) {
        texts.sort((a, b) => a.length - b.length);
        return texts[0];
      }
      await sleep(250);
    }
    return '';
  }

  /** 点导出后有时还要点一次「确定」二次确认 */
  async function confirmAgain(before) {
    const layers = Array.from(document.querySelectorAll(
      '.auxo-modal-content, .auxo-drawer-content, .ant-modal-content, [role="dialog"]'
    )).filter(element => visible(element) && element !== before && !element.querySelector('input[type="checkbox"]'));
    for (const layer of layers) {
      const button = Array.from(layer.querySelectorAll('button, [role="button"]')).filter(visible)
        .find(node => /^(确定|确认|知道了|好的)$/.test(compact(node.textContent)) && !node.disabled);
      if (button) {
        clickNode(button);
        await sleep(400);
        return compact(button.textContent);
      }
    }
    return '';
  }

  /* ---------------- 对外：扫描 / 导出 ---------------- */

  async function runScan() {
    const logs = [];
    const say = text => logs.push(text);
    try {
      const dialog = await ensureDialog(say);
      const { items, tabCount } = await scanAll(dialog);
      if (!items.length) {
        return { ok: false, error: `弹窗里没找到可勾选的列。${probeInfo()}`, logs };
      }
      say(`读到 ${items.length} 个可选列${tabCount ? `（分 ${tabCount} 个分组）` : ''}`);
      return {
        ok: true,
        items: items.map(item => ({ label: item.label, checked: item.checked })),
        tabCount,
        logs,
      };
    } catch (error) {
      return { ok: false, error: error.message, logs };
    }
  }

  async function runExport(preset) {
    const logs = [];
    const say = text => logs.push(text);
    let dialog = null;
    try {
      dialog = await ensureDialog(say);
      const scanned = await scanAll(dialog);
      if (!scanned.items.length) {
        return { ok: false, error: `弹窗里没找到可勾选的列。${probeInfo()}`, logs };
      }
      const plan = planColumns(scanned.items, preset);
      say(`可选 ${scanned.items.length} 列：勾 ${plan.on.length}、取消 ${plan.off.length}`
        + (plan.missing.length ? `，页面没有 ${plan.missing.slice(0, 3).join('、')}${plan.missing.length > 3 ? ' 等' : ''}` : ''));

      const failed = [];
      const applyOne = async box => {
        for (const item of collectItems(box)) {
          if (item.isAll) continue;
          if (!(await setChecked(item, plan.on.includes(item.label)))) failed.push(item.label);
          await sleep(25);
        }
      };

      const group = tabNodes(dialog);
      if (group.length) {
        for (let index = 0; index < group.length; index += 1) {
          const box = findDialog() || dialog;
          const tabs = tabNodes(box);
          const tab = tabs[index] || tabs[tabs.length - 1];
          if (tab) {
            clickNode(tab);
            await sleep(300);
          }
          await applyOne(findDialog() || box);
        }
        // 回到第一个分组，让用户看到的就是要导出的状态
        const back = findDialog() || dialog;
        const firstTab = tabNodes(back)[0];
        if (firstTab) { clickNode(firstTab); await sleep(200); }
      } else {
        await applyOne(findDialog() || dialog);
      }

      const periodNote = await applyPeriod(findDialog() || dialog, preset && preset.period);

      const box = findDialog() || dialog;
      const submit = findSubmit(box);
      if (!submit) {
        return { ok: false, error: '列已经勾好，但没找到「确定/导出」按钮，弹窗还开着，你手动点一下就行', logs, failed, periodNote };
      }
      clickNode(submit);
      say(`已点「${compact(submit.textContent)}」`);
      await sleep(900);
      const extra = await confirmAgain(box);
      if (extra) say(`二次确认点了「${extra}」`);
      const toast = await waitToast(6500);
      if (toast) say(toast);

      return {
        ok: true,
        columns: {
          total: scanned.items.length,
          on: plan.on.length,
          off: plan.off.length,
          missing: plan.missing,
        },
        failed,
        periodNote,
        toast,
        logs,
      };
    } catch (error) {
      return { ok: false, error: error.message, logs };
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (!message || !message.type) return undefined;
    if (message.type === 'COMPASS_PING') {
      reply({ ok: true, version: VERSION });
      return undefined;
    }
    if (message.type === 'COMPASS_SCAN') {
      runScan().then(result => reply(result)).catch(error => reply({ ok: false, error: error.message }));
      return true;
    }
    if (message.type === 'COMPASS_EXPORT') {
      runExport(message.preset).then(result => reply(result)).catch(error => reply({ ok: false, error: error.message }));
      return true;
    }
    return undefined;
  });
})();
