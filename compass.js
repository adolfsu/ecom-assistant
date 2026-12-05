/*
 * 电商罗盘「商品」板块 · 一键导出
 *
 * 为什么单独一份脚本：similar.js 跑在抖店后台（fxg），罗盘是另一个域
 * （compass.jinritemai.com），页面结构完全不同 —— 那边是商品编辑，这边是报表导出。
 *
 * 按预设切换统计周期、保存列设置并导出。用户核实链接时，在商品列表搜索指定 ID。
 * 导出的文件由用户拖进「商品体检」，在本机分析。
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
    if (!enabled(element)) return false;
    const node = element.closest('button, [role="button"], [role="tab"], a, label') || element;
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

  function enabled(node) {
    return Boolean(node?.isConnected && !node.closest(':disabled, [aria-disabled="true"], [inert]'));
  }

  /* ---------------- 找「导出明细」入口 ---------------- */

  const STRONG_TRIGGER = [/^导出明细$/, /^导出数据$/, /^导出报表$/, /^批量导出$/, /^下载明细$/];
  const WEAK_TRIGGER = [/^导出$/, /^导\s*出$/];

  /**
   * 新版罗盘把「选列」和「导出」拆成了两步：
   *   指标配置 → 显示列设置（勾列，底部是「确定」）
   *   下载明细 → 下拉「下载当前明细」
   * 旧版是一步：导出明细弹窗里既有复选框也有「确定导出」。
   * 两套都留着：先找新版入口，找不到再退回旧流程。
   */
  const COLUMNS_TRIGGER = [/^指标配置$/, /^显示列设置$/, /^列设置$/, /^自定义列$/, /^自定义指标$/];
  const DOWNLOAD_TRIGGER = [/^下载明细$/, /^导出明细$/, /^导出数据$/, /^导出报表$/, /^导出$/];
  const COLUMNS_TITLE = /显示列设置|指标配置|列设置|自定义列|自定义指标/;

  /**
   * 找出所有「文字完全等于某类关键词」的最内层可见节点。
   * 只认最内层，否则整块工具栏（文本里也含"导出"）会被当成按钮点掉。
   */
  function deepestMatches(patterns, root = document) {
    const hits = [];
    for (const element of root.querySelectorAll('button, a, [role="button"], [role="menuitem"], li, span, div')) {
      const text = compact(element.textContent);
      if (!text || text.length > 12) continue;
      if (!patterns.some(pattern => pattern.test(text)) || !visible(element)) continue;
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

  /* ---------------- 悬停（下载明细是 hover 下拉） ---------------- */

  /**
   * 罗盘的「下载明细」是个 hover 菜单：派发 click 只会开一下又关，
   * 所以按鼠标移入的方式发一串事件，pointerenter / mouseenter / mousemove 都覆盖。
   */
  function hoverNode(element) {
    if (!element) return null;
    const target = element.closest('button, [role="button"], a') || element;
    const rect = target.getBoundingClientRect();
    const init = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    };
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
      const event = type.startsWith('pointer') && typeof PointerEvent === 'function'
        ? new PointerEvent(type, { ...init, pointerType: 'mouse' })
        : new MouseEvent(type, init);
      target.dispatchEvent(event);
    }
    return target;
  }

  /* ---------------- 找「显示列设置」面板 ---------------- */

  /** 一个复选框的文案：label 全文 → aria-label → 紧邻的 span */
  function labelOf(input) {
    const wrap = wrapOf(input);
    let text = norm(wrap.textContent);
    if (!text) text = norm(input.getAttribute('aria-label') || input.title || '');
    if (!text) {
      const sibling = wrap.nextElementSibling;
      if (sibling) text = norm(sibling.textContent);
    }
    return text.length <= 40 ? text : '';
  }

  /**
   * 显示列设置面板：复选框多、体积小于整屏、自己写着「显示列设置/指标配置」、
   * 底部有「确定」。
   *
   * 为什么要卡「写着标题」：罗盘的筛选浮层同样一堆复选框，也有「确定」，
   * 认错了就会在筛选条件里乱勾 —— 比报错糟得多。
   */
  function columnsPanel() {
    const inputs = checkboxInputs();
    if (!inputs.length) return null;
    const limit = window.innerWidth * window.innerHeight * 0.95;
    const seen = new Set();
    const candidates = [];
    for (const input of inputs) {
      let node = wrapOf(input);
      for (let depth = 0; depth < 12 && node && node !== document.body; depth += 1) {
        if (seen.has(node)) { node = node.parentElement; continue; }
        const boxes = node.querySelectorAll('input[type="checkbox"]').length;
        if (boxes) {
          const rect = node.getBoundingClientRect();
          const area = rect.width * rect.height;
          if (area > 0 && area < limit) {
            const text = compact(node.textContent).slice(0, 4000);
            const buttons = Array.from(node.querySelectorAll('button, [role="button"]'))
              .filter(visible)
              .map(item => compact(item.textContent));
            if (COLUMNS_TITLE.test(text) && buttons.some(item => /^(确定|确认|保存|应用)$/.test(item))) {
              seen.add(node);
              candidates.push({ node, boxes, area });
            }
          }
        }
        node = node.parentElement;
      }
    }
    if (!candidates.length) return null;
    // 复选框最多的那个就是列面板；同数量取面积小的（更内层）
    candidates.sort((a, b) => (b.boxes - a.boxes) || (a.area - b.area));
    return candidates[0].node;
  }

  /** 打开显示列设置；页面没有「指标配置」就返回 null，交给旧流程 */
  async function openColumnsPanel(log) {
    const opened = columnsPanel();
    if (opened) {
      log('显示列设置已经是打开的，直接用它');
      return opened;
    }
    const trigger = deepestMatches(COLUMNS_TRIGGER).find(enabled);
    if (!trigger) return null;
    const layers = () => Array.from(document.querySelectorAll(LAYERS)).filter(visible);
    const before = new Set(layers());
    clickNode(trigger);
    log(`已点「${compact(trigger.textContent)}」，等显示列设置…`);
    // 平台改了标题时，仍可识别从「指标配置」刚打开的弹层。
    const panel = await waitFor(() => columnsPanel()
      || layers().find(node => !before.has(node) && checkboxInputs(node).length), 9000, 250);
    if (!panel) throw new Error(`点了「${compact(trigger.textContent)}」，但没等到带列选项的面板。${probeInfo()}`);
    return panel;
  }

  /** 面板底部的「确定」——它只保存列，不触发下载 */
  function findPanelConfirm(panel) {
    const buttons = Array.from(panel.querySelectorAll('button, [role="button"]')).filter(visible);
    return buttons.find(button => /^(确定|确认|保存|应用)$/.test(compact(button.textContent)) && enabled(button)) || null;
  }

  async function confirmPanel(panel, log) {
    const button = await waitFor(() => findPanelConfirm(panel), 2500);
    if (!clickNode(button)) throw new Error('列设置的「确定」按钮不可用');
    log(`已点「${compact(button.textContent)}」保存列设置`);
    if (!await waitFor(() => !visible(panel) && !columnsPanel(), 5000)) throw new Error('列设置面板仍然打开，请检查罗盘的保存提示');
  }

  function cancelPanel(panel) {
    const button = deepestMatches([/^取消$/, /^关闭$/], panel)[0]
      || panel.querySelector('button[aria-label="Close"], button[aria-label="关闭"], .auxo-modal-close');
    return clickNode(button);
  }

  /* ---------------- 悬停「下载明细」→ 点「下载当前明细」 ---------------- */

  const currentDetail = () => deepestMatches([/^下载当前明细$/, /^导出当前明细$/]).find(enabled);

  async function downloadCurrent(log, remember) {
    const trigger = await waitFor(() => currentDetail() || deepestMatches(DOWNLOAD_TRIGGER).find(enabled), 6000);
    if (!trigger) throw new Error('列已保存，但页面上没有可用的「下载明细」按钮');
    if (/当前明细/.test(compact(trigger.textContent))) return submitExport(trigger, null, log, false, remember);
    hoverNode(trigger);
    log(`已悬停「${compact(trigger.textContent)}」，等下拉…`);
    const item = await waitFor(currentDetail, 1800);
    // 部分版本要点击才展开菜单，也有直接提交的按钮。入口只点击一次。
    return item ? submitExport(item, null, log, false, remember) : submitExport(trigger, null, log, true, remember);
  }

  /* ---------------- 旧流程：导出明细弹窗里直接勾列 ---------------- */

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
      const text = labelOf(input);
      if (!text) continue;
      const key = normLabel(text);
      const dup = seen.get(key) || 0;
      seen.set(key, dup + 1);
      out.push({
        label: dup ? `${text}#${dup + 1}` : text,
        checked: Boolean(input.checked),
        disabled: !enabled(input) || !enabled(wrap),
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
    const found = Array.from(dialog.querySelectorAll(selector)).filter(node => visible(node)
      && !node.matches('[role="tabpanel"], [class*="tabpane"]') && !node.querySelector('input[type="checkbox"]')
      && compact(node.textContent).length > 0);
    const tabs = found.filter(node => !found.some(child => child !== node && node.contains(child)));
    return tabs.length >= 2 ? tabs : [];
  }

  function livePanel(panel) {
    if (visible(panel)) return panel;
    const live = columnsPanel() || findDialog();
    if (!live) throw new Error('罗盘关闭了列设置，请重试');
    return live;
  }

  async function visitGroups(dialog, visit) {
    const tabs = tabNodes(dialog);
    const names = tabs.map(tab => compact(tab.textContent));
    const initial = tabs.find(selected) || tabs[0];
    const initialName = initial && compact(initial.textContent);
    const switchTo = async name => {
      const tab = tabNodes(livePanel(dialog)).find(node => compact(node.textContent) === name);
      if (!tab || !enabled(tab)) throw new Error(`无法切换列分组「${name}」`);
      if (!selected(tab)) {
        clickNode(tab);
        await sleep(250);
      }
    };
    if (!names.length) await visit(livePanel(dialog));
    for (const name of names) {
      await switchTo(name);
      await visit(livePanel(dialog));
    }
    if (initialName) await switchTo(initialName);
    return names;
  }

  async function scanAll(dialog) {
    const items = new Map();
    const tabs = await visitGroups(dialog, panel => {
      for (const { label, checked, disabled, isAll } of collectItems(panel)) {
        items.set(label, { label, checked, disabled, isAll });
      }
    });
    return { items: [...items.values()], tabs, tabCount: tabs.length };
  }

  /* ---------------- 预设 → 勾选方案 ---------------- */

  /** 商品体检分析要用的列：用户就算没选，也补上，否则导出表分析不了 */
  const ESSENTIAL = [
    { label: '商品编码', names: ['商品编码', '商品ID', '商品编号'] },
    { label: '商品名称', names: ['商品名称', '商品名'] },
    { label: '上架时间', names: ['上架时间', '首次上架时间', '创建时间'] },
    { label: '商品曝光人数', names: ['商品曝光人数', '曝光人数'] },
    { label: '商品点击人数', names: ['商品点击人数', '点击人数', '点击UV'] },
    { label: '成交订单数', names: ['成交订单数', '订单数', '成交单数'] },
    { label: '成交金额', names: ['成交金额', '支付金额', '成交额'] },
  ];

  function ensureEssential(columns) {
    const list = Array.isArray(columns) ? columns.map(item => norm(item)).filter(Boolean) : [];
    const added = [];
    for (const essential of ESSENTIAL) {
      const aliases = ALIAS_GROUPS.find(group => group.includes(essential.label)) || essential.names;
      const has = list.some(item => aliases.some(name => normLabel(item) === normLabel(name)));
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
      if (on.includes(pickMatch(want, pool))) continue;
      const hit = pickMatch(want, rest);
      if (hit) {
        if (!on.includes(hit)) on.push(hit);
        rest.splice(rest.indexOf(hit), 1);
      } else {
        missing.push(want);
      }
    }
    // 宽松模式：页面本来勾着、但预设没提的列保留下来
    for (const row of rows) {
      if (row.checked && (row.disabled || preset?.strict === false) && !on.includes(row.label)) on.push(row.label);
    }
    const off = pool.filter(label => !on.includes(label));
    return { on, off, missing };
  }

  /* ---------------- 勾选 ---------------- */

  async function setChecked(panel, label, want) {
    const liveItem = () => collectItems(livePanel(panel)).find(item => item.label === label);
    const item = liveItem();
    if (!item || item.checked === want) return;
    if (!item.disabled) {
      item.input.click();
      await sleep(70);
      const current = liveItem();
      if (current && current.input.checked !== want && !current.disabled) {
        clickNode(current.wrap);
        await sleep(100);
      }
    }
  }

  function periodKey(text) {
    const word = compact(text);
    if (/^(昨天|昨日)$/.test(word)) return '近1天';
    if (/^(今天|今日)$/.test(word)) return '今日';
    const match = word.match(/^(?:近|最近|过去)(\d+)[天日]$/);
    return match ? `近${match[1]}天` : '';
  }

  function selected(node) {
    if (!node) return false;
    return node.matches(':checked, [aria-selected="true"], [aria-pressed="true"], [aria-checked="true"]')
      || Boolean(node.querySelector('input:checked, [aria-selected="true"], [aria-checked="true"], [aria-pressed="true"]'))
      || /(?:^|[\s_-])(?:active|selected|checked|current)(?:$|[\s_-])/i.test(String(node.className || ''));
  }

  // 罗盘把日期文字包在 rc-tabs 的多层 div 里，真正接受点击的是 tab。
  const tabPeriods = { one: '近1天', seven: '近7天', thirty: '近30天' };

  function tabPeriod(tab) {
    const suffix = tab.id.match(/-tab-(one|seven|thirty)$/)?.[1];
    return tabPeriods[suffix] || periodKey(tab.getAttribute('aria-label')) || periodKey(tab.textContent);
  }

  function periodTab(root, want) {
    const tabs = Array.from(root.querySelectorAll('[role="tab"]')).filter(tab => visible(tab) && tabPeriod(tab) === want);
    return tabs.find(tab => /-tab-(one|seven|thirty)$/.test(tab.id) && tab.closest('[role="tablist"]'))
      || tabs.find(tab => tab.closest('[role="tablist"]')) || tabs[0];
  }

  function displayedDays(control) {
    let bar = control.closest('[role="tablist"]') || control.parentElement;
    const range = /(\d{4})[/-](\d{1,2})[/-](\d{1,2})\s*[-~～至–—]\s*(\d{4})[/-](\d{1,2})[/-](\d{1,2})/;
    for (let level = 0; level < 5 && bar && bar !== document.body; level++, bar = bar.parentElement) {
      const label = bar.innerText || '';
      if (label.length > 450) break;
      const values = Array.from(bar.querySelectorAll('input')).filter(visible).slice(0, 2).map(input => input.value);
      const dates = label.match(range) || values.join(' - ').match(range);
      if (dates) {
        const [y1, m1, d1, y2, m2, d2] = dates.slice(1).map(Number);
        return (Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000 + 1;
      }
    }
    return null;
  }

  function periodTabActive(tab, want) {
    if (!tab) return false;
    const list = tab.closest('[role="tablist"]');
    const activeTab = list?.querySelector('[role="tab"][aria-selected="true"]');
    if ((activeTab && activeTab !== tab) || tab.getAttribute('aria-selected') === 'false') return false;
    const days = displayedDays(tab);
    const wantedDays = want.match(/^近(\d+)天$/);
    if (wantedDays && days !== null) return days === Number(wantedDays[1]);
    const panelId = tab.getAttribute('aria-controls') || tab.id.replace(/-tab-([^-]+)$/, '-panel-$1');
    const panel = panelId && document.getElementById(panelId);
    return selected(tab) || Boolean(panel?.matches('[role="tabpanel"]:not([aria-hidden="true"])') && visible(panel));
  }

  function periodOption(root, want) {
    const tab = periodTab(root, want);
    if (tab) return { tab, control: tab };
    for (const select of root.querySelectorAll('select')) {
      const option = Array.from(select.options).find(item => periodKey(item.textContent) === want);
      if (option && visible(select)) return { select, option };
    }
    const nodes = root.querySelectorAll('button, label, a, [role="radio"], [role="tab"], [role="option"], [role="button"], li, span, div');
    const controls = 'button, label, a, [role="radio"], [role="tab"], [role="option"], [role="button"]';
    for (const node of nodes) {
      if (node.childElementCount > 3 || periodKey(node.textContent) !== want
        || !visible(node) || node.closest('td, th, [role="cell"]')) continue;
      if (!node.matches(controls) && Array.from(node.children).some(child => periodKey(child.textContent) === want)) continue;
      let group = node.parentElement;
      let control = node;
      for (let depth = 0; depth < 4 && group && group !== document.body; depth++) {
        const siblings = Array.from(group.children).filter(child => periodKey(child.textContent) && visible(child));
        if (siblings.length >= 2) {
          const target = node.closest(controls) || node;
          return { target, control };
        }
        if (group === root) break;
        control = group;
        group = group.parentElement;
      }
      if (root !== document && node.matches('button, label, [role="option"], [role="radio"]')) {
        return { target: node, control: node };
      }
    }
    return null;
  }

  const pickerSelector = '[class*="picker-dropdown"], [class*="picker-panel"], [role="listbox"], [class*="date-pop"]';

  function discoverPeriods(root) {
    const keys = new Set();
    for (const node of root.querySelectorAll('button, label, option, [role="option"], [role="tab"], li, span, div')) {
      if (node.matches('[role="tab"]') && visible(node) && tabPeriod(node)) keys.add(tabPeriod(node));
      if (node.childElementCount <= 2) {
        const key = periodKey(node.textContent);
        if (key) keys.add(key);
      }
    }
    return [...keys].filter(key => periodOption(root, key));
  }

  async function applyPeriod(root, period, log) {
    const want = periodKey(period);
    if (!want) throw new Error(`无法识别统计周期「${period}」`);
    let hit = periodOption(root, want);
    let pickerTrigger;
    if (!hit) {
      const trigger = Array.from(root.querySelectorAll('input[placeholder*="日期"], input[placeholder*="时间"], '
        + '[aria-haspopup], .auxo-picker, .ant-picker, [class*="date-picker"], [class*="datePicker"]'))
        .find(node => visible(node) && enabled(node)
          && (node.matches('input, .auxo-picker, .ant-picker, [class*="date-picker"], [class*="datePicker"]')
            || /日期|周期|时间|近\s*\d+\s*[天日]/.test(node.getAttribute('aria-label') || node.textContent)));
      if (!trigger || !clickNode(trigger)) return '';
      pickerTrigger = trigger;
      hit = await waitFor(() => periodOption(root, want)
        || Array.from(document.querySelectorAll(pickerSelector)).filter(visible)
          .map(picker => periodOption(picker, want)).find(Boolean), 2200);
    }
    if (!hit) return '';
    if (hit.tab) {
      if (!periodTabActive(hit.tab, want)) {
        if (!clickNode(hit.tab)) throw new Error(`周期「${period}」不可用`);
        if (!await waitFor(() => periodTabActive(periodTab(root, want), want), 5000, 120)) {
          throw new Error(`罗盘未切换到「${period}」`);
        }
      }
    } else if (hit.select) {
      if (!enabled(hit.select) || hit.option.disabled) throw new Error(`周期「${period}」不可用`);
      hit.select.value = hit.option.value;
      hit.select.dispatchEvent(new Event('input', { bubbles: true }));
      hit.select.dispatchEvent(new Event('change', { bubbles: true }));
      if (!await waitFor(() => periodKey(periodOption(root, want)?.select?.selectedOptions[0]?.textContent) === want, 2200)) {
        throw new Error(`罗盘未切换到「${period}」`);
      }
    } else {
      const { target, control } = hit;
      const popup = target.closest(pickerSelector);
      if (!enabled(control) || !clickNode(target)) throw new Error(`周期「${period}」不可用`);
      await sleep(200);
      const confirm = popup && visible(popup) && deepestMatches([/^确定$/, /^应用$/], popup).find(enabled);
      if (confirm) clickNode(confirm);
      if (!await waitFor(() => {
        const current = periodOption(root, want);
        if (current && (selected(current.control) || selected(current.target))) return true;
        if (pickerTrigger && periodKey(pickerTrigger.value || pickerTrigger.textContent) === want) return true;
        const days = want.match(/^近(\d+)天$/);
        return days && displayedDays(pickerTrigger || control) === Number(days[1]);
      }, 3000)) throw new Error(`罗盘未切换到「${period}」`);
    }
    // 部分筛选栏需要点「查询」才刷新报表。只在日期控件所属的筛选栏内找。
    const field = pickerTrigger || hit.select || hit.control;
    const form = field.closest('form, [role="search"], [class*="filter"], [class*="Filter"]');
    const query = form && deepestMatches([/^查询$/, /^搜索$/, /^应用筛选$/], form).find(enabled);
    if (query && clickNode(query)) log(`已点「${compact(query.textContent)}」应用筛选`);
    await sleep(350);
    const loading = 'table[aria-busy="true"], [role="table"][aria-busy="true"], .auxo-table-wrapper .auxo-spin-spinning, .ant-table-wrapper .ant-spin-spinning';
    if (!await waitFor(() => !Array.from(document.querySelectorAll(loading)).some(visible), 8000)) {
      throw new Error('切换周期后商品列表仍在刷新，请稍后重试');
    }
    const note = `统计周期已切到「${period}」`;
    log(note);
    return note;
  }

  /* ---------------- 点导出 ---------------- */

  function findSubmit(dialog) {
    const words = [/^确定导出$/, /^确认导出$/, /^立即导出$/, /^导出$/, /^确定$/, /^下载$/];
    const buttons = Array.from(dialog.querySelectorAll('button, [role="button"], a')).filter(visible);
    for (const pattern of words) {
      const hit = buttons.find(button => {
        const text = compact(button.textContent);
        return pattern.test(text) && enabled(button) && !/取消|重置|关闭|上一步/.test(text);
      });
      if (hit) return hit;
    }
    return null;
  }

  const TOASTS = '[class*="message" i], [class*="toast" i], [class*="notification" i], [role="alert"], [role="status"]';
  const LAYERS = '.auxo-modal-content, .auxo-drawer-content, .ant-modal-content, [role="dialog"]';
  const rejected = /失败|错误|异常|无权限|无可.{0,4}(?:下载|导出)|(?:没有|暂无|无符合条件的)数据|已达上限|过于频繁|稍后重试|无法|未成功/;
  const accepted = /成功|已提交|已创建|已开始|已加入|已生成|生成中|正在(?:生成|导出|下载)|下载中心.{0,5}(?:查看|下载)|(?:前往|请到|可在)下载中心/;

  /** 只接收这次点击后出现或更新的提示，同一节点复用上次的文案也能识别。 */
  function watchToast() {
    const nodes = () => Array.from(document.querySelectorAll(TOASTS)).filter(visible);
    const before = new Map(nodes().map(node => [node, norm(node.textContent)]));
    const changed = new Set();
    const observer = new MutationObserver(records => {
      for (const record of records) {
        const node = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        const toast = node?.closest(TOASTS);
        if (toast) changed.add(toast);
      }
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    return {
      read() {
        const texts = nodes().filter(node => !before.has(node) || changed.has(node) || before.get(node) !== norm(node.textContent))
          .map(node => norm(node.textContent)).filter(text => text && text.length <= 160);
        return texts.find(text => rejected.test(text)) || texts.find(text => accepted.test(text)
          && /导出|下载|任务|报表|提交成功/.test(text));
      },
      stop: () => observer.disconnect(),
    };
  }

  async function submitExport(button, dialog, log, opensMenu = false, remember) {
    const existing = new Set(Array.from(document.querySelectorAll(LAYERS)).filter(visible));
    const feedback = watchToast();
    let clickedAt = 0;
    let href = '';
    let nextCheck = 0;
    let confirmation = null;
    function captureLink(event) {
      const anchor = event.target.closest?.('a[download], a[href^="blob:"], a[href*=".xls"]');
      if (anchor && !event.isTrusted && /^(https?:|blob:)$/.test(anchor.protocol)) href = anchor.href;
    }
    function submit(node) {
      const link = node.closest('a[href]');
      href = link && /^(https?:|blob:)/.test(link.protocol) && link.href !== location.href ? link.href : '';
      clickedAt = Date.now();
      nextCheck = clickedAt + 600;
      if (!clickNode(node)) throw new Error('罗盘的导出按钮不可用');
      log(`已点「${compact(node.textContent)}」`);
    }
    document.addEventListener('click', captureLink, true);
    try {
      submit(button);
      const newLayers = () => Array.from(document.querySelectorAll(LAYERS)).filter(node => visible(node) && !existing.has(node));
      while (Date.now() - clickedAt < 30000) {
        const layers = newLayers();
        const messages = layers.map(node => norm(node.textContent));
        const error = messages.find(text => rejected.test(text));
        const notice = messages.find(text => text.length <= 180 && /(?:报表|导出|下载|任务).{0,8}(?:已提交|已创建|已生成|成功)/.test(text)
          && !/是否|确认.{0,12}[？?]|成功后/.test(text));
        const text = error || feedback.read() || notice;
        if (text && rejected.test(text)) throw new Error(`罗盘提示：${text}`);
        if (text) { log(text); return text; }
        if (opensMenu) {
          const item = currentDetail();
          if (item) { opensMenu = false; submit(item); }
        }
        if (!confirmation) {
          const layer = layers.find(node => /导出|下载/.test(node.textContent)
              && !node.querySelector('input[type="checkbox"]'));
          const confirm = layer && deepestMatches([/^确定$/, /^确认$/, /^确定导出$/, /^确认导出$/, /^确认下载$/], layer).find(enabled);
          if (confirm) {
            confirmation = layer;
            submit(confirm);
          }
        }
        if (Date.now() >= nextCheck && typeof chrome.runtime.sendMessage === 'function') {
          nextCheck = Date.now() + 1000;
          const receipt = await chrome.runtime.sendMessage({ type: 'COMPASS_DOWNLOAD_RECEIPT', clickedAt, href }).catch(() => null);
          if (receipt?.state === 'interrupted') throw new Error('浏览器报告本次报表下载已中断，请查看下载记录');
          if (receipt?.state === 'complete' || receipt?.state === 'in_progress') {
            const note = receipt.state === 'complete' ? '浏览器已下载本次报表' : '浏览器已开始下载本次报表';
            log(note);
            return note;
          }
        }
        if (dialog && !visible(dialog) && !layers.length && Date.now() - clickedAt >= 6500) return '';
        await sleep(200);
      }
      throw new Error('已点击导出入口，尚未收到提交回执。请查看罗盘下载中心，已有文件可直接导入。');
    } finally {
      if (remember && clickedAt) remember({clickedAt,href});
      document.removeEventListener('click', captureLink, true);
      feedback.stop();
    }
  }

  /** 先取消清单外的列，腾出平台的可选名额，然后再补选并逐组回读。 */
  async function configureColumns(panel, preset, log) {
    const scanned = await scanAll(panel);
    const rows = scanned.items.filter(item => !item.isAll);
    if (!rows.length) throw new Error('面板里没找到可勾选的列，请重新探测');
    const plan = planColumns(rows, preset);
    const headers = Array.from(document.querySelectorAll('th, [role="columnheader"]'))
      .filter(visible).map(node => norm(node.textContent));
    // 罗盘也会把名称和编码放在同一个固定的「商品信息」列里。
    if (headers.some(label => /^(商品|商品信息)$/.test(label))) headers.push('商品名称', '商品编码');
    const missing = plan.missing.filter(want => !pickMatch(want, headers));
    if (missing.length) throw new Error(`当前页面找不到预设列「${missing.join('、')}」，请重新探测并核对列设置`);
    const wanted = new Set(plan.on);
    for (const want of [false, true]) {
      if (!rows.some(row => wanted.has(row.label) === want && row.checked !== want)) continue;
      await visitGroups(livePanel(panel), async box => {
        for (const item of collectItems(box)) {
          if (!item.isAll && wanted.has(item.label) === want && item.checked !== want) {
            await setChecked(box, item.label, want);
          }
        }
      });
    }
    const actual = new Map((await scanAll(livePanel(panel))).items.map(item => [item.label, item.checked]));
    const failed = rows.filter(row => actual.get(row.label) !== wanted.has(row.label));
    if (failed.length) throw new Error(`以下列未按预设生效：${failed.map(row => row.label).join('、')}`);
    log(`已核对列设置：勾选 ${plan.on.length} 列，取消 ${plan.off.length} 列`);
    return { total: rows.length, on: plan.on.length, off: plan.off.length, missing: [] };
  }

  async function runScan() {
    const logs = [];
    const say = text => logs.push(text);
    try {
      // 新版：指标配置 → 显示列设置；旧版：导出明细弹窗里直接勾
      const panel = await openColumnsPanel(say);
      const opened = panel || findDialog();
      const target = opened || await ensureDialog(say);
      const mode = panel ? 'columns' : 'export';
      const { items, tabCount } = await scanAll(target);
      const periods = discoverPeriods(target);
      if (!opened) cancelPanel(livePanel(target));
      if (!items.length) {
        return { ok: false, error: `没找到可勾选的列。${probeInfo()}`, logs };
      }
      say(`读到 ${items.length} 个可选列${tabCount ? `（分 ${tabCount} 个分组）` : ''}`);
      return {
        ok: true,
        mode,
        periods,
        items: items.map(item => ({ label: item.label, checked: item.checked })),
        tabCount,
        logs,
      };
    } catch (error) {
      return { ok: false, error: error.message, logs };
    }
  }

  async function runExport(preset, checkPage, withReceipt = false) {
    const logs = [];
    const say = text => logs.push(text);
    try {
      if (checkPage) {
        const markers = document.querySelectorAll('th, [role="columnheader"], h1, h2, h3, [aria-current="page"]');
        const goods = Array.from(markers).some(node => visible(node)
          && /^(商品|商品信息|商品编码|商品ID|商品名称|商品列表|商品明细|商品分析)$/.test(compact(node.textContent)));
        if (!goods) throw new Error('请在电商罗盘打开「商品」列表后重试');
      }
      // 核实单个链接留下的 ID 会限制下一份明细。用户自行更改的搜索条件照常保留。
      if (lastLookup) {
        const field = productSearchField();
        if (field && field.value === lastLookup.id && field.value !== lastLookup.previous) {
          setProductSearch(field, lastLookup.previous);
          say('已恢复核实商品前的搜索条件');
          await sleep(450);
        }
        lastLookup = null;
      }
      const period = norm(preset?.period);
      const tabKey = period && periodKey(period);
      let panel = columnsPanel();
      const modern = Boolean(panel || deepestMatches(COLUMNS_TRIGGER).length);
      let dialog = modern ? null : findDialog();
      let periodNote = '';
      let verifyDateTab = false;
      if (period && !dialog) {
        if (panel) {
          // 保存已打开面板中的当前选择。日期刷新后再根据本次预设配置。
          await confirmPanel(panel, say);
          panel = null;
        }
        periodNote = await applyPeriod(document, period, say);
        verifyDateTab = modern && Boolean(periodTab(document, tabKey));
        if (modern && !periodNote) throw new Error(`商品列表中没有找到统计周期「${period}」，请核对罗盘的周期选项`);
      }

      if (modern) {
        panel = panel || await openColumnsPanel(say);
        if (!panel) throw new Error('商品列表刷新后未找到指标配置入口，请重试');
      } else {
        const wasOpen = Boolean(dialog);
        dialog = dialog || await ensureDialog(say);
        if (period) {
          periodNote = await applyPeriod(dialog, period, say) || periodNote;
          if (!periodNote && wasOpen && cancelPanel(dialog) && await waitFor(() => !visible(dialog), 3000)) {
            periodNote = await applyPeriod(document, period, say);
            if (periodNote) dialog = await ensureDialog(say);
          }
          if (!periodNote) throw new Error(`导出明细中没有找到统计周期「${period}」`);
        }
      }

      const target = livePanel(panel || dialog);
      const columns = await configureColumns(target, preset, say);
      let toast, receipt;
      const remember = withReceipt ? value => { receipt = value; } : undefined;
      if (modern) {
        await confirmPanel(livePanel(target), say);
        if (verifyDateTab && !await waitFor(() => periodTabActive(periodTab(document, tabKey), tabKey), 4000)) {
          throw new Error(`保存列设置后罗盘未保持「${period}」，请核对页面日期`);
        }
        toast = await downloadCurrent(say, remember);
      } else {
        const box = livePanel(target);
        const submit = await waitFor(() => findSubmit(box), 3500);
        if (!submit) throw new Error('导出明细弹窗里没有可用的「确定导出」按钮');
        toast = await submitExport(submit, box, say, false, remember);
      }
      return { ok: true, mode: modern ? 'columns' : 'export', columns, periodNote, downloaded: true, toast, logs, ...(receipt ? {receipt} : {}) };
    } catch (error) {
      return { ok: false, downloaded: false, error: error.message, logs };
    }
  }

  /* ---------------- 探测器：把页面结构原样吐出来 ---------------- */

  function describeNode(node) {
    const rect = node.getBoundingClientRect();
    return {
      tag: node.tagName.toLowerCase(),
      cls: String(node.className || '').slice(0, 160),
      role: node.getAttribute('role') || '',
      size: `${Math.round(rect.width)}×${Math.round(rect.height)}`,
      text: norm(node.textContent).slice(0, 160),
    };
  }

  /**
   * 探测器：把「有哪些入口按钮、开着哪些弹层、每个弹层里有哪些列」一次性输出，
   * 用来核对改名 / 改版。没找到带复选框的弹层时，会自己点一下「指标配置」再看一次。
   * 同时保留可见弹层的结构，平台改版后可手动查看。
   */
  function probeLayers() {
    const layers = [];
    const seen = new Set();
    const nodes = document.querySelectorAll('[role="dialog"], [class*="modal"], [class*="Modal"], '
      + '[class*="drawer"], [class*="Drawer"], [class*="dialog"], [class*="popover"], [class*="Popover"]');
    for (const node of nodes) {
      if (!visible(node) || seen.has(node)) continue;
      const boxes = node.querySelectorAll('input[type="checkbox"]').length;
      if (!boxes) continue;
      seen.add(node);
      const items = collectItems(node).map(item => ({
        label: item.label,
        checked: item.checked,
        disabled: Boolean(item.input.disabled),
      }));
      layers.push({
        ...describeNode(node),
        checkboxes: boxes,
        tabs: tabNodes(node).map(tab => compact(tab.textContent)),
        buttons: Array.from(node.querySelectorAll('button, [role="button"]'))
          .filter(visible).map(button => compact(button.textContent)).slice(0, 12),
        isColumns: COLUMNS_TITLE.test(compact(node.textContent)),
        items,
      });
    }
    return layers;
  }

  async function runProbe() {
    const periods = discoverPeriods(document);
    const alreadyOpen = columnsPanel();
    let panel, error;
    try { panel = alreadyOpen || await openColumnsPanel(() => {}); }
    catch (failure) { error = failure.message; }
    const scanned = panel ? await scanAll(panel) : { items: [], tabs: [] };
    const layers = probeLayers();
    const buttons = deepestMatches([...COLUMNS_TRIGGER, ...STRONG_TRIGGER, ...DOWNLOAD_TRIGGER,
      /^下载当前明细$/, /^自定义下载明细$/, /^确定$/, /^取消$/])
      .map(describeNode).slice(0, 24);
    const { items, tabs } = scanned;
    if (panel && !alreadyOpen) cancelPanel(livePanel(panel));
    return {
      ok: !error, error, url: location.href, opened: Boolean(panel && !alreadyOpen), columnsLike: Boolean(panel),
      items, tabs, layers, buttons, periods,
      summary: panel ? `找到 ${items.length} 个可选列${tabs.length ? `（${tabs.length} 个分组）` : ''}`
        : '未找到独立的列设置面板，使用导出明细中的列清单',
    };
  }

  let busy = false;

  let lastLookup = null;
  function productSearchField() {
    return Array.from(document.querySelectorAll('input[placeholder], input[aria-label]')).find(input =>
      visible(input) && enabled(input) && !input.readOnly && [input.placeholder, input.getAttribute('aria-label')]
        .some(label => compact(label).replace(/／/g, '/').toUpperCase() === '可搜索商品名称/ID'));
  }

  function setProductSearch(field, value) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
    field.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertFromPaste', data: value }));
  }

  async function searchProduct(id) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('缺少商品 ID');
    const field = productSearchField();
    if (!field) throw new Error('请在罗盘商品列表打开「可搜索商品名称/ID」搜索框');
    const value = id.trim();
    const previous = lastLookup && field.value === lastLookup.id ? lastLookup.previous : field.value;
    setProductSearch(field, value);
    lastLookup = { id: value, previous };
    return { ok: field.value === value };
  }

  let pendingHealthRefresh;
  async function healthPeriod(period) {
    const want=periodKey(period), hit=periodOption(document,want);
    const active=hit?.tab ? periodTabActive(hit.tab,want) : hit?.select
      ? periodKey(hit.select.selectedOptions[0]?.textContent)===want
      : Boolean(hit && [hit.target,hit.control,hit.target?.parentElement,hit.target?.parentElement?.parentElement].some(selected));
    if(!active || (pendingHealthRefresh && pendingHealthRefresh.period!==period)){
      pendingHealthRefresh?.observer.disconnect();
      const table=[...document.querySelectorAll('table')].find(t=>t.tHead && /商品信息|商品名称/.test(t.tHead.textContent) && /成交|点击|曝光/.test(t.tHead.textContent));
      if(!table)throw Error('找不到要核对周期的罗盘商品表');
      const wrap=table.closest('[class*="table-wrapper" i],[class*="table-container" i]') || table.parentElement;
      const scope=wrap.parentElement || wrap;
      const proof={period,changed:false};
      const observer=new MutationObserver(records=>{
        const affectsBody=n=>n?.nodeType===1 && (n.matches('tbody') || n.querySelector('tbody'));
        if(records.some(r=>{
          const el=r.target.nodeType===1?r.target:r.target.parentElement;
          return Boolean(el?.closest('tbody') && wrap.contains(el)) ||
            (r.type==='childList' && [...r.addedNodes,...r.removedNodes].some(affectsBody));
        })){proof.changed=true;observer.disconnect();}
      });
      observer.observe(scope,{childList:true,characterData:true,subtree:true});
      proof.observer=observer;pendingHealthRefresh=proof;
    }
    const note=await applyPeriod(document,period,()=>{});
    if(!note)throw Error('未确认罗盘统计周期');
    if(pendingHealthRefresh && !await waitFor(()=>pendingHealthRefresh.changed,8000,200)) throw Error('周期已切换，但未确认商品表刷新。请刷新罗盘工作页后继续采集');
    pendingHealthRefresh?.observer.disconnect();pendingHealthRefresh=null;
    return {ok:true};
  }
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (!message) return;
    if (message.type === 'HEALTH_EXPORT_CURRENT') {
      if (busy) { reply({ok:false,error:'罗盘正在执行其他操作'}); return; }
      busy=true;
      let receipt;
      downloadCurrent(() => {},value=>{receipt=value;}).then(toast=>reply({ok:true,toast,receipt}),e=>reply({ok:false,error:e.message})).finally(()=>{busy=false;});
      return true;
    }
    if (message.type === 'HEALTH_SET_PERIOD') {
      healthPeriod(message.period).then(reply,error=>reply({ok:false,error:error.message}));
      return true;
    }
    if (!message || !message.type) return undefined;
    if (message.type === 'COMPASS_PING') {
      reply({ ok: true, version: VERSION });
      return undefined;
    }
    let run;
    if (message.type === 'COMPASS_SCAN') run = runScan;
    if (message.type === 'COMPASS_PROBE') run = runProbe;
    if (message.type === 'COMPASS_EXPORT') run = () => runExport(message.preset, message.checkPage, message.withReceipt===true);
    if (message.type === 'COMPASS_SEARCH_PRODUCT') run = () => searchProduct(message.id);
    if (!run) return undefined;
    if (busy) {
      reply({ ok: false, error: '罗盘正在操作页面，请等待本次操作完成' });
      return undefined;
    }
    busy = true;
    run().catch(error => ({ ok: false, error: error.message })).then(result => {
      busy = false;
      reply(result);
    });
    return true;
  });
})();
