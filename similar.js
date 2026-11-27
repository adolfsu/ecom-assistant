/*
 * 抖店「发布相似品」批处理（侧边栏里叫「旧链上新」）
 * 列表页：按 ID 搜索 → 点「发布相似品」→ 确认弹窗选第一项 → 确定（抖店自己打开新标签页）
 * 发布页：等页面就绪 → 点「发布商品」→ 等「商品提交成功」→ 通知后台关闭标签页
 * 队列由列表页脚本自己驱动，每条之间等后台转发的「发布页已完成」信号。
 *
 * 同一份脚本还承载「裂变链接」（同一个源商品连点 N 次，每条换标题和主图）：
 * 列表页走 runVariants()，发布页由 SIMILAR_PUBLISH.variant 触发 applyVariant()。
 */
(() => {
  const VERSION = '0.9.13';
  if (window.__doudianSimilar) return;
  window.__doudianSimilar = VERSION;

  const WAIT_SIGNAL_MS = 240000;

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  function norm(value) {
    return String(value ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  /** 去掉所有空白再比：按钮文案有时会渲染成「查 询」「发 布」 */
  function compact(value) {
    return norm(value).replace(/\s+/g, '');
  }

  function visible(element) {
    if (!element || !element.isConnected) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    return Number(style.opacity || 1) > 0.05;
  }

  function allVisible(selector, root = document) {
    return Array.from(root.querySelectorAll(selector)).filter(visible);
  }

  function isClickable(element) {
    if (!element) return false;
    const tag = element.tagName;
    if (tag === 'BUTTON' || tag === 'A') return true;
    if (element.getAttribute('role') === 'button') return true;
    if (/btn|button|link|action|operate/i.test(String(element.className || ''))) return true;
    try {
      return getComputedStyle(element).cursor === 'pointer';
    } catch {
      return false;
    }
  }

  /**
   * 派发一整套鼠标事件。
   * 默认先把坐标交给 elementFromPoint 做命中测试（能正确处理被遮挡的情况）；
   * strict=true 时**直接派发到元素本身** —— 弹窗按钮必须这样：弹窗入场动画期间
   * elementFromPoint 很可能返回背后的遮罩，点到遮罩等于点「取消」，弹窗就闪一下没了。
   */
  function mouseClick(element, options = {}) {
    if (!element || !element.isConnected) return false;
    try {
      element.scrollIntoView({ block: 'center', inline: 'center' });
    } catch {
      /* 元素可能不可滚动 */
    }
    const rect = element.getBoundingClientRect();
    // ratio 可以指定点击位置（0~1 的相对坐标），默认点正中心。
    // 素材卡片的勾选框压在缩略图右上角，点中心只会点到图片
    const ratio = Array.isArray(options.ratio) ? options.ratio : [0.5, 0.5];
    const x = Math.min(Math.max(rect.left + rect.width * ratio[0], 1), window.innerWidth - 2);
    const y = Math.min(Math.max(rect.top + rect.height * ratio[1], 1), window.innerHeight - 2);
    const target = options.strict ? element : (document.elementFromPoint(x, y) || element);
    const init = {
      bubbles: true, cancelable: true, composed: true, view: window,
      button: 0, clientX: x, clientY: y
    };
    const sequence = [
      ['pointerdown', PointerEvent], ['mousedown', MouseEvent],
      ['pointerup', PointerEvent], ['mouseup', MouseEvent], ['click', MouseEvent]
    ];
    for (const [type, Ctor] of sequence) {
      try {
        target.dispatchEvent(new Ctor(type, init));
      } catch {
        target.dispatchEvent(new MouseEvent(type, init));
      }
    }
    return true;
  }

  /** 这个元素的中心点，真的能落到它自己（或它的子节点）上吗 */
  function pointReaches(element) {
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return false;
    const hit = document.elementFromPoint(x, y);
    return Boolean(hit && (hit === element || element.contains(hit)));
  }

  /** 等元素「就位」：位置连续 250ms 不变，且中心点确实点在它身上（动画结束、没被遮罩盖住） */
  async function waitClickable(element, timeout = 4000) {
    const startedAt = Date.now();
    let lastBox = '';
    let stableAt = 0;
    while (Date.now() - startedAt < timeout) {
      const rect = element.getBoundingClientRect();
      const box = [rect.left, rect.top, rect.width, rect.height].map(value => Math.round(value)).join(',');
      if (pointReaches(element)) {
        if (box === lastBox && Date.now() - stableAt >= 250) return true;
        if (box !== lastBox) {
          lastBox = box;
          stableAt = Date.now();
        }
      } else {
        lastBox = '';
      }
      await sleep(100);
    }
    return false;
  }

  function setNativeValue(input, value) {
    const proto = Object.getPrototypeOf(input);
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function pressKey(element, key, keyCode) {
    const init = { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true };
    for (const type of ['keydown', 'keypress', 'keyup']) {
      element.dispatchEvent(new KeyboardEvent(type, init));
    }
  }

  async function waitFor(fn, timeout = 20000, interval = 400) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeout) {
      let value = null;
      try {
        value = fn();
      } catch {
        value = null;
      }
      if (value) return value;
      await sleep(interval);
    }
    return null;
  }

  function report(text, extra = {}) {
    try {
      // 两个功能各有自己的面板，进度不要互相覆盖
      const key = runtime.mode === 'variant' ? 'variantProgress' : 'similarProgress';
      chrome.storage.local.set({ [key]: { text, at: Date.now(), ...extra } });
    } catch {
      /* 扩展被重载时会失败，忽略 */
    }
  }

  /** 往面板的「运行日志」里写一行，出问题时能看出到底卡在哪一步（3 秒内重复内容只记一次） */
  let lastLogText = '';
  let lastLogAt = 0;
  function logStep(text) {
    const now = Date.now();
    if (text === lastLogText && now - lastLogAt < 3000) return;
    lastLogText = text;
    lastLogAt = now;
    try {
      const page = /\/(create|edit)(\?|$|\/)/.test(location.pathname) ? '发布页' : '列表页';
      const pending = chrome.runtime.sendMessage({
        type: 'SIMILAR_LOG',
        text: `[${page}] ${text}`,
        channel: runtime.mode === 'variant' ? 'variant' : ''
      });
      if (pending && pending.catch) pending.catch(() => {});
    } catch {
      /* 扩展被重载时忽略 */
    }
  }

  /* ---------------- 列表页：搜索并打开发布相似品 ---------------- */

  // 记住上一次真正用过的搜索框：列表刷新后组件可能被替换，但若原元素还在就继续用它，
  // 避免第二轮把页面里别的文本框（筛选/行内编辑）误认成搜索框
  let lastSearchInput = null;

  function usableInput(element) {
    if (!element || !element.isConnected) return false;
    if (element.disabled || element.readOnly) return false;
    const type = String(element.type || 'text').toLowerCase();
    if (type !== 'text' && type !== 'search') return false;
    // 弹窗/抽屉里的输入框不是列表搜索框
    if (typeof element.closest === 'function'
      && element.closest('[role="dialog"], [class*="modal" i], [class*="drawer" i]')) return false;
    return true;
  }

  function describeInput(element) {
    if (!element) return '（无）';
    const rect = element.getBoundingClientRect();
    return `placeholder=「${element.getAttribute('placeholder') || ''}」type=${element.type || 'text'} `
      + `[${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}] `
      + `value=「${norm(element.value).slice(0, 30)}」`;
  }

  function findSearchInput() {
    if (usableInput(lastSearchInput) && visible(lastSearchInput)) return lastSearchInput;

    const inputs = allVisible('input').filter(usableInput);
    const scored = inputs.map(element => {
      const hint = `${element.getAttribute('placeholder') || ''} ${element.getAttribute('aria-label') || ''}`;
      let score = 0;
      if (/商品\s*id/i.test(hint)) score += 12;
      if (/商品id或商品名称|商品名称|商品标题|关键词/.test(hint)) score += 8;
      if (/搜索|查询|请输入/.test(hint)) score += 4;
      const rect = element.getBoundingClientRect();
      if (rect.width > 200) score += 3;
      if (rect.top < 400) score += 2;
      // 没有任何提示文字的输入框基本不是搜索框（行内编辑、备注等），别让它靠"够宽"胜出
      if (!hint.trim()) score -= 8;
      return { element, score };
    }).filter(item => item.score >= 4);
    scored.sort((left, right) => right.score - left.score);
    if (!scored.length) return null;
    lastSearchInput = scored[0].element;
    return lastSearchInput;
  }

  /** 列表里可见的数据行 */
  function listRows() {
    const table = document.querySelector('table');
    const scope = table || document;
    const rows = Array.from(scope.querySelectorAll('tbody tr, [role="row"]')).filter(visible);
    if (rows.length) return rows;
    // 有些版本是 div 网格，没有 table / role=row
    return Array.from(document.querySelectorAll('[class*="table"] [class*="row"], [class*="list"] [class*="row"]'))
      .filter(visible)
      .filter(element => element.childElementCount >= 2);
  }

  /**
   * 列表数据的「指纹」：用来判断这次搜索到底有没有让列表刷新。
   * 只认表格行，不掺整页文字（时间、toast 会让它一直变）；拿不到行时退回表格区域文字，
   * 保证「列表换了内容」这件事仍然可观测。空指纹在判定里不算刷新，避免把骨架屏当结果。
   */
  function listPrint() {
    const rows = listRows();
    const text = rows.slice(0, 5).map(row => norm(row.textContent)).join('|');
    if (text) return text.slice(0, 1200);
    const region = document.querySelector('[class*="table-body"], [class*="table-content"], [class*="table"], [class*="list-body"]');
    const fallback = region ? norm(region.textContent).slice(0, 1200) : '';
    return fallback.length > 40 ? fallback : '';
  }

  /** 指纹为空时把列表结构记进日志，便于判断是不是选择器没命中 */
  function logListStructure() {
    const count = selector => document.querySelectorAll(selector).length;
    logStep(`列表结构：table=${count('table')}，tbody tr=${count('tbody tr')}，role=row=${count('[role="row"]')}`);
  }

  /** 表格是否还在加载（有遮罩/骨架时先别动，容易点到旧数据） */
  /**
   * 列表是否还在转圈。要求**真的可见**：这些 class 里有几个（loading-wrapper / spin-container）
   * 常常一直挂载在 DOM 里、只是 display:none，用 querySelector 判会把每次搜索都空等满 12 秒。
   */
  function listBusy() {
    return Array.from(document.querySelectorAll(
      '.semi-spin-spinning, .ant-spin-spinning, [class*="table-loading"], [class*="loading-mask"], [class*="loading-wrapper"], [class*="spin-container"]'
    )).some(visible);
  }

  /**
   * 列表底部的「共 N 件商品」。这是判断**筛选真的生效**的硬指标：
   * 按商品 ID 搜索后应该只剩 1 件；如果还是 3 件，说明查询根本没作用在列表上。
   */
  function resultCount() {
    const hit = allVisible('div, span, p, li')
      .filter(element => element.childElementCount <= 1)
      .map(element => norm(element.textContent))
      .find(text => text.length < 30 && /^共\s*\d+\s*[件条个]/.test(text));
    if (!hit) return null;
    const matched = hit.match(/共\s*(\d+)/);
    return matched ? Number(matched[1]) : null;
  }

  function findSearchButton(input) {
    // 「查询/搜索」是真搜索；「筛选」只作最后手段（点开的多半是筛选抽屉，不会刷新列表）
    const rank = text => (text === '查询' ? 2 : text === '搜索' ? 2 : text === '筛选' ? 0 : -1);
    const buttons = allVisible('button, [role="button"], a')
      .filter(element => {
        const text = compact(element.textContent);
        return rank(text) >= 0;
      })
      .filter(element => !element.disabled)
      .filter(element => isClickable(element) || isClickable(element.parentElement));
    if (!buttons.length) return null;
    if (!input) return buttons[0];
    const anchor = input.getBoundingClientRect();
    const row = anchor.top + anchor.height / 2;
    return buttons
      .map(element => {
        const rect = element.getBoundingClientRect();
        return { element, score: rank(compact(element.textContent)) * 100 - Math.abs(rect.top + rect.height / 2 - row) / 50 };
      })
      .sort((left, right) => right.score - left.score)[0].element;
  }

  /** 找不到查询按钮时，把页面上「查/搜」相关的按钮都记进日志，便于判断结构 */
  function logSearchButtonCandidates() {
    const near = allVisible('button, [role="button"], a')
      .filter(element => /查|搜/.test(norm(element.textContent)))
      .slice(0, 6)
      .map(element => `「${norm(element.textContent)}」${element.disabled ? '(禁用)' : ''}${describeBox(element)}`);
    logStep(`没有可点的查询按钮，页面候选：${near.join(' ') || '无'}`);
  }

  /** 只有一条结果时（列表显示「共 1 件商品」）直接认那一行，不依赖 ID 是否显示在页面上 */
  function singleResultRow() {
    const summary = allVisible('div, span, p').find(element => {
      const text = norm(element.textContent);
      return text.length < 24 && /共\s*1\s*[件条个]/.test(text);
    });
    if (!summary) return null;
    const rows = Array.from(document.querySelectorAll('tbody tr, [role="row"]'))
      .filter(visible)
      .filter(row => /发布相似品|编辑|下架/.test(row.textContent || ''));
    return rows.length === 1 ? rows[0] : null;
  }

  /**
   * 页面上有没有「这次确实搜了 XX」的物证：搜索框里还是这个 ID，或出现「商品ID：XX」的筛选标签。
   * 用来给「共 1 件商品」的兜底加一道正向确认，避免把上一条的结果当成这一条。
   */
  function searchEvidence(id, input) {
    const key = norm(id);
    if (input && norm(input.value) === key) return 'input';
    const chip = allVisible('span, div, li, p')
      .filter(element => element.childElementCount <= 1)
      .map(element => norm(element.textContent))
      .find(text => text.length > key.length && text.length < 60
        && text.includes(key) && /(商品\s*id|id\s*[:：]|筛选|搜索)/i.test(text));
    return chip ? 'chip' : '';
  }

  /**
   * 静态搜索证据：列表本来就只剩这一件商品（或本来就只有一件）时，
   * 搜索前后表格内容一模一样，「刷新」判据必然判不出来 —— 这是误报失败的头号原因。
   * 这时改用「列表只剩 1 行 + 该行精确命中这个 ID」作为证据：
   * 精确命中不走兜底，命中的一定是这个商品本身，继续发布不会发错。
   * @returns {string|false} 生效理由，未满足时返回 false
   */
  function staticSearchEvidence(id) {
    const hit = findUniqueResult(id, { allowFallback: false, exactOnly: true });
    if (!hit || !hit.el) return false;
    const count = resultCount();
    if (count === 1) return '页面只剩 1 件商品且这一行就是该 ID';
    const rows = listRows();
    if (count === null && rows.length <= 1) return `列表只有 ${rows.length} 行且就是该 ID`;
    return false;
  }

  /** 是不是筛选栏/标签里的文字（「商品ID：xxx」这种），不能当成商品行用 */
  function looksLikeFilterChip(element) {
    let node = element;
    for (let depth = 0; node && node !== document.body && depth < 5; depth++, node = node.parentElement) {
      const cls = String(node.className || '');
      const role = typeof node.getAttribute === 'function' ? String(node.getAttribute('role') || '') : '';
      if (/filter|tag|chip|selected|condition|query|search-?bar|search-?form/i.test(`${cls} ${role}`)) return true;
    }
    return false;
  }

  /**
   * 在列表里找这条 ID 的唯一结果。
   * allowFallback=false 时**禁止**「共 1 件商品」这类模糊兜底 —— 上一轮的结果页正好也是
   * 「共 1 件」，若不禁用，会在新一次搜索还没生效时就命中上一条商品，导致整条流程串位。
   */
  function findUniqueResult(id, options = {}) {
    const allowFallback = options.allowFallback !== false;
    const key = norm(id);
    const leaves = Array.from(document.querySelectorAll('td, div, span, p, a'))
      .filter(element => element.childElementCount === 0)
      .filter(visible);
    // 列表里 ID 常带前缀（商品ID：xxx / ID:xxx），剥掉再比；但「带前缀 + 不在表格行里」
    // 多半是筛选栏上的「商品ID：xxx」标签，不能当成商品行用
    const hits = [];
    for (const element of leaves) {
      const raw = norm(element.textContent);
      const text = raw.replace(/^(商品\s*id|id)\s*[:：]?\s*/i, '');
      if (text === key) hits.push({ element, prefixed: text !== raw });
    }
    const usableHits = hits.filter(item => !looksLikeFilterChip(item.element));
    if (usableHits.length) {
      const inRow = usableHits.filter(item => typeof item.element.closest === 'function'
        && item.element.closest('tbody tr, [role="row"]'));
      if (inRow.length) return { el: inRow[0].element };
      const plain = usableHits.filter(item => !item.prefixed);
      if (plain.length) return { el: plain[0].element };
    }

    // ID 可能只藏在 title / aria-label 里，或页面上显示的是编码而非数字 ID
    // （exactOnly：这类"包含即可"的匹配不能作为"当前列表就是这件商品"的证据）
    if (options.exactOnly) return null;
    const byAttr = Array.from(document.querySelectorAll('[title], [aria-label]'))
      .filter(visible)
      .filter(element => {
        const haystack = `${element.getAttribute('title') || ''} ${element.getAttribute('aria-label') || ''}`;
        return haystack.includes(key);
      });
    if (byAttr.length) return { el: byAttr[0] };

    if (!allowFallback) return null;

    const empty = allVisible('div, span, p').find(element => {
      const text = norm(element.textContent);
      return text.length < 24 && /暂无数据|没有找到|无匹配|未找到|暂无结果/.test(text);
    });
    if (empty) return { empty: true };

    const only = singleResultRow();
    if (!only) return null;

    const text = norm(only.textContent);
    // 1) 这一行是前面处理过的商品 → 列表还停在旧结果上
    if (previousIds.some(old => old && text.includes(String(old)))) {
      logStep(`兜底命中上一轮的商品（行内出现旧 ID），已否决`);
      return null;
    }
    // 2) 这一行的内容跟搜索前一模一样 → 就是旧结果，不是新搜出来的
    const head = text.slice(0, 80);
    if (options.beforePrint && head && options.beforePrint.includes(head)) {
      logStep('兜底命中的行与搜索前完全一致，判定为旧结果并否决');
      return null;
    }
    // 3) 必须有「这次真搜了这个 ID」的物证，否则宁可报错也不乱点发布
    if (options.requireEvidence) {
      const evidence = searchEvidence(id, options.input);
      if (!evidence) {
        logStep(`兜底命中一行，但页面没有任何「已搜索 ${key}」的痕迹，判定不可信`);
        return { untrusted: true };
      }
      logStep(`兜底命中一行，物证：${evidence === 'input' ? '搜索框仍是该 ID' : '页面出现该 ID 的筛选标签'}`);
    }
    return { el: only, fallback: true };
  }

  function similarButtons() {
    return allVisible('button, a, span, div, [role="button"]')
      .filter(element => compact(element.textContent) === '发布相似品')
      .filter(element => {
        const nodes = allVisible('button, a, span, div', element);
        return nodes.length <= 2 && (isClickable(element) || isClickable(element.parentElement));
      });
  }

  function rowContainer(anchor) {
    let node = anchor;
    for (let depth = 0; node && node !== document.body && depth < 9; depth++, node = node.parentElement) {
      const rect = node.getBoundingClientRect();
      if (rect.height > 40 && rect.height < 240 && rect.width > 380) return node;
    }
    return anchor.parentElement || anchor;
  }

  function nearestTo(elements, anchor) {
    const rect = anchor.getBoundingClientRect();
    const center = rect.top + rect.height / 2;
    return elements.slice().sort((left, right) => {
      const a = left.getBoundingClientRect();
      const b = right.getBoundingClientRect();
      return Math.abs(a.top + a.height / 2 - center) - Math.abs(b.top + b.height / 2 - center);
    })[0];
  }

  /**
   * 抖店的确认弹窗有两种形态，都要能点：
   *   A. 带单选项的（列表第一项「发布相似品」，底部「确定 / 取消」）
   *   B. 纯文字确认（标题「确认发布相似品吗?」，底部「确认 / 取消」，确认为蓝色主按钮）
   * 按钮统一按“确认类文案 + 排除取消类文案”找，并优先蓝色主按钮，绝不误点取消。
   */
  const OK_TEXTS = ['确定', '确认', '确认发布', '确定发布', '好的', '继续发布'];
  const CANCEL_TEXTS = ['取消', '关闭', '返回', '再想想'];

  /** 在给定容器里找“确认”类按钮，返回最靠下、最像主按钮的那个（没有就返回 null） */
  function okTarget(root) {
    const candidates = Array.from(root.querySelectorAll('button, [role="button"], a, span, div'))
      .filter(visible)
      .filter(element => !element.disabled && element.getAttribute('aria-disabled') !== 'true');

    const matches = candidates.filter(element => {
      const text = compact(element.textContent);
      return OK_TEXTS.includes(text) && !CANCEL_TEXTS.includes(text);
    });
    if (!matches.length) return null;

    // 只保留最深层节点，避免点到包了两个按钮的外层容器
    const deepest = matches.filter(element => !matches.some(other => other !== element && element.contains(other)));

    const isPrimary = element => {
      const self = String(element.className || '');
      const parent = String(element.parentElement?.className || '');
      const grand = String(element.parentElement?.parentElement?.className || '');
      return /primary|btn-ok|aux-btn-primary|confirm|danger/i.test(`${self} ${parent} ${grand}`);
    };

    // 弹窗底部的那个：先按主按钮样式挑，再按“最靠下”兜底
    const bottomMost = deepest.slice().sort((left, right) => {
      const a = left.getBoundingClientRect();
      const b = right.getBoundingClientRect();
      return b.top - a.top;
    });

    return bottomMost.find(isPrimary) || bottomMost[0];
  }

  function findConfirmDialog() {
    const nodes = allVisible('[role="dialog"], [class*="modal" i], [class*="dialog" i], [class*="confirm" i], [class*="popup" i]')
      .filter(element => /请确认要进行的操作|发布相似品|设置渠道品|确认要发布/.test(element.textContent || ''))
      // 弹窗里必须真有“确认/确定”按钮，避免把提示条、整页容器认成弹窗
      .filter(element => Boolean(okTarget(element)));
    return nodes.sort((left, right) => norm(left.textContent).length - norm(right.textContent).length)[0] || null;
  }

  // 只有“带单选项”的弹窗才需要先点选第一项（旧版的「发布相似品 / 设置渠道品」二选一）
  function dialogHasOptions(dialog) {
    return Boolean(dialog.querySelector('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]'));
  }

  /**
   * 弹窗里的一个选项卡片（「发布相似品」「设置渠道品」这种）。
   * 返回 head（几乎只有标题的那一层，用来精确点标题）与 shell（连描述一起包住的那层，用来读选中样式）。
   */
  function findOptionCard(dialog, title) {
    const nodes = Array.from(dialog.querySelectorAll('div, span, label, li, p, section'))
      .filter(visible)
      .map(element => ({ element, text: compact(element.textContent) }))
      .filter(item => item.text.startsWith(title) && item.text.length <= title.length + 240);
    if (!nodes.length) return null;

    // 标题层：几乎只有标题文字的那一层（多层嵌套时取最内层）
    const headList = nodes
      .filter(item => item.text.length <= title.length + 8)
      .map(item => item.element);
    const head = headList
      .filter(element => !headList.some(other => other !== element && element.contains(other)))
      .pop() || null;

    // 卡片壳：从标题往上第一个把描述也包进来的祖先。
    // 不能取「最内层含描述的节点」——那是描述文字自己，读不到卡片的边框/选中样式。
    let shell = null;
    if (head) {
      let node = head.parentElement;
      for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
        const text = compact(node.textContent);
        if (text.length > title.length + 8 && text.length <= title.length + 240) {
          shell = node;
          break;
        }
      }
    }
    if (!shell) {
      const shells = nodes
        .filter(item => item.text.length > title.length + 8)
        .map(item => item.element);
      shell = shells
        .filter(element => !shells.some(other => other !== element && element.contains(other)))[0] || null;
    }
    if (!shell) return null;
    return { title, head: head || shell, shell };
  }

  /**
   * 这张卡片当前是不是选中状态。
   * 依次看：原生单/复选框 → aria-checked → 蓝色描边/阴影（平台强调色）→ 右上角勾选角标。
   * 平台如果换成别的选中样式，这里会判不出来 —— 宁可在选择阶段报错停下，也不能带着
   * 「设置渠道品」去点确定（那会创建成渠道品，比失败更麻烦）。
   */
  function cardChecked(card) {
    if (!card || !card.shell) return false;
    const shell = card.shell;

    // 有原生单/复选框就以它为准，但「没勾上」不能直接判负：
    // 有些实现把 radio 藏着、选中态只体现在外层样式上
    const boxes = Array.from(shell.querySelectorAll('input[type="radio"], input[type="checkbox"]'));
    if (boxes.some(box => box.checked)) return true;

    if (shell.getAttribute('aria-checked') === 'true') return true;
    if (shell.getAttribute('aria-selected') === 'true') return true;
    if (shell.querySelector('[aria-checked="true"], [aria-selected="true"]')) return true;

    // 选中卡片是蓝色描边（#155bd4 这类），未选中是浅灰；只看边框/阴影/轮廓，不看背景，
    // 免得把浅蓝 hover 背景误判成选中
    const blue = value => {
      const nums = String(value || '').match(/\d+(?:\.\d+)?/g);
      if (!nums || nums.length < 3) return false;
      const [r, g, b] = nums.map(Number);
      return b >= 150 && b - r >= 40 && b - g >= 20;
    };
    try {
      const style = getComputedStyle(shell);
      const borderWidth = parseFloat(style.borderTopWidth) || 0;
      if (borderWidth > 0 && blue(style.borderTopColor)) return true;
      if (blue(style.boxShadow)) return true;
      if (style.outlineStyle !== 'none' && blue(style.outlineColor)) return true;
      // 选中卡片的底色通常是极浅的蓝（白底 255,255,255 与灰底都不会满足这个差值）。
      // 没动过鼠标，所以不会读到 hover 态
      const bg = String(style.backgroundColor || '').match(/\d+(?:\.\d+)?/g);
      if (bg && bg.length >= 3) {
        const [r, g, b] = bg.map(Number);
        if (b >= 200 && b - r >= 8 && b - g >= 4) return true;
      }
    } catch {
      /* 读样式失败就往下走角标判断 */
    }

    // 右上角的勾选角标（svg / i / span），限制在卡片右上 26px 内，尺寸 8~26
    try {
      const box = shell.getBoundingClientRect();
      return Array.from(shell.querySelectorAll('svg, i, span, img')).some(node => {
        const rect = node.getBoundingClientRect();
        if (rect.width < 8 || rect.width > 26 || rect.height < 8 || rect.height > 26) return false;
        return rect.right > box.right - 26 && rect.top < box.top + 26;
      });
    } catch {
      return false;
    }
  }

  /** 等元素位置连续两次采样一致（弹窗入场动画结束），避免点到下面那张卡片 */
  async function waitStable(element, timeout = 1500) {
    if (!element) return false;
    let last = '';
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const rect = element.getBoundingClientRect();
      const key = [rect.top, rect.left, rect.width, rect.height].map(value => Math.round(value)).join(':');
      if (key === last) return true;
      last = key;
      await sleep(120);
    }
    return false;
  }

  /**
   * 在「发布相似品 / 设置渠道品」这种二选一弹窗里选中「发布相似品」。
   * 平台默认可能停在「设置渠道品」上（它在推渠道品），所以必须**点完校验**：
   * 选不中就让调用方取消弹窗，绝不带着渠道品继续。
   */
  async function chooseSimilarOption(dialog) {
    const similar = findOptionCard(dialog, '发布相似品');
    const channel = findOptionCard(dialog, '设置渠道品');
    if (!similar) return { ok: true, needed: false };

    // 只有一张卡片：说明这个弹窗没有二选一，不用动
    if (!channel) {
      logStep('确认弹窗只有「发布相似品」一个选项，无需切换');
      return { ok: true, needed: false };
    }

    if (cardChecked(similar) && !cardChecked(channel)) {
      logStep('「发布相似品」已是选中状态，无需切换');
      return { ok: true, needed: true };
    }

    // 点外壳（整张卡片可点），不要点内部文字节点；先等动画结束再算坐标
    const signature = card => {
      try {
        const style = getComputedStyle(card.shell);
        return [
          String(card.shell.className || ''),
          style.borderTopColor,
          style.borderTopWidth,
          style.boxShadow,
          style.backgroundColor
        ].join('|');
      } catch {
        return '';
      }
    };
    const beforeSimilar = signature(similar);
    const beforeChannel = signature(channel);

    const attempts = [similar.shell, similar.head, similar.shell];
    for (let index = 0; index < attempts.length; index++) {
      const target = attempts[index];
      if (!target) continue;
      await waitStable(similar.shell, 1200);
      try {
        target.scrollIntoView({ block: 'center', inline: 'center' });
      } catch {
        /* 弹窗内一般不需要滚动 */
      }
      mouseClick(target);
      await sleep(420);
      // 判据一：语义上「发布相似品」选中、「设置渠道品」未选中
      if (cardChecked(similar) && !cardChecked(channel)) {
        logStep(`已选中「发布相似品」（第 ${index + 1} 次点击生效）`);
        return { ok: true, needed: true };
      }
      // 判据二：两张卡片的样式签名互换了 —— 选中态确实从另一张移到了这一张。
      // 平台若用了我们认不出的选中样式，靠这条兜住
      const swapped = beforeSimilar && beforeSimilar !== beforeChannel
        && signature(similar) === beforeChannel && signature(channel) === beforeSimilar;
      if (swapped) {
        logStep(`已选中「发布相似品」（第 ${index + 1} 次点击后两张卡片状态互换）`);
        return { ok: true, needed: true };
      }
    }

    const describe = card => {
      if (!card) return '未找到';
      let cls = '';
      let border = '';
      try {
        const style = getComputedStyle(card.shell);
        cls = String(card.shell.className || '').slice(0, 60);
        border = `${style.borderTopWidth} ${style.borderTopColor}`;
      } catch {
        /* 忽略 */
      }
      return `${cardChecked(card) ? '已选' : '未选'}（class=${cls || '无'}，边框=${border || '未知'}）`;
    };
    return {
      ok: false,
      needed: true,
      reason: `没能把确认弹窗切到「发布相似品」：发布相似品${describe(similar)}；设置渠道品${describe(channel)}`
    };
  }

  /* ---------------- 列表页：搜索并打开发布相似品 ---------------- */

  const PENDING_KEY = 'similarPending';

  /** 读后台登记的待接管任务（点确认前登记，点确认后由后台打上 sent） */
  async function readPending() {
    try {
      const data = await chrome.storage.local.get([PENDING_KEY]);
      return data[PENDING_KEY] || null;
    } catch {
      return null;
    }
  }

  // 已经处理过的 ID：用来识破「共 1 件商品」兜底命中上一条结果的情况
  let previousIds = [];

  /** 点掉弹窗的取消按钮（登记失败时用，避免弹窗残留挡住下一轮） */
  function clickDialogCancel(dialog) {
    const candidates = Array.from(dialog.querySelectorAll('button, [role="button"], a, span'))
      .filter(visible)
      .filter(element => CANCEL_TEXTS.includes(norm(element.textContent)));
    const deepest = candidates.filter(element => !candidates.some(other => other !== element && element.contains(other)));
    return deepest.length ? mouseClick(deepest[0], { strict: true }) : false;
  }

  /**
   * 点弹窗里的「确认」。
   * 必须等按钮就位（动画结束、中心点确实命中按钮本身）再**直接派发事件到按钮**，
   * 不能走 elementFromPoint —— 弹窗还在缩放/淡入时它会返回背后的遮罩，
   * 点到遮罩等于点「取消」，弹窗就闪一下消失、也不会开新标签页。
   */
  async function clickDialogOk(dialog) {
    const target = okTarget(dialog);
    if (!target) return false;
    const settled = await waitClickable(target, 4000);
    logStep(`确认按钮：${settled ? '已就位' : '4 秒内未就位（可能被遮罩盖住或在动画中）'} ${describeBox(target)}`);
    return mouseClick(target, { strict: true });
  }

  /**
   * 把 ID 写进搜索框。
   * 先用「全选 + insertText」一次性替换（只产生一次 input 事件，不会让平台的「输入即搜」
   * 先拿空值搜一遍）；值没留住再退回逐字符键入 —— 有些组件库只认真实的按键序列。
   */
  async function typeSearchId(input, id) {
    const want = String(id);
    try {
      input.scrollIntoView({ block: 'center' });
    } catch {
      /* 忽略 */
    }
    // 先像真人一样点一下输入框：部分组件库只有收到真实的 mousedown/click 才进入可编辑态，
    // 直接 focus + 改 value 会被它当成外部赋值、随后又用自身 state 覆盖回去
    mouseClick(input);
    await sleep(150);
    input.focus();
    let typed = false;
    try {
      if (input.select) input.select();
      typed = document.execCommand('insertText', false, want);
    } catch {
      typed = false;
    }
    if (!typed || norm(input.value) !== norm(want)) setNativeValue(input, want);
    await sleep(250);

    let byChars = false;
    if (norm(input.value) !== norm(want)) {
      byChars = true;
      // 逐字符键入：keydown → insertText → keyup
      try {
        if (input.select) input.select();
        document.execCommand('delete');
      } catch {
        /* 忽略 */
      }
      for (const char of want) {
        pressKey(input, char, char.charCodeAt(0));
        try {
          document.execCommand('insertText', false, char);
        } catch {
          /* 忽略 */
        }
        await sleep(25);
      }
      await sleep(150);
    }
    logStep(`写入搜索框后：${describeInput(input)}${byChars ? '（回读不等，改成逐字符键入）' : ''}`);
    return norm(input.value) === norm(want);
  }

  /**
   * 等列表**稳定地**换成另一批数据。只有 'changed' / null 两种结果。
   *
   * 这里绝对不能再用「页面上已经出现这个 ID」当搜索成功的证据：未筛选的列表里
   * 本来就可能有这个商品（比如刚发过的那个正排在第一位），一进循环就命中，
   * 会让所有搜索动作全被跳过 —— 这就是「填了 ID 但根本没搜」的根因。
   * 唯一可信的证据是：表格内容在本次动作后发生了**稳定**变化（连续静止一段），
   * 且新指纹不为空（空指纹是加载中的骨架屏）。
   *
   * 静止窗口 600ms → 350ms：骨架屏 → 空表 → 数据这串中间态通常只停留 100~300ms，
   * 350ms 够挡住；再短（<250ms）就会把渲到一半的表格当成最终结果。
   * 采样前 1.5 秒用 120ms 一探（平台一般 1~3 秒内就回，早一点发现就少等一拍），
   * 之后退回 250ms，别一直高频读 DOM。后台标签被钳到 1s，密采样也不会更差。
   */
  async function waitStableRefresh(beforePrint, timeout) {
    const stableMs = 350;
    const startedAt = Date.now();
    let candidate = '';
    let candidateAt = 0;
    while (Date.now() - startedAt < timeout) {
      const print = listPrint();
      if (print && print !== beforePrint) {
        if (print === candidate && Date.now() - candidateAt >= stableMs) {
          logStep(`列表已刷新：${listRows().length} 行（${Date.now() - startedAt}ms）`);
          return 'changed';
        }
        if (print !== candidate) {
          candidate = print;
          candidateAt = Date.now();
        }
      } else {
        candidate = '';
      }
      await sleep(Date.now() - startedAt < 1500 ? 120 : 250);
    }
    return null;
  }

  /** 搜索框右侧的放大镜图标按钮（有些版本没有「查询」文字按钮，只有一个图标） */
  function findSearchIcon(input) {
    let node = input;
    for (let depth = 0; node && node !== document.body && depth < 4; depth++, node = node.parentElement) {
      const icon = Array.from(node.querySelectorAll('button, [role="button"], span, i, svg'))
        .filter(visible)
        .filter(element => element !== input)
        .filter(element => {
          const cls = `${String(element.className || '')} ${String(element.parentElement?.className || '')}`;
          return /search|magnif|suffix|append|addon|icon-btn/i.test(cls);
        })
        .find(element => !norm(element.textContent));
      if (icon) return icon;
    }
    return null;
  }

  /**
   * 按一次回车，再按「列表本来有几件」挑判据：
   *
   * - 列表本来多件（≥2 行）：搜索一定会让表格变，直接等它稳定刷新；
   *   旧版这里固定等 4 秒「只剩 1 行 + ID 命中」，多件列表根本等不到，纯空转。
   * - 列表本来只剩这一件：搜它不会让表格发生任何变化，只能靠静态证据认，
   *   1.5 秒够用（平台把结果刷成 1 行是同一批数据，没有额外延迟）。
   *
   * 这不是 0.8.5 那个被删掉的捷径：那条只认「页面上存在这个 ID」，多件列表也会命中；
   * 这里要求列表确实只剩这一行，多件列表绝不会走静态证据。
   */
  async function tryEnterAndRefresh(input, id, beforePrint, beforeCount) {
    const rows = listRows().length;
    const singleRow = beforeCount === null || beforeCount === undefined ? rows <= 1 : beforeCount <= 1;

    pressKey(input, 'Enter', 13);

    if (singleRow) {
      const state = await waitFor(() => staticSearchEvidence(id), 1500, 120);
      if (state) {
        logStep(`列表本来就只有这一件商品（${state}），按搜索生效处理`);
        return 'static';
      }
      // 静态证据没成立：可能平台已经开始刷新了，交给通用判据接着看
    } else {
      logStep(`列表本来 ${rows} 行，按「表格变化」判据等刷新，不空等静态证据`);
    }

    const changed = await waitStableRefresh(beforePrint, singleRow ? 4000 : 6000);
    logStep(`尝试「回车」→ ${changed || '列表未刷新'}`);
    return changed;
  }

  /**
   * 按顺序尝试触发搜索，直到列表稳定刷新为止。
   * 每一步都写日志：下次出问题能直接看出"哪个动作真的让列表变了"。
   * skipEnter：调用方已经按过回车（tryEnterAndRefresh），别再重复同一个动作白等一轮。
   */
  async function triggerSearch(input, id, beforePrint, { skipEnter = false } = {}) {
    const attempts = [
      { name: '回车', timeout: 5000, run: () => pressKey(input, 'Enter', 13) },
      {
        name: '点「查询」按钮',
        timeout: 12000,
        run: () => {
          const button = findSearchButton(input);
          if (!button) {
            logSearchButtonCandidates();
            return false;
          }
          mouseClick(button);
          return true;
        }
      },
      {
        name: '再回车 + 点「查询」',
        timeout: 7000,
        run: () => {
          pressKey(input, 'Enter', 13);
          const button = findSearchButton(input);
          if (button) mouseClick(button);
          return true;
        }
      },
      {
        name: '点搜索图标',
        timeout: 8000,
        run: () => {
          const icon = findSearchIcon(input);
          if (!icon) return false;
          mouseClick(icon);
          return true;
        }
      },
      {
        name: '失焦提交',
        timeout: 5000,
        run: () => {
          input.blur();
          if (document.body && document.body.click) document.body.click();
          return true;
        }
      }
    ];

    for (const attempt of skipEnter ? attempts.slice(1) : attempts) {
      const acted = attempt.run();
      if (acted === false) {
        logStep(`尝试「${attempt.name}」：页面上找不到对应元素，跳过`);
        continue;
      }
      const state = await waitStableRefresh(beforePrint, attempt.timeout);
      logStep(`尝试「${attempt.name}」→ ${state || '列表未刷新'}`);
      if (state) return state;
    }
    return null;
  }

  /** 等新标签页被接管的时长：发布页是重 SPA，实测偶尔要 30 秒以上才加载完 */
  const OPEN_WAIT = 45000;

  /**
   * 等后台真正接管新开的发布页（pending.sent），避免"以为开了其实没开"。
   * 同时盯住确认弹窗：弹窗已经关掉、后台也没见到任何新建标签页，说明平台把这次发布
   * 拒了（重复发布最常见），这时立刻返回失败原因，不必干等。
   */
  async function waitOpenOutcome(timeout = OPEN_WAIT) {
    const startedAt = Date.now();
    let dialogGoneAt = 0;
    while (Date.now() - startedAt < timeout) {
      const pending = await readPending();
      if (!pending) return { ok: false, gone: true };
      if (pending.sent) return { ok: true };

      const dialogOpen = Boolean(findConfirmDialog());
      if (!dialogOpen) {
        if (!dialogGoneAt) dialogGoneAt = Date.now();
        const created = Array.isArray(pending.created) ? pending.created.length : 0;
        // 弹窗关了 12 秒、后台也没记录到任何新标签 → 平台没有打开发布页
        if (created === 0 && Date.now() - dialogGoneAt > 12000) return { ok: false, closed: true };
      } else {
        dialogGoneAt = 0;
      }
      await sleep(500);
    }
    return { ok: false, gone: false };
  }

  /**
   * 搜索并定位某个商品，返回 `{ el, fallback }`。
   * 裂变链接只调用一次；旧链上新每条调用一次。
   */
  async function searchSource(id, label) {
    const searchFrom = Date.now();
    const input = await waitFor(findSearchInput, 15000, 300);
    if (!input) {
      throw new Error('没找到商品列表的搜索框，请确认当前页是「商品管理 → 商品列表」');
    }

    // 上一轮的刷新可能还没结束，先等表格停下来，否则输入会被骨架屏/遮罩吃掉。
    // 这里的花费写进日志：它是「填 ID 之前那一段等待」的主要来源，出问题要能看见。
    const idleFrom = Date.now();
    const idle = await waitFor(() => !listBusy(), 12000, 300);
    const idleMs = Date.now() - idleFrom;
    if (idleMs > 800) logStep(`等列表停止转圈用了 ${idleMs}ms${idle ? '' : '（12 秒没停，照样往下走）'}`);

    report(`${label}搜索商品 ${id}…`);
    // 指纹必须基于「已经有数据」的列表：空列表渲染成有数据不能算"搜索刷新了"
    const baselineReady = await waitFor(() => Boolean(listPrint()), 10000, 300);
    if (!baselineReady) logListStructure();
    const beforePrint = listPrint();
    const beforeCount = resultCount();
    logStep(`搜索前：${listRows().length} 行，计数 ${beforeCount === null ? '未知' : beforeCount}，指纹（前 60 字）：${beforePrint.slice(0, 60) || '（空）'}`);
    const typedAt = Date.now();
    const typed = await typeSearchId(input, id);
    if (!typed) throw new Error(`没能把「${id}」写进搜索框，请手动点一下搜索框后再重新开始`);
    logStep(`填 ID 用了 ${Date.now() - typedAt}ms`);

    const judgeFrom = Date.now();
    let state = await tryEnterAndRefresh(input, id, beforePrint, beforeCount);
    if (!state) state = await triggerSearch(input, id, beforePrint, { skipEnter: true });
    if (!state) {
      // 动作链跑完表格还是没变，最后再确认一次静态证据（可能是刷新期间短暂空表导致快速通道没赶上）
      const staticReason = staticSearchEvidence(id);
      if (staticReason) {
        state = 'static';
        logStep(`列表内容与搜索前一致，但${staticReason}，按搜索生效处理`);
      }
    }
    logStep(`搜索判定：${state || '未生效'}；当前指纹（前 60 字）：${listPrint().slice(0, 60) || '（空）'}`);
    if (!state) {
      throw new Error(`输入「${id}」后商品列表没有刷新，搜索没有生效（可手动点一次「查询」确认页面正常）`);
    }

    // 硬校验：按商品 ID 搜索后应该只剩 1 件。若列表还是多件，说明查询没有作用在列表上，
    // 此时页面上的那条 ID 只是"本来就在列表里"，继续点发布只会发错或触发平台重复拦截。
    let afterCount = resultCount();
    if (afterCount !== null && afterCount > 1) {
      // 分页计数有时比表格晚一拍更新，给它 4 秒同步
      await waitFor(() => {
        const count = resultCount();
        return count !== null && count <= 1;
      }, 4000, 250);
      afterCount = resultCount();
    }
    logStep(`搜索后：${listRows().length} 行，计数 ${afterCount === null ? '未知' : afterCount}`);
    if (afterCount !== null && afterCount > 1) {
      throw new Error(`输入「${id}」并点了查询，但列表仍有 ${afterCount} 件商品，筛选没有真正生效，已停止（避免对错误的商品点发布）`);
    }

    // 走到这里才能用「共 1 件商品」兜底，因为列表确实换了一批数据；
    // 兜底还要求页面留下「搜过这个 ID」的物证，否则宁可跳过
    let found = await waitFor(() => findUniqueResult(id, { beforePrint, requireEvidence: true, input }), 5000, 250);
    if (!found) {
      // 少数情况下列表短暂闪了一下却没真搜，补一次「查询」再等，避免误判该商品不存在
      const retry = findSearchButton(input);
      if (retry) {
        mouseClick(retry);
        found = await waitFor(() => findUniqueResult(id, { beforePrint, requireEvidence: true, input }), 14000, 400);
      }
    }
    if (found && found.empty) throw new Error(`搜索「${id}」没有结果`);
    if (found && found.untrusted) {
      throw new Error(`搜索后只看到一条结果，但页面上找不到「${id}」的痕迹，无法确认是不是这条商品，已跳过（建议在列表显示「商品ID」列）`);
    }
    if (!found || !found.el) throw new Error(`搜索「${id}」后没在列表里找到该商品，可能还在加载或 ID 有误`);
    logStep(`搜索 ${id} 结束：合计 ${Date.now() - searchFrom}ms（等列表停 ${idleMs}ms / 填 ID ${judgeFrom - typedAt}ms / 判定 ${Date.now() - judgeFrom}ms）`);
    return found;
  }

  /**
   * 在已定位的商品行上点「发布相似品」→ 确认 → 等新标签页被接管。
   * 拆出来是给变体模式复用：那里只搜一次源商品，之后每一轮都拿同一行去点。
   */
  async function openSimilarOnRow(found, label, id) {
    if (found.fallback) report(`${label}页面上没有直接显示该 ID，按「共 1 件商品」的唯一结果继续…`);
    logStep(`结果定位方式：${found.fallback ? '共 1 件商品兜底' : 'ID 精确命中'}`);

    report(`${label}找到商品，点「发布相似品」…`);
    // 优先取该商品行内的按钮，避免命中列表顶部的批量操作栏
    const row = rowContainer(found.el);
    logStep(`命中行文本（前 70 字）：${norm(row.textContent).slice(0, 70)}`);
    const inRow = Array.from(row.querySelectorAll('button, a, span, div, [role="button"]'))
      .filter(element => visible(element) && compact(element.textContent) === '发布相似品');
    let button = inRow.length
      ? inRow[0]
      : (similarButtons().length ? nearestTo(similarButtons(), found.el) : null);
    if (!button) {
      // 有些列表把入口收在「更多」里
      const more = Array.from(row.querySelectorAll('button, [role="button"], span, div, a'))
        .filter(element => visible(element) && /^(更多|更多操作|\.\.\.)$/.test(norm(element.textContent)))
        .filter(element => isClickable(element) || isClickable(element.parentElement))[0];
      if (more) {
        mouseClick(more);
        await sleep(700);
        const options = similarButtons();
        if (options.length) button = nearestTo(options, found.el);
      }
    }
    if (!button) throw new Error('找到了商品，但没找到「发布相似品」按钮（该行可能只有「编辑/更多」）');

    mouseClick(button);
    logStep('已点击「发布相似品」');
    const dialog = await waitFor(findConfirmDialog, 9000, 300);
    if (!dialog) throw new Error('点击「发布相似品」后没有出现确认弹窗');
    logStep(`确认弹窗：${norm(dialog.textContent).slice(0, 60)}；按钮：${
      Array.from(dialog.querySelectorAll('button, [role="button"]')).filter(visible)
        .map(node => `「${norm(node.textContent)}」`).join('') || '无'
    }`);

    // 二选一弹窗（发布相似品 / 设置渠道品）：平台默认可能停在「设置渠道品」上，
    // 点不准就会创建成渠道品，所以点完必须校验；选不中直接取消，绝不带着渠道品继续
    const picked = await chooseSimilarOption(dialog);
    if (!picked.ok) {
      clickDialogCancel(dialog);
      logStep(picked.reason);
      throw new Error(`${picked.reason}，已取消本条（避免创建成渠道品）`);
    }
    // 关键顺序：先登记“即将打开发布页”，让后台在**点确认之前**拍下标签页快照。
    // 若放在点击之后，新标签页已在快照里，会被当成“本来就存在的创建页”而拒绝接管。
    // 登记不上就干脆别点：否则会开出一个没人接管的发布页，整条流程只能干等。
    let registered = false;
    try {
      const ack = await chrome.runtime.sendMessage({
        type: 'SIMILAR_OPENED',
        id: String(id || ''),
        // 发布页要据此决定「填标题 + 换主图」：不能靠 storage 里有没有 variantPending，
        // 否则上一批变体留下的残值会污染下一批普通的发布相似品
        variant: runtime.mode === 'variant'
      });
      registered = Boolean(ack && ack.ok);
    } catch {
      registered = false;
    }
    if (!registered) {
      clickDialogCancel(dialog);
      logStep('登记任务失败，已点掉弹窗、不点确认');
      throw new Error('没能登记本条的发布任务（扩展后台可能刚被重载），请重新点一次「开始」');
    }
    await sleep(120);

    if (!(await clickDialogOk(dialog))) {
      const seen = Array.from(dialog.querySelectorAll('button, [role="button"]'))
        .filter(visible)
        .map(node => norm(node.textContent))
        .filter(Boolean);
      try {
        await chrome.runtime.sendMessage({ type: 'SIMILAR_CANCEL' });
      } catch {
        /* 忽略 */
      }
      throw new Error(`确认弹窗里没找到「确认/确定」按钮（实际按钮：${seen.join('、') || '无'}）`);
    }
    logStep('已点「确认」（直接派发到按钮），等待新标签页被接管…');
    await sleep(400);

    // 点完再看一眼：弹窗还开着、后台也没见到新标签 → 点没被平台接住，补一次（只补一次）
    const stillOpen = findConfirmDialog();
    if (stillOpen) {
      const pendingNow = await readPending();
      const createdNow = pendingNow && Array.isArray(pendingNow.created) ? pendingNow.created.length : 0;
      if (!createdNow) {
        logStep('弹窗仍在且没有新标签，补点一次「确认」');
        await clickDialogOk(stillOpen);
        await sleep(500);
      }
    }
    if (!findConfirmDialog()) logStep('弹窗已关闭');

    // 弹窗关了却没新标签：问后台平台有没有尝试 window.open。
    // 合成的点击没有「用户激活」，平台的 window.open 很可能被浏览器弹窗拦截（返回 null），
    // 于是弹窗照常关闭、新页却一个都没有。被拦时由扩展自己 chrome.tabs.create 补开。
    await sleep(1200);
    const afterClick = await readPending();
    if (!(afterClick && afterClick.sent) && !findConfirmDialog()) {
      try {
        const grab = await chrome.runtime.sendMessage({ type: 'SIMILAR_GRAB_URL' });
        if (grab && grab.opened) {
          logStep(`平台的新页被浏览器拦下，已由扩展打开：${grab.url}`);
        } else if (grab && grab.succeeded) {
          logStep('平台已自行打开新页，等待接管…');
        } else if (grab) {
          logStep(`平台没有尝试打开新页（捕获 window.open ${grab.captured} 次），确认点击可能没被平台接住`);
        }
      } catch {
        /* 扩展被重载时忽略 */
      }
    }

    // 点了确认 ≠ 发布页开了：等后台真正接管新标签页，再往上报“已打开发布页”
    const outcome = await waitOpenOutcome(OPEN_WAIT);
    const toast = findFailureToast();
    logStep(`接管结果：${outcome.ok ? '已接管' : outcome.gone ? '登记被撤销/没开新标签' : outcome.closed ? '弹窗已关闭且没有新标签页' : `${Math.round(OPEN_WAIT / 1000)} 秒内无新标签页`}${toast ? `；平台提示：${toast}` : ''}`);
    if (!outcome.ok) {
      if (!outcome.gone) {
        try {
          await chrome.runtime.sendMessage({ type: 'SIMILAR_CANCEL' });
        } catch {
          /* 忽略 */
        }
      }
      const hint = /重复|已发布|已存在|已生成|不可/.test(toast)
        ? `平台提示「${toast}」`
        : '平台没有打开发布页（确认点击可能没被接住，或该商品当前状态不允许发布）';
      throw new Error(`点了确认但没开新标签页：${hint}，本条跳过`);
    }
    report(`${label}已打开发布页，自动发布中…`);
    return { opened: true };
  }

  /** 旧链上新的单条流程：搜一次 → 点开 → 等接管 */
  async function searchAndOpenSimilar(id, index, total) {
    const label = `第 ${index + 1}/${total} 条：`;
    const found = await searchSource(id, label);
    return openSimilarOnRow(found, label, id);
  }

  /* ---------------- 发布页：填标题 / 换主图（变体模式） ---------------- */

  /**
   * 读列表页写下的「这一条用哪个标题、哪张图」。
   * 队列在列表页，发布页是另一个标签页，只能靠 storage 交接。
   */
  function readVariantPending() {
    return new Promise(resolve => {
      try {
        chrome.storage.local.get(['variantPending'], data => {
          resolve(data && data.variantPending ? data.variantPending : null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  const SHORT_TITLE_LIMIT = 24;
  const SHORT_TITLE_LIMIT_MIXED = 23;
  const MIXED_TITLE_RE = /[0-9０-９A-Za-zＡ-Ｚａ-ｚ]/;

  /** 按用户看到的字符数算（emoji 算一个，不按 UTF-16 拆半） */
  function charLength(value) {
    return Array.from(String(value ?? '')).length;
  }

  /**
   * 一个字符占几个「字符位」：半角可打印 ASCII 算 1，其余（汉字、全角、emoji）算 2。
   * 抖店的 24 字符上限按这个算 —— 24 个汉字等于 48 位，会被判超限。
   */
  function charWidth(ch) {
    const code = String(ch ?? '').codePointAt(0) || 0;
    return code >= 0x20 && code <= 0x7e ? 1 : 2;
  }

  /**
   * 商品标题 → 导购短标题：按**字符位**累计，最多 24 位（含英文/数字时 23 位）。
   * 也就是纯中文最多 12 个汉字。app/shared/titles.js 有一份同样的实现，
   * tests/check-variants.js 会比对两边结果。
   */
  function shortTitleOf(title) {
    const chars = Array.from(String(title ?? '').trim());
    if (!chars.length) return '';
    const limit = MIXED_TITLE_RE.test(chars.join('')) ? SHORT_TITLE_LIMIT_MIXED : SHORT_TITLE_LIMIT;
    let width = 0;
    let cut = '';
    for (const ch of chars) {
      const next = width + charWidth(ch);
      if (next > limit) break;
      width = next;
      cut += ch;
    }
    const trimmed = cut.replace(/[\s,，、;；:：!！?？.。/／|｜·]+$/, '').trim();
    return trimmed || cut.trim();
  }

  /**
   * 发布页上的两个标题框：商品标题（完整）与导购短标题（24 字）。
   * 认法：placeholder/aria-label 的文案 → 输入框所在行上的标签文字 → maxlength 大小兜底。
   *
   * 行标签只认「最近一层含『标题』字样、且长度不超过 120」的容器：
   * 再往上就是整个基础信息表单，里面同时有「商品标题」和「导购短标题」两个词，
   * 拿它判断会把两个框认成同一个。
   */
  function titleFields() {
    const fields = allVisible('input, textarea')
      .filter(element => !element.disabled && !element.readOnly)
      .filter(element => {
        const type = String(element.type || '').toLowerCase();
        return element.tagName === 'TEXTAREA' || type === '' || type === 'text';
      });

    const hints = element => `${element.placeholder || ''} ${element.getAttribute('aria-label') || ''} ${element.getAttribute('name') || ''}`;
    /**
     * 找输入框所在行的标签文字。
     * exclude 用来挡「外层容器同时包住两个标题框」的情况：那一层两个词都有，
     * 拿它判断会把商品标题框认成短标题框（反之亦然）。挡掉后交给 maxlength 兜底。
     */
    const nearLabel = (element, pattern, exclude) => {
      let node = element.parentElement;
      for (let depth = 0; node && depth < 5; depth++, node = node.parentElement) {
        const text = norm(node.textContent || '');
        if (!text || text.length > 120) continue;
        if (!/标题/.test(text)) continue;
        if (exclude && exclude.test(text)) return false;
        return pattern.test(text);
      }
      return false;
    };
    const topMost = list => list
      .slice()
      .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top)[0] || null;

    // 先认短标题：它的名字更独特，认错方向再反过来排除不容易串
    const short = fields.find(element => /导购短标题|短标题/.test(hints(element)))
      || fields.find(element => nearLabel(element, /导购短标题/, /商品标题/))
      || fields.find(element => nearLabel(element, /短标题/, /商品标题/))
      || null;

    const rest = fields.filter(element => element !== short);
    let product = rest.find(element => /商品标题/.test(hints(element)))
      || rest.find(element => nearLabel(element, /商品标题/, /短标题/))
      || null;

    if (!product) {
      // 兜底：整页最靠上的长文本框（商品标题上限 60，短标题只有 24）
      const long = rest.filter(element => Number(element.maxLength) > SHORT_TITLE_LIMIT);
      const typical = long.filter(element => {
        const max = Number(element.maxLength);
        return max >= 40 && max <= 80;
      });
      product = topMost(typical.length ? typical : (long.length ? long : rest));
    }

    let shortField = short;
    if (!shortField && product) {
      // 短标题框没认出来时，先找 maxlength 正好 24 的，再放宽到 40 以内；
      // 认不出就跳过（不阻断整条）
      const pool = fields.filter(element => element !== product);
      const exact = pool.filter(element => Number(element.maxLength) === SHORT_TITLE_LIMIT);
      shortField = topMost(exact.length ? exact : pool.filter(element => {
        const max = Number(element.maxLength);
        return max > 0 && max <= 40;
      }));
    }

    // 最后交叉校验一次：商品标题的上限一定比短标题大
    if (product && shortField) {
      const a = Number(product.maxLength);
      const b = Number(shortField.maxLength);
      if (a > 0 && b > 0 && a < b) {
        const swap = product;
        product = shortField;
        shortField = swap;
      }
    }

    return { product, short: shortField };
  }

  /** 往一个标题框写值：受控组件吞掉赋值时改走插入文本，写完必须核对 */
  async function writeTitleField(field, value, label, options = {}) {
    let target = String(value ?? '');
    const max = Number(field.maxLength);
    if (max > 0 && charLength(target) > max) {
      if (!options.clip) {
        throw new Error(`${label} ${charLength(target)} 字，超过输入框上限 ${max} 字，已停止这一条`);
      }
      target = Array.from(target).slice(0, max).join('');
    }

    field.focus();
    if (typeof field.select === 'function') field.select();
    setNativeValue(field, target);
    await sleep(200);

    let actual = String(field.value || '').trim();
    if (actual !== target) {
      // 受控组件偶尔吞掉一次性赋值，改走「插入文本」路径
      try {
        if (typeof field.select === 'function') field.select();
        document.execCommand('insertText', false, target);
      } catch {
        /* 忽略 */
      }
      await sleep(250);
      actual = String(field.value || '').trim();
    }

    if (actual !== target) {
      // 平台按自己的宽度规则截断时，实际值会是目标值的前缀（短标题常见），
      // 这种情况不算失败，按平台收下的值继续
      if (options.lenient && actual && target.startsWith(actual)) {
        logStep(`${label}被平台截到 ${charLength(actual)} 字，按实际值继续`);
        return actual;
      }
      throw new Error(`${label}没写进去：期望 ${charLength(target)} 字，实际 ${charLength(actual)} 字`);
    }
    return actual;
  }

  async function fillPublishTitle(title) {
    const value = String(title || '').trim();
    if (!value) throw new Error('这一条没有标题');

    const fields = await waitFor(() => {
      const found = titleFields();
      return found && found.product ? found : null;
    }, 30000, 500);
    if (!fields || !fields.product) throw new Error('发布页没找到「商品标题」输入框');

    const actual = await writeTitleField(fields.product, value, '商品标题');
    logStep(`商品标题已填入（${charLength(actual)} 字）`);

    const shortValue = shortTitleOf(value);
    // 短标题框偶尔比商品标题晚半拍渲染，给它一点时间再判定「这一页没有」
    const shortField = fields.short || await waitFor(() => titleFields().short, 1500, 250);
    // 万一两个名字都指向同一个框，宁可少填也不能把短标题盖到商品标题上
    if (!shortField || shortField === fields.product) {
      logStep('这一页没找到独立的「导购短标题」输入框，跳过');
      return actual;
    }
    if (!shortValue) return actual;
    // 短标题是派生值，平台若只允许 23 字就直接截，不算失败
    const shortActual = await writeTitleField(shortField, shortValue, '导购短标题', { clip: true, lenient: true });
    logStep(`导购短标题已填入（${charLength(shortActual)} 字）：${shortActual}`);
    return actual;
  }

  /** 主图区块：从「*主图」标题往上找，直到包含「导入抖店图库 / 上传图片」的容器 */
  function mainImageArea() {
    const heads = allVisible('div, span, label, h3, h4, p')
      .filter(element => /^[*＊]?\s*主图$/.test(norm(element.textContent)))
      .filter(element => element.getBoundingClientRect().height <= 44);
    for (const head of heads) {
      let node = head.parentElement;
      for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
        if (/导入抖店图库|上传图片|从主图填入/.test(node.textContent || '')) return node;
      }
    }
    return null;
  }

  /** 主图区里的图片，按「先上后左」排序，第一张就是主图第一张 */
  function mainImageList() {
    const area = mainImageArea();
    if (!area) return [];
    return Array.from(area.querySelectorAll('img'))
      .filter(visible)
      .filter(element => {
        const rect = element.getBoundingClientRect();
        if (rect.width < 56 || rect.height < 56) return false;
        const src = String(element.currentSrc || element.src || '');
        return /ecombdimg|ecom-shop-material|\.(jpe?g|png|webp)/i.test(src);
      })
      .sort((left, right) => {
        const a = left.getBoundingClientRect();
        const b = right.getBoundingClientRect();
        if (Math.abs(a.top - b.top) > 14) return a.top - b.top;
        return a.left - b.left;
      });
  }

  /** 对图片及其三层祖先都派发 hover：浮层可能绑在父级容器上，位置不固定 */
  function hoverAround(image) {
    let node = image;
    for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
      hoverElement(node);
    }
  }

  /** hover 的目标：含「编辑 / 删除」的图容器；找不到就退回 img 的父级 */
  function firstMainImageBox(image) {
    let node = image;
    for (let depth = 0; node && depth < 3; depth++, node = node.parentElement) {
      const rect = node.getBoundingClientRect();
      if (rect.width >= 60 && rect.height >= 60 && /编辑|删除/.test(node.textContent || '')) return node;
    }
    return (image && image.parentElement) || image;
  }

  /**
   * 合成 hover：四个入口（智能创作/好图复刻/本地替换/图库替换）是 hover 才渲染的。
   * mouseenter 不冒泡，必须直接派发到目标元素；React 的 onMouseEnter 实际监听 mouseover。
   */
  function hoverElement(element) {
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: Math.round(rect.left + rect.width / 2),
      clientY: Math.round(rect.top + rect.height / 2)
    };
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
      try {
        element.dispatchEvent(new MouseEvent(type, init));
      } catch {
        /* 忽略 */
      }
    }
  }

  /** 悬停菜单里的「图库替换」，取最内层那个（外层容器文本可能也含这四个字） */
  function findLibraryReplace() {
    return allVisible('button, [role="button"], div, span, a')
      .filter(element => compact(element.textContent) === '图库替换')
      .sort((left, right) => left.querySelectorAll('*').length - right.querySelectorAll('*').length)[0] || null;
  }

  function findLibrarySearch(root = document) {
    return Array.from(root.querySelectorAll('input'))
      .filter(visible)
      .find(element => /查询图片名称|图片名称|图片名/.test(
        `${element.placeholder || ''} ${element.getAttribute('aria-label') || ''}`
      )) || null;
  }

  /** 素材库弹层：从「查询图片名称」的输入框往上找 modal/dialog 容器 */
  function findLibraryDialog() {
    const input = findLibrarySearch();
    if (!input) return null;
    let node = input;
    for (let depth = 0; node && depth < 12; depth++, node = node.parentElement) {
      const cls = String(node.className || '');
      const rect = node.getBoundingClientRect();
      if (/modal|dialog|drawer|popup/i.test(cls) && rect.width > 300 && rect.height > 200) return node;
    }
    return document.body;
  }

  /**
   * 把关键词写进素材库搜索框。
   *
   * 关键：平台的输入框是受控组件，直接改 DOM 的 value（setNativeValue）不会更新它的 state，
   * 下一次渲染会把值打回上一个关键词 —— 于是平台按旧词搜索，我们却以为搜了新词，
   * 表现就是「有时能搜到、有时搜不到，而且每次搜不到的那张都不一样」（取决于渲染/防抖的时序）。
   * execCommand('insertText') 触发的是真实输入事件，React 会同步 state，所以优先走它。
   */
  async function typeLibrarySearch(name) {
    let input = findLibrarySearch();
    if (!input) return false;
    try {
      input.focus();
      input.select();
    } catch {
      /* 忽略 */
    }

    // 先清空：输入框里留着上一次的关键词会干扰平台自己的搜索
    setNativeValue(input, '');
    await sleep(120);
    // 清空也可能触发重渲染，重新取一次再输入，别对着已经换掉的节点打字
    input = findLibrarySearch() || input;
    try {
      input.focus();
      input.select();
    } catch {
      /* 忽略 */
    }

    let typed = false;
    try {
      typed = document.execCommand('insertText', false, name);
    } catch {
      typed = false;
    }
    if (!typed || String(input.value || '') !== name) setNativeValue(input, name);
    await sleep(320);

    // 值被打回去了（state 没跟上），再插一次
    if (String(input.value || '') !== name) {
      const retryInput = findLibrarySearch() || input;
      try {
        retryInput.focus();
        retryInput.select();
        document.execCommand('insertText', false, name);
      } catch {
        /* 忽略 */
      }
      if (String(retryInput.value || '') !== name) setNativeValue(retryInput, name);
      await sleep(220);
      return typeCheck(retryInput, name);
    }

    return typeCheck(input, name);
  }

  /** 二次确认输入框里的值（顺便把回车发出去） */
  function typeCheck(input, name) {
    pressKey(input, 'Enter', 13);
    return String(input.value || '') === name;
  }

  /** 素材库的「查询 / 搜索」按钮（有的库只认按钮，不认回车） */
  function findLibraryQueryButton(root) {
    if (!root) return null;
    return Array.from(root.querySelectorAll('button, [role="button"], a, span, div'))
      .filter(visible)
      .filter(element => /^(查询|搜索)$/.test(compact(element.textContent)))
      .sort((left, right) => {
        const a = left.getBoundingClientRect();
        const b = right.getBoundingClientRect();
        return a.width * a.height - b.width * b.height; // 取最内层那个小元素
      })[0] || null;
  }

  /** 搜索框右侧那个纯图标按钮（没有文字时的兜底） */
  function findSearchIconButton(input) {
    if (!input) return null;
    const box = input.getBoundingClientRect();
    const near = Array.from(document.querySelectorAll('button, [role="button"], svg, i, span, div'))
      .filter(visible)
      .filter(element => {
        const rect = element.getBoundingClientRect();
        if (rect.width > 60 || rect.height > 60 || rect.width < 8 || rect.height < 8) return false;
        // 落在输入框右侧 70px 内、垂直方向基本对齐
        if (rect.left < box.right - 8 || rect.left > box.right + 70) return false;
        return rect.bottom > box.top && rect.top < box.bottom;
      })
      .sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });

    const innermost = near[0];
    if (!innermost) return null;
    // 图标本身点不动，往上找一层可点的
    let node = innermost;
    for (let depth = 0; node && depth < 3; depth++, node = node.parentElement) {
      if (isClickable(node)) return node;
    }
    return innermost;
  }

  /** 在素材列表里往下滚动找目标（搜索没生效时兜底：列表是整个文件夹，目标可能在下方） */
  async function scrollLibraryFor(findTarget, rounds = 8) {
    const hit = findTarget();
    if (hit) return hit;
    for (let index = 0; index < rounds; index++) {
      const dialog = findLibraryDialog();
      const grid = libraryGrid(dialog) || dialog;
      if (!grid) return null;
      const scroller = grid.scrollHeight > grid.clientHeight + 8 ? grid : (grid.parentElement || grid);
      try {
        scroller.scrollTop = scroller.scrollHeight;
      } catch {
        /* 忽略 */
      }
      await sleep(650);
      const found = findTarget();
      if (found) return found;
    }
    return null;
  }

  /** 素材网格：弹层里图片最多的那个容器（会随搜索整块重渲染，别长期持有） */
  function libraryGrid(dialog) {
    if (!dialog) return null;
    let best = null;
    for (const grid of Array.from(dialog.querySelectorAll('[class*="grid" i]'))) {
      const count = Array.from(grid.children)
        .filter(child => child.querySelector && child.querySelector('img')).length;
      if (count && (!best || count > best.count)) best = { grid, count };
    }
    return best ? best.grid : null;
  }

  /**
   * 素材卡片列表。
   * 优先从「文件名节点」往上回溯到卡片：卡片容器的 class 平台每次发版都可能改，
   * 文件名节点（fileName）稳定得多。一个都回溯不到才退回「网格子元素」。
   */
  function libraryCards(dialog) {
    if (!dialog) return [];
    const looksLikeCard = element => Boolean(
      element && element !== dialog && element.querySelector
      && element.querySelector('img')
      && /\.(?:jpe?g|png|webp|gif|bmp)/i.test(element.textContent || '')
    );

    const cards = [];
    for (const node of Array.from(dialog.querySelectorAll('[class*="fileName" i]'))) {
      let card = node;
      for (let depth = 0; card && depth < 5; depth++, card = card.parentElement) {
        if (card === dialog) break;
        if (looksLikeCard(card)) break;
      }
      if (looksLikeCard(card) && !cards.includes(card)) cards.push(card);
    }
    if (cards.length) return cards;

    const grid = libraryGrid(dialog);
    if (grid) {
      return Array.from(grid.children).filter(child => child.querySelector && child.querySelector('img'));
    }
    return [];
  }

  const NAME_EXT_RE = /\.(?:jpe?g|png|webp|gif|bmp)/i;

  /**
   * 从一段文本里挑出文件名。
   *
   * 这里**不能**按空白切一段：文件名本身就可能带空格。
   * 0.9.9 之前用的是 /[^\s/\\]+\.(jpg)/，于是「创意图 (4).jpg」被切成「(4).jpg」，
   * 搜索明明命中了唯一一张图，却因为「名字对不上」被判成没搜到，
   * 接着清空重搜、再判失败 —— 日志里「列表 1 张：(4).jpg」就是这么来的。
   * 改成「取到扩展名结尾为止」，名字里的空格原样保留。
   */
  function pickFileName(value) {
    const text = norm(value);
    if (!text || !NAME_EXT_RE.test(text)) return '';
    const found = text.match(/^(.*?\.(?:jpe?g|png|webp|gif|bmp))/i);
    return (found ? found[1] : text).trim();
  }

  /**
   * 卡片上的文件名。平台有三种给法，都要试：
   *   1. 文件名节点（fileName）的文本；
   *   2. 节点/图片的 title、alt（名字被拆成多个节点时全名常在这里）；
   *   3. 整张卡片的文本（兜底，里面还夹着尺寸、大小）。
   */
  function cardName(card) {
    if (!card) return '';
    const node = card.querySelector('[class*="fileName" i]') || card.querySelector('[class*="name" i]');
    const image = card.querySelector('img');
    const attr = (element, name) => (element && element.getAttribute ? element.getAttribute(name) : '');

    const direct = [
      node ? node.textContent : '',
      attr(node, 'title'),
      attr(image, 'alt'),
      attr(image, 'title'),
      attr(card, 'title')
    ];
    const named = direct.map(pickFileName).filter(Boolean);
    // 名字被拆成多个节点时，节点文本只有后半截，全名落在 title/alt 里 —— 取最长的那份
    if (named.length) {
      return named.sort((left, right) => right.length - left.length)[0];
    }
    const whole = pickFileName(card.textContent);
    if (whole) return whole;
    // 一个都不像文件名：把原文带回日志，下次能直接看出平台改成了什么样
    return norm(node ? node.textContent : card.textContent).slice(0, 40);
  }

  function stripExtName(name) {
    return String(name || '').replace(/\.(jpe?g|png|webp|gif|bmp)$/i, '');
  }

  /**
   * 文件名标准化：小写、去空白、全角括号/冒号转半角。
   * 平台有时把「创意图 (2).jpg」显示成「创意图（2）.jpg」或吃掉空格，逐字比会认不出。
   */
  function normalizeName(value) {
    return norm(value)
      .toLowerCase()
      .replace(/（/g, '(')
      .replace(/）/g, ')')
      .replace(/：/g, ':')
      .replace(/\s+/g, '');
  }

  /**
   * 名字的「尾段」：按空格切，取最后一段。「创意图 (4).jpg」→「(4).jpg」。
   * 平台有时只把这半截渲染进 DOM（前半段在另一个节点里），搜索却已经是按全名搜的。
   */
  function nameTail(name) {
    const text = norm(name);
    if (!text) return '';
    const parts = text.split(' ');
    return normalizeName(parts[parts.length - 1]);
  }

  /** 尾段是不是「(4).jpg / 4.jpg」这种纯编号 —— 只有这种才允许按尾段认，避免前缀丢掉时认错图 */
  const INDEX_TAIL_RE = /^\(?\d+\)?\.(?:jpe?g|png|webp|gif|bmp)$/;

  /**
   * 卡片名与目标名的匹配分：3 = 文件名全等，2 = 去扩展名后相等，1 = 尾段编号对上，0 = 不匹配。
   * 不用「包含」：搜 1.jpg 时 11.jpg 也包含它，会选错图。
   */
  function nameScore(cardText, imageName) {
    const full = normalizeName(imageName);
    if (!full) return 0;
    const text = normalizeName(cardText);
    if (!text) return 0;
    const body = normalizeName(stripExtName(imageName));

    const tokens = [text];
    const found = text.match(/[^\s/\\]+\.(?:jpe?g|png|webp|gif|bmp)/i);
    if (found) tokens.push(normalizeName(found[0]));

    if (tokens.some(token => token === full)) return 3;
    if (tokens.some(token => normalizeName(stripExtName(token)) === body)) return 2;

    // 只读到「(4).jpg」这半截时的兜底：编号一致就算同一张
    const tail = nameTail(imageName);
    if (tail && INDEX_TAIL_RE.test(tail) && nameTail(cardText) === tail) return 1;
    return 0;
  }

  /** 卡片名与目标名是否算同一张 */
  function nameMatches(cardText, imageName) {
    return nameScore(cardText, imageName) > 0;
  }

  /**
   * 卡片当前是否选中。
   * 只认可靠信号：原生 checkbox 的 checked、`aria-checked`。
   * 自定义勾选框靠「点前点后类名变多」判断（见 checkMarks），
   * known=false 表示认不出来 —— 调用方不能把「认不出」当成功。
   */
  function cardSelectedState(card) {
    const box = card.querySelector('input[type="checkbox"]');
    if (box) return { known: true, selected: box.checked };

    const aria = card.querySelector('[aria-checked]');
    if (aria) {
      const value = String(aria.getAttribute('aria-checked')).toLowerCase();
      if (value === 'true') return { known: true, selected: true };
      if (value === 'false') return { known: true, selected: false };
    }

    return { known: false, selected: false };
  }

  /**
   * 勾选标记的个数（class 里带 checked / selected 的元素）。
   * 只用来比较「点之前 vs 点之后」有没有多出标记，不单独当「已选中」的判据 ——
   * 卡片上本来就可能有 active 之类常驻类，拿它当已选中会误判成「一条都能选中」，反而更危险。
   */
  function checkMarks(card) {
    try {
      return card.querySelectorAll(
        '[class*="checked" i], [class*="selected" i], [data-checked="true"], [data-selected="true"]'
      ).length;
    } catch {
      return 0;
    }
  }

  /**
   * 卡片外观签名：认不出勾选状态时，用它判断「点了之后有没有变化」。
   * 除了卡片自身的样式，把后代的 class 也拼进去 —— 勾选框往往只是个小方块，
   * 变了样子但卡片本身不一定换样式，只看卡片会漏掉。
   */
  function cardLook(card) {
    try {
      const style = getComputedStyle(card);
      let children = '';
      try {
        children = Array.from(card.querySelectorAll('*'))
          .slice(0, 40)
          .map(element => String(element.className || ''))
          .join(',');
      } catch {
        /* 个别环境拿不到后代就只比卡片自身 */
      }
      return `${card.className}|${style.borderTopColor}|${style.boxShadow}|${style.backgroundColor}|${children}`.slice(0, 600);
    } catch {
      return '';
    }
  }

  /** 勾选框在卡片里的相对位置（0~1），拿不到就返回 null */
  function boxRatio(card, box) {
    try {
      const cardRect = card.getBoundingClientRect();
      const boxRect = box.getBoundingClientRect();
      if (cardRect.width < 2 || cardRect.height < 2) return null;
      // 尺寸为 0 说明它被藏起来了，位置没有参考价值
      if (boxRect.width < 2 || boxRect.height < 2) return null;
      const x = (boxRect.left + boxRect.width / 2 - cardRect.left) / cardRect.width;
      const y = (boxRect.top + boxRect.height / 2 - cardRect.top) / cardRect.height;
      if (!(x > -0.05 && x < 1.05 && y > -0.05 && y < 1.05)) return null;
      return [Math.min(Math.max(x, 0.03), 0.97), Math.min(Math.max(y, 0.03), 0.97)];
    } catch {
      return null;
    }
  }

  /**
   * 选中一张素材。
   * 抖店素材卡片的勾选框压在**缩略图右上角**（不在卡片本体里，也可能是个透明 input），
   * 所以点卡片中心只会点到图片。按「勾选框 click() → 直接派发 → 外层 → 勾选框实际位置
   * → 缩略图右上角 → 卡片右上角 → 中心」逐个试，每一步都校验，
   * 全都不成才判失败 —— 绝不在没选中的情况下继续点「确定」。
   *
   * 参数可以是卡片元素，也可以是「取卡片」的函数：列表会随搜索整块重渲染，
   * 旧引用会脱离文档、点了也没反应，所以每换一种点法都重新取一次。
   */
  async function selectLibraryCard(source) {
    const getCard = typeof source === 'function' ? source : () => source;
    const first = getCard();
    if (!first) return { ok: false, how: '卡片还没渲染出来' };
    if (cardSelectedState(first).selected) return { ok: true, how: '本来就已经勾选' };

    const before = cardLook(first);
    const marks = checkMarks(first);
    // 点了一次之后可能「勾上又一次点掉了」，所以每一步都要重看状态
    const picked = card => {
      if (!card) return false;
      const state = cardSelectedState(card);
      if (state.selected) return true;
      if (!state.known && (checkMarks(card) > marks || cardLook(card) !== before)) return true;
      return false;
    };

    const boxOf = card => card.querySelector('input[type="checkbox"], [role="checkbox"]');
    const wrapOf = card => {
      const box = boxOf(card);
      return box && box.parentElement !== card ? box.parentElement : null;
    };

    const plan = [
      { name: '勾选框 click()', run: card => { const box = boxOf(card); return box ? box.click() : false; } },
      { name: '勾选框直接派发事件', run: card => { const box = boxOf(card); return box ? mouseClick(box, { strict: true }) : false; } },
      { name: '勾选框外层', run: card => { const wrap = wrapOf(card); return wrap ? mouseClick(wrap, { strict: true }) : false; } },
      { name: '勾选框外层坐标点击', run: card => { const wrap = wrapOf(card); return wrap ? mouseClick(wrap) : false; } },
      {
        name: '勾选框实际位置',
        run: card => {
          const box = boxOf(card);
          const ratio = box ? boxRatio(card, box) : null;
          return ratio ? mouseClick(card, { ratio }) : false;
        }
      },
      {
        name: '缩略图右上角',
        run: card => {
          const thumb = card.querySelector('img');
          return thumb ? mouseClick(thumb, { ratio: [0.9, 0.1] }) : false;
        }
      },
      { name: '卡片右上角', run: card => mouseClick(card, { ratio: [0.9, 0.1] }) },
      { name: '卡片中心', run: card => mouseClick(card) },
    ];

    for (const step of plan) {
      const card = getCard();
      if (!card) return { ok: false, how: '卡片在点击过程中消失了（列表又刷新了一次）' };
      try {
        step.run(card);
      } catch {
        continue;
      }
      await sleep(280);
      if (picked(getCard() || card)) return { ok: true, how: step.name };
    }

    return { ok: false, how: '所有点击方式都没能让它出现勾选' };
  }

  /** 关掉素材库弹窗（没选中素材时用，避免弹窗留着挡住发布页） */
  function closeLibraryDialog(dialog) {
    if (!dialog) return false;
    const cancel = Array.from(dialog.querySelectorAll('button, [role="button"]'))
      .filter(visible)
      .filter(element => /^(取消|关闭)$/.test(norm(element.textContent)))[0];
    return cancel ? mouseClick(cancel) : false;
  }

  function findLibraryConfirm(dialog) {
    return Array.from(dialog.querySelectorAll('button, [role="button"]'))
      .filter(visible)
      .filter(element => /^(确定|确认|使用|选好了|完成|添加)$/.test(norm(element.textContent)))
      .sort((left, right) => right.getBoundingClientRect().top - left.getBoundingClientRect().top)[0] || null;
  }

  /**
   * 用「图库替换」把主图第一张换成素材库里指定文件名的图。
   * 只换第一张：悬停菜单挂在第一张图上，选完素材库点确定，平台自己替换那一格。
   */
  async function replaceMainImageViaLibrary(imageName) {
    // 发布页刚打开时主图区可能还没渲染完，等第一张出现再动手（只填模式没有后续的发布等待兜底）
    const before = await waitFor(() => mainImageList()[0], 20000, 500);
    if (!before) {
      throw new Error('发布页没找到主图第一张（没认出主图区块，或图片还没加载完）');
    }
    const beforeSrc = String(before.currentSrc || before.src || '');

    hoverAround(before);
    let button = await waitFor(findLibraryReplace, 4000, 250);
    if (!button) {
      // 淡入动画期间按钮可能还没挂上，等一拍再 hover 一次
      await sleep(400);
      hoverAround(before);
      button = await waitFor(findLibraryReplace, 5000, 250);
    }
    if (!button) {
      const seen = allVisible('button, [role="button"], div, span')
        .filter(element => /替换|图库|复刻/.test(norm(element.textContent)))
        .map(element => norm(element.textContent).slice(0, 10))
        .slice(0, 8);
      throw new Error(`主图悬停菜单里没找到「图库替换」（看到：${seen.join('、') || '无'}）`);
    }
    mouseClick(button);
    logStep('已点击「图库替换」');

    const dialog = await waitFor(findLibraryDialog, 15000, 400);
    if (!dialog) throw new Error('点击「图库替换」后没有出现素材库弹窗');
    if (!findLibrarySearch(dialog)) throw new Error('素材库弹窗里没有「查询图片名称」搜索框');

    // 素材库会随搜索整块重渲染，旧节点会脱离文档 —— 每次都重新找，不长期持有
    const liveDialog = () => (dialog.isConnected ? dialog : findLibraryDialog());
    const liveInput = () => findLibrarySearch(liveDialog() || document);

    // 搜索没有真正生效时，列表里是整个文件夹的图，目标不一定在第一张，
    // 所以扫全部卡片取「匹配分最高」的那张，而不是只看第一张
    let looseLogged = false;
    const findTarget = () => {
      const scope = liveDialog();
      if (!scope) return null;
      const cards = libraryCards(scope);
      let best = null;
      for (const card of cards) {
        const score = nameScore(cardName(card), imageName);
        if (!score) continue;
        if (!best || score > best.score) best = { card, score };
        if (score === 3) break;
      }
      if (best) return best.card;
      // 最后一道兜底：搜索框里还是我们的词、列表只剩一张 —— 搜索确实生效了，
      // 只是卡片上的名字没读全（平台只渲染了后半截）。这时认这张，
      // 别去清空搜索框：一清空列表就变回整个文件夹，永远搜不到。
      if (cards.length === 1 && String((findLibrarySearch(scope) || {}).value || '') === imageName) {
        if (!looseLogged) {
          looseLogged = true;
          logStep(`搜索只回了 1 张（名称读到「${cardName(cards[0]) || '空'}」），按搜索结果认定为目标图`);
        }
        return cards[0];
      }
      return null;
    };
    const listNames = () => {
      const scope = liveDialog();
      return scope ? libraryCards(scope).map(card => cardName(card)).filter(Boolean) : [];
    };
    const searchValue = () => {
      const input = liveInput();
      return input ? String(input.value || '') : '';
    };

    logStep(`素材库已打开，搜索「${imageName}」`);
    const typed = await typeLibrarySearch(imageName);
    if (!typed) logStep('搜索框的值没能保留（平台把它打回去了），继续按下面的兜底试');

    let target = await waitFor(findTarget, 8000, 350);

    // 1) 回车可能没被平台接住（有的库只认「查询」按钮），补点一次
    if (!target) {
      const names = listNames();
      logStep(`回车后没匹配到（列表 ${names.length} 张：${names.slice(0, 3).join('、') || '空'}；搜索框=「${searchValue()}」），补点「查询」再等`);
      const query = findLibraryQueryButton(liveDialog()) || findSearchIconButton(liveInput());
      if (query) {
        mouseClick(query);
        target = await waitFor(findTarget, 8000, 350);
      } else {
        logStep('没找到「查询」按钮，跳过这一步');
      }
    }

    // 2) 输入框是受控组件，偶尔把值打回上一个关键词；只有**值真的变了**才清空重打。
    //    值还是我们的词就说明搜索已生效，此时清空等于把结果扔掉。
    if (!target && searchValue() !== imageName) {
      logStep(`搜索框被平台改成「${searchValue() || '空'}」，清空重新输入一次`);
      await typeLibrarySearch(imageName);
      const query = findLibraryQueryButton(liveDialog()) || findSearchIconButton(liveInput());
      if (query) mouseClick(query);
      target = await waitFor(findTarget, 8000, 350);
    }

    // 3) 搜索彻底没生效时，列表是整个文件夹；往下滚动加载，把后面的图也过一遍
    if (!target) {
      logStep('搜索可能没生效，改为在列表里往下滚动寻找');
      target = await scrollLibraryFor(findTarget, 8);
    }

    if (!target) {
      const names = listNames();
      const raw = libraryCards(liveDialog()).slice(0, 3)
        .map(card => norm(card.textContent).slice(0, 24))
        .filter(Boolean);
      closeLibraryDialog(liveDialog());
      throw new Error(names.length
        ? `素材库里没搜到「${imageName}」（列表 ${names.length} 张，前三个：${names.slice(0, 3).join('、') || '名称读不出'}；原文：${raw.join(' / ') || '空'}），请确认左侧已选中目标文件夹`
        : `素材库里没搜到「${imageName}」（列表是空的，搜索框=「${searchValue()}」），请确认左侧已选中目标文件夹、且图库里有这张图`);
    }

    // 传函数而不是元素：列表重渲染后旧元素点不动，selectLibraryCard 会重新取
    const picked = await selectLibraryCard(findTarget);
    if (!picked.ok) {
      // 没勾上就别点确定：平台会静默不响应，白等到超时，主图还可能被换成别的
      closeLibraryDialog(liveDialog());
      throw new Error(`素材库里没能选中「${imageName}」（${picked.how}），已取消，避免主图被换错`);
    }
    logStep(`已选中素材「${cardName(findTarget()) || imageName}」（${picked.how}）`);

    const confirm = findLibraryConfirm(liveDialog());
    if (!confirm) throw new Error('素材库弹窗里没找到「确定」按钮');
    mouseClick(confirm);
    logStep('已点「确定」，等待主图更新…');

    // 点了确定必须看到弹窗真的关掉：没关闭说明平台没接受（典型原因就是没选中素材）
    let closed = await waitFor(() => !findLibrarySearch(), 6000, 300);
    if (!closed) {
      const again = findLibraryConfirm(liveDialog());
      if (again) {
        logStep('素材库没关闭，补点一次「确定」');
        mouseClick(again);
        closed = await waitFor(() => !findLibrarySearch(), 6000, 300);
      }
    }
    if (!closed) {
      throw new Error('点了「确定」素材库没有关闭（平台没接受，多半是素材没真正选中），已停止这一条');
    }

    const after = await waitFor(() => {
      const image = mainImageList()[0];
      if (!image) return null;
      const src = String(image.currentSrc || image.src || '');
      return src && src !== beforeSrc ? image : null;
    }, 15000, 400);

    if (!after) throw new Error('点了「确定」但主图第一张没有更新（可能没选中素材，或平台要求先裁剪）');
    logStep('主图第一张已更新');
  }

  /** 裂变链接在发布页的前置动作；不在变体任务里时直接返回 null */
  async function applyVariant() {
    const pending = await readVariantPending();
    if (!pending || !pending.title) {
      throw new Error('这一条的标题没读到（列表页没写进 storage），已停止，避免发出没改标题的商品');
    }
    const no = Number(pending.index) + 1;
    report(`第 ${no} 条：填写标题…`);
    await fillPublishTitle(pending.title);
    report(`第 ${no} 条：替换主图「${pending.image}」…`);
    await replaceMainImageViaLibrary(pending.image);
    return pending;
  }

  /* ---------------- 发布页：点击发布并等待成功 ---------------- */

  function findPublishButton() {
    const buttons = allVisible('button, [role="button"]').filter(element => {
      const text = norm(element.textContent);
      if (!text) return false;
      if (text === '发布商品') return true;
      return text.length <= 8 && text.startsWith('发布商品') && !text.includes('视频');
    });
    return buttons.sort((left, right) => right.getBoundingClientRect().top - left.getBoundingClientRect().top)[0] || null;
  }

  function findPublishConfirmDialog() {
    const nodes = allVisible('[role="dialog"], [class*="modal" i], [class*="confirm" i]')
      .filter(element => /发布|提交/.test(element.textContent || '') && /确定|确认/.test(element.textContent || ''));
    return nodes.sort((left, right) => norm(left.textContent).length - norm(right.textContent).length)[0] || null;
  }

  function findFailureToast() {
    const nodes = allVisible('[class*="toast" i], [class*="message" i], [class*="notification" i], [class*="alert" i]')
      .filter(element => {
        const text = norm(element.textContent);
        if (!text || text.length > 90) return false;
        return /(失败|错误|异常|不能为空|请填写|请选择|请完善|必填|未通过)/.test(text);
      });
    return nodes.length ? norm(nodes[0].textContent) : '';
  }

  /**
   * 平台的「稍等一下」文案：类目识别中、加载中、处理中……
   * 这类提示**不是失败**，是平台还没准备好，等它跑完再点一次就好。
   * 必须和失败分开：点快了（标题刚填完、图片刚换完）几乎每条都会先撞上一次。
   */
  const BUSY_PATTERN = /(类目识别|识别类目|识别中|加载中|处理中|校验中|检测中|审核中|请稍候|请稍等|请等待|请完成后再|稍后再试)/;

  /** 文案里带这些词的，不管像不像「等一下」，都按真失败报 */
  const BUSY_FAIL_WORDS = /(失败|错误|异常|不能为空|请填写|请选择|请完善|必填|未通过)/;

  function isBusyNote(text) {
    const value = norm(text);
    if (!value) return false;
    // 「网络异常，请稍后再试」同时命中两边：有明确失败词就算失败，别拿重试掩盖
    if (BUSY_FAIL_WORDS.test(value)) return false;
    return BUSY_PATTERN.test(value);
  }

  /** 当前浮层里的「等一下」提示（类目识别中…），没有就返回空串 */
  function findBusyToast() {
    const nodes = allVisible('[class*="toast" i], [class*="message" i], [class*="notification" i], [class*="alert" i], [role="alert"]')
      .filter(element => {
        const text = norm(element.textContent);
        if (!text || text.length > 90) return false;
        return isBusyNote(text);
      });
    return nodes.length ? norm(nodes[0].textContent) : '';
  }

  /**
   * 浮层找不到时按整页文案再认一遍。
   * 只认完整短语（「类目识别中」「请完成后再发布」），不认单个「识别中」：
   * 类目字段旁边可能常驻一个「识别中」，那是页面内容不是浮层，认了会一直以为没就绪。
   */
  function findBusyNote() {
    const toast = findBusyToast();
    if (toast) return toast;
    const pageText = document.body.innerText || '';
    const hit = pageText.match(/[^\n]{0,12}(?:类目识别中|识别类目中|类目校验中|请完成后再发布)[^\n]{0,12}/);
    return hit ? norm(hit[0]) : '';
  }

  /**
   * 点「发布商品」之前先等类目识别跑完。
   * 识别没完成时点发布，平台只弹一句「商品类目识别中，请完成后再发布」，这一下不会提交。
   * 这里只认浮层：常驻在字段旁的「识别中」等它没有意义，会白等 30 秒。
   * 等不到也不硬等：照常去点，由 publishNow 的重试兜住。
   */
  async function waitCategoryReady() {
    const note = findBusyToast();
    if (!note) return;
    report(`发布页：平台提示「${note.slice(0, 20)}」，等它完成…`);
    logStep(`点击发布前平台还在${note.slice(0, 16)}，先等它跑完`);
    await waitFor(() => (findBusyToast() ? null : 'clear'), 30000, 500);
  }

  /** 看起来像「错误/校验」文案的句子 */
  const ISSUE_PATTERN = /(失败|错误|异常|不能为空|请填写|请选择|请完善|必填|未通过|不支持|超出|超限|违规|重复|已存在|无效|非法|请上传|必选|有误|不符|不正确|建议修改|建议改为|建议更改为|请修改|不能发布|无法发布)/;

  /**
   * 收集页面上的错误/校验提示（浮层 + 表单内联），去重后最多 6 条。
   * 失败时把这几条带回面板，批量跑完能直接看出是哪类问题，不用一个个点开标签页找。
   */
  function collectIssues() {
    const found = [];
    const push = text => {
      const value = norm(text);
      if (!value || value.length < 2 || value.length > 160) return;
      if (!ISSUE_PATTERN.test(value)) return;
      if (!found.includes(value)) found.push(value);
    };

    allVisible('[class*="toast" i], [class*="message" i], [class*="notification" i], [class*="alert" i], [role="alert"]')
      .forEach(element => push(element.textContent));

    // explain / help / hint / tips：抖店把字段级校验（「商品类目填写有误，建议修改为…」）
    // 放在这类容器里，class 名不带 error，只靠上面那组会漏掉
    allVisible('[class*="error" i], [class*="invalid" i], [class*="warning" i], [class*="danger" i], [class*="explain" i], [class*="help" i], [class*="hint" i], [class*="tips" i]')
      .filter(element => element.childElementCount <= 3)
      .forEach(element => push(element.textContent));

    return found.slice(0, 6).map(text => text.slice(0, 80));
  }

  /** 类目类提示：这类错误脚本改不了，必须人工改类目，直接记失败继续下一条 */
  const CATEGORY_PATTERN = /类目/;
  const CATEGORY_ISSUE = /(有误|不符|不正确|建议修改|建议改为|建议更改为|请修改|错误|不能为空|请选择|未通过)/;

  function isCategoryIssue(text) {
    const value = norm(text);
    return Boolean(value) && CATEGORY_PATTERN.test(value) && CATEGORY_ISSUE.test(value);
  }

  /** 页面当前就挂着的类目错误（不点发布也知道这条发不出去） */
  function findCategoryIssue() {
    const nodes = allVisible('[class*="explain" i], [class*="help" i], [class*="hint" i], [class*="tips" i], [class*="error" i], [class*="invalid" i], [class*="warning" i], [class*="danger" i], [class*="message" i]')
      .filter(element => element.childElementCount <= 3);
    for (const element of nodes) {
      const text = norm(element.textContent);
      if (text.length < 4 || text.length > 160) continue;
      if (isCategoryIssue(text)) return text;
    }
    return '';
  }

  /** 只保留「这次新出现」的提示：点击前就存在的校验文案不能算本次失败 */
  function diffIssues(before, after) {
    const remain = new Map();
    for (const item of before) remain.set(item, (remain.get(item) || 0) + 1);
    const fresh = [];
    for (const item of after) {
      const left = remain.get(item) || 0;
      if (left > 0) remain.set(item, left - 1);
      else fresh.push(item);
    }
    return fresh;
  }

  async function publishNow() {
    report('发布页：等待页面加载完成…');
    let button = await waitFor(findPublishButton, 90000, 500);
    if (!button) throw new Error('发布页没有出现「发布商品」按钮，请确认新标签页已正常加载');

    // 等按钮从禁用/加载态恢复
    await waitFor(() => {
      if (!button.isConnected) return 'gone';
      return button.disabled ? null : 'ready';
    }, 25000, 400);
    if (!button.isConnected) throw new Error('「发布商品」按钮在加载过程中消失了');

    // 「发布商品」按钮出现不代表商品信息已加载完，等关键区块渲染后再点，避免提交空数据
    await waitFor(() => /商品信息质量|商品标题|基础信息|价格库存/.test(document.body.innerText || ''), 30000, 500);
    await sleep(1500);
    // 类目识别是平台在后台单独跑的一件事，识别没完就点发布只会弹「请完成后再发布」
    await waitCategoryReady();

    // 页面已经明说「类目填写有误」，点多少次都会被打回：直接记失败，页面留给人工改
    const categoryIssue = findCategoryIssue();
    if (categoryIssue) {
      logStep(`页面已提示类目问题，不再尝试发布：${categoryIssue}`);
      const error = new Error(`发布失败：${categoryIssue}`);
      error.issues = [categoryIssue];
      error.contentIssue = true;
      throw error;
    }

    const deadline = Date.now() + 180000;
    const MAX_TRIES = 4;
    let outcome = null;

    for (let attempt = 1; attempt <= MAX_TRIES; attempt += 1) {
      // 类目识别结束后按钮常被重建，每次都要重新找一遍，不能抱着旧的节点
      if (!button || !button.isConnected) button = await waitFor(findPublishButton, 20000, 500);
      if (!button) throw new Error('「发布商品」按钮在加载过程中消失了');
      if (button.disabled) {
        await waitFor(() => (button.isConnected && !button.disabled ? 'ready' : null), 15000, 400);
      }

      report(attempt === 1 ? '发布页：点击「发布商品」…' : `发布页：第 ${attempt} 次点击「发布商品」…`);
      // 点击前先记下页面上已有的提示，之后只认「新出现」的那些，避免把原有的提醒当成失败原因
      const baseline = collectIssues();
      const busyBefore = findBusyNote();
      mouseClick(button);
      await sleep(1400);

      const confirm = findPublishConfirmDialog();
      if (confirm) {
        await clickDialogOk(confirm);
        await sleep(1200);
      }

      const clickedAt = Date.now();
      outcome = await waitFor(() => {
        const text = document.body.innerText || '';
        if (/商品提交成功|提交成功|继续发布商品视频/.test(text)) return { ok: true };
        // 新冒出来的校验提示：立刻判失败，不必等满超时（「类目识别中」这种还算不上失败）
        const fresh = diffIssues(baseline, collectIssues()).filter(item => !isBusyNote(item));
        if (fresh.length) {
          // 类目错是内容问题：脚本重试多少次都一样，标记出来让列表页直接跳过这条
          const contentIssue = fresh.some(item => isCategoryIssue(item));
          return { ok: false, reason: fresh[0], issues: fresh, contentIssue };
        }
        // 「商品类目识别中，请完成后再发布」：平台还没准备好，等它跑完再点一次
        const busy = findBusyNote();
        if (busy && busy !== busyBefore) return { retry: true, note: busy };
        // 兜底：有些提示文案和点击前重叠，45 秒内出现浮层提示也判失败
        if (Date.now() - clickedAt < 45000) {
          const failure = findFailureToast();
          if (failure && !isBusyNote(failure)) return { ok: false, reason: failure, issues: [failure] };
        }
        return null;
      }, Math.max(20000, Math.min(60000, deadline - Date.now())), 800);

      if (outcome && outcome.ok) break;
      if (outcome && outcome.ok === false) break;
      if (outcome && outcome.retry) {
        report(`发布页：平台提示「${outcome.note.slice(0, 20)}」，等它完成后重试…`);
        logStep(`点击发布被挡在路上：${outcome.note}；等提示消失再点（第 ${attempt} 次）`);
        await waitFor(() => (findBusyNote() === outcome.note ? null : 'clear'), 25000, 400);
        await sleep(1200);
        button = null;
        continue;
      }
      // 既没成功也没抓到提示：多半是这一下点击没被平台接住，还有时间就再点一次
      if (Date.now() < deadline - 20000) {
        logStep(`点击发布后没等到结果，再点一次（第 ${attempt} 次）`);
        await sleep(1500);
        continue;
      }
      break;
    }

    if (!outcome || outcome.retry) {
      const busy = findBusyNote();
      const error = new Error(busy
        ? `发布失败：平台一直在提示「${busy}」，已重试 ${MAX_TRIES} 次`
        : '点击发布后 3 分钟内没有出现「商品提交成功」');
      error.issues = collectIssues().slice(0, 3);
      throw error;
    }
    if (!outcome.ok) {
      const issues = Array.isArray(outcome.issues) && outcome.issues.length ? outcome.issues : [outcome.reason || '发布失败'];
      const error = new Error(`发布失败：${issues[0]}`);
      error.issues = issues;
      error.contentIssue = Boolean(outcome.contentIssue);
      throw error;
    }

    report('发布页：提交成功，关闭标签页');
    try {
      chrome.runtime.sendMessage({ type: 'SIMILAR_PUBLISH_DONE', ok: true });
    } catch {
      /* 忽略 */
    }
    setTimeout(() => {
      try {
        window.close();
      } catch {
        /* 浏览器可能不允许脚本关闭，后台会兜底关闭 */
      }
    }, 600);
    return { ok: true };
  }

  /* ---------------- 结构自检 ---------------- */

  function describeBox(element) {
    const rect = element.getBoundingClientRect();
    return `[${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}]`;
  }

  function diagnose() {
    const lines = [];
    lines.push(`页面：${location.href}`);

    const inputs = allVisible('input')
      .filter(element => !element.disabled && ['text', 'search'].includes(String(element.type || 'text').toLowerCase()))
      .slice(0, 8);
    lines.push(`可见文本框 ${inputs.length} 个：`);
    inputs.forEach((element, index) => {
      lines.push(`  ${index + 1}. placeholder=「${element.getAttribute('placeholder') || ''}」 ${describeBox(element)}`);
    });

    const picked = findSearchInput();
    lines.push(picked ? `认领的搜索框：${describeInput(picked)}` : '认领的搜索框：没找到');

    const searchButton = findSearchButton(picked);
    lines.push(`认领的查询按钮：${searchButton ? `「${norm(searchButton.textContent)}」${describeBox(searchButton)}` : '没找到'}`);

    const buttons = similarButtons();
    lines.push(`「发布相似品」候选 ${buttons.length} 个：`);
    buttons.slice(0, 6).forEach((element, index) => {
      lines.push(`  ${index + 1}. <${element.tagName.toLowerCase()}> class=${String(element.className || '').slice(0, 50)} ${describeBox(element)}`);
    });

    const rows = listRows();
    lines.push(`表格行 ${rows.length} 行${rows[0] ? `，首行：${norm(rows[0].textContent).slice(0, 80)}` : ''}`);
    lines.push(`列表指纹：${listPrint().slice(0, 100) || '（空）'}`);
    lines.push(`加载中：${listBusy() ? '是' : '否'}`);

    const dialog = findConfirmDialog();
    if (dialog) {
      const buttons = Array.from(dialog.querySelectorAll('button, [role="button"]'))
        .filter(visible)
        .map(node => `「${norm(node.textContent)}」${String(node.className || '').slice(0, 30)}`);
      lines.push(`确认弹窗：${norm(dialog.textContent).slice(0, 60)}`);
      lines.push(`  单选项：${dialogHasOptions(dialog) ? '有' : '无'}`);
      // 二选一弹窗的选中状态最容易出错（会创建成渠道品），自检里直接写清楚
      for (const title of ['发布相似品', '设置渠道品']) {
        const card = findOptionCard(dialog, title);
        if (!card) continue;
        let look = '';
        try {
          const style = getComputedStyle(card.shell);
          look = `边框=${style.borderTopWidth} ${style.borderTopColor}，底色=${style.backgroundColor}`;
        } catch {
          look = '样式读取失败';
        }
        lines.push(`  选项「${title}」：${cardChecked(card) ? '已选中' : '未选中'}（${look}；class=${String(card.shell.className || '').slice(0, 40) || '无'}）`);
      }
      lines.push(`  按钮：${buttons.join(' ') || '无'}`);
    } else {
      lines.push('确认弹窗：当前没有');
    }

    const publishButton = findPublishButton();
    lines.push(`「发布商品」按钮：${publishButton ? describeBox(publishButton) : '当前页没有'}`);

    return lines.join('\n');
  }

  /* ---------------- 队列（列表页驱动） ---------------- */

  // runId 用来让侧边栏把多次「发布相似品」区分成不同任务记录，不参与执行逻辑
  const runtime = {
    running: false,
    // 'ids' = 每个 ID 各搜一次（旧链上新）；'variant' = 同一个 ID 连点多次（裂变链接）
    mode: 'ids',
    ids: [],
    variants: [],
    index: 0,
    results: [],
    // 裂变链接的开关：false = 只填标题、换主图，不点发布（测试阶段用）
    publish: true,
    pendingSignal: null,
    earlySignal: null,
    runId: 0,
    error: ''
  };

  function waitSignal() {
    if (runtime.earlySignal) {
      const payload = runtime.earlySignal;
      runtime.earlySignal = null;
      return Promise.resolve(payload);
    }
    return new Promise(resolve => {
      const finish = payload => {
        if (runtime.pendingSignal !== finish) return;
        runtime.pendingSignal = null;
        clearTimeout(timer);
        resolve(payload);
      };
      const timer = setTimeout(() => finish({ timeout: true }), WAIT_SIGNAL_MS);
      runtime.pendingSignal = finish;
    });
  }

  function persist() {
    try {
      if (runtime.mode === 'variant') {
        chrome.storage.local.set({
          variantRun: {
            running: runtime.running,
            runId: runtime.runId,
            sourceId: runtime.ids[0] || '',
            // false = 只填标题与主图，不点发布（测试阶段）
            publish: runtime.publish !== false,
            items: runtime.variants,
            index: runtime.index,
            results: runtime.results,
            error: runtime.error || '',
            at: Date.now()
          }
        });
        return;
      }
      chrome.storage.local.set({
        similarRun: {
          running: runtime.running,
          ids: runtime.ids,
          index: runtime.index,
          results: runtime.results,
          runId: runtime.runId,
          at: Date.now()
        }
      });
    } catch {
      /* 忽略 */
    }
  }

  /* ---------------- 变体队列：搜一次源商品，连点 N 次 ---------------- */

  /** 把「这一条用哪个标题、哪张图」写到 storage，发布页接管后读它 */
  function writeVariantPending(index) {
    const item = runtime.variants[index] || {};
    return new Promise(resolve => {
      try {
        chrome.storage.local.set({
          variantPending: {
            runId: runtime.runId,
            index,
            title: item.title || '',
            image: item.image || '',
            // 测试阶段只填不发：发布页据此决定填完就回报，而不是点「发布商品」
            publish: runtime.publish !== false,
            at: Date.now()
          }
        }, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  async function runVariants(sourceId, items, options = {}) {
    if (runtime.running) return { ok: false, error: '已经在运行中' };

    runtime.mode = 'variant';
    runtime.running = true;
    runtime.publish = options.publish !== false;
    runtime.ids = [String(sourceId)];
    runtime.variants = (Array.isArray(items) ? items : [])
      .map((item, index) => ({
        no: Number(item && item.no) || index + 1,
        title: String(item && item.title || '').trim(),
        image: String(item && item.image || '').trim()
      }))
      .filter(item => item.title);
    runtime.results = [];
    runtime.index = 0;
    runtime.earlySignal = null;
    runtime.error = '';
    runtime.runId = Date.now();

    const total = runtime.variants.length;
    if (!total) {
      runtime.running = false;
      return { ok: false, error: '没有可执行的变体（标题全为空）' };
    }

    previousIds = [];
    persist();
    try {
      chrome.runtime.sendMessage({ type: 'SIMILAR_REGISTER_LIST' });
    } catch {
      /* 忽略 */
    }

    let consecutiveFailures = 0;
    let row = null;

    try {
      report(`变体：搜索源商品 ${sourceId}（整批只搜这一次）…`);
      row = await searchSource(String(sourceId), '源商品：');
      logStep('源商品已定位，开始逐条复制');

      for (let index = 0; index < total; index++) {
        if (!runtime.running) break;
        runtime.index = index;
        runtime.earlySignal = null;
        // 变体是同一个 ID 反复出现，任何「排除上一条」的逻辑都会把它排掉
        previousIds = [];
        persist();

        const item = runtime.variants[index];
        const fail = (reason, issues, extra = {}) => {
          runtime.results.push({
            no: item.no,
            title: item.title,
            image: item.image,
            ok: false,
            reason: reason || '',
            issues: issues || [],
            at: Date.now(),
            ...extra
          });
          persist();
        };

        // 上一条发布后列表会刷新，旧引用随时脱离文档
        if (!row || !row.el || !row.el.isConnected) {
          row = await waitFor(() => findUniqueResult(String(sourceId), { allowFallback: true }), 15000, 500);
        }
        if (!row || !row.el) {
          // 列表被刷新或翻页后旧引用会失效，这里补搜一次，而不是直接判失败。
          // 正常流程里整批只搜一次，走不到这里。
          try {
            logStep('源商品那一行已不在页面上，重新搜索一次');
            row = await searchSource(String(sourceId), `第 ${index + 1}/${total} 条：`);
          } catch (error) {
            const reason = `列表里找不到源商品那一行了（${error.message}）`;
            fail(reason);
            report(`第 ${index + 1}/${total} 条：${reason}`, { index, total });
            consecutiveFailures += 1;
            if (consecutiveFailures >= 3) {
              runtime.error = reason;
              break;
            }
            await sleep(1200);
            continue;
          }
        }

        await writeVariantPending(index);

        try {
          await openSimilarOnRow(row, `第 ${index + 1}/${total} 条：`, sourceId);
        } catch (error) {
          fail(error.message);
          report(`第 ${index + 1}/${total} 条：${error.message}，跳过`, { index, total });
          consecutiveFailures += 1;
          if (consecutiveFailures >= 3) {
            runtime.error = `连续 ${consecutiveFailures} 条失败：${error.message}`;
            break;
          }
          await sleep(1200);
          continue;
        }

        report(
          `第 ${index + 1}/${total} 条：等待发布页${runtime.publish ? '填标题、换主图并提交' : '填标题、换主图'}…`,
          { index, total }
        );
        const signal = await waitSignal();
        if (signal.stopped) break;
        if (signal.timeout) {
          fail('等待发布页超时（发布页可能卡在加载或替换主图）');
          report(`第 ${index + 1}/${total} 条：等待发布页超时，跳过`, { index, total });
          consecutiveFailures += 1;
          if (consecutiveFailures >= 3) {
            runtime.error = '连续 3 条等待发布页超时';
            break;
          }
          continue;
        }

        if (signal.ok) {
          runtime.results.push({
            no: item.no,
            title: item.title,
            image: item.image,
            ok: true,
            // 只填模式下页面没有提交，结果里如实标注，复制出去能一眼区分
            filled: Boolean(signal.filled) || !runtime.publish,
            reason: '',
            issues: [],
            at: Date.now()
          });
          consecutiveFailures = 0;
          persist();
          report(
            `第 ${index + 1}/${total} 条：${runtime.publish ? '已发布' : '已填好（未发布）'}`,
            { index, total }
          );
          await sleep(1500);
          continue;
        }

        // 类目填写有误这类内容问题：脚本重试多少次都一样，页面已保留给人工改。
        // 不计入「连续失败」——它不是页面级故障，停批也解决不了，继续下一条更省事
        if (signal.contentIssue) {
          fail(signal.reason, signal.issues, { contentIssue: true });
          report(`第 ${index + 1}/${total} 条：${signal.reason || '类目问题'}（页面已保留，改完手动发布；继续下一条）`, {
            index, total
          });
          logStep(`第 ${index + 1}/${total} 条属内容问题，保留页面并跳过：${signal.reason || ''}`);
          await sleep(1200);
          continue;
        }

        fail(signal.reason, signal.issues);
        consecutiveFailures += 1;
        report(`第 ${index + 1}/${total} 条失败：${signal.reason || '原因未知'}`, { index, total });
        if (consecutiveFailures >= 3) {
          runtime.error = `连续 ${consecutiveFailures} 条失败：${signal.reason || '原因未知'}`;
          break;
        }
        await sleep(1200);
      }
    } catch (error) {
      // 搜源商品就失败：整批一条都跑不了，单独记错误，不伪造逐条结果
      runtime.error = error.message;
      logStep(`整批中止：${error.message}`);
    }

    runtime.running = false;
    const success = runtime.results.filter(item => item.ok).length;
    report(
      `${runtime.publish ? '已结束' : '填写已结束'}：成功 ${success} / 共 ${total} 条`
        + (runtime.results.length > success ? `，失败 ${runtime.results.length - success}` : '')
        + (runtime.error ? `（${runtime.error}）` : '')
        + (runtime.publish ? '' : '。本版未点发布，页面已保留，核对后手动关闭。'),
      { done: true, ok: success, total }
    );
    persist();
    return { ok: true };
  }

  async function runQueue(ids) {
    if (runtime.running) return { ok: false, error: '已经在运行中' };
    runtime.mode = 'ids';
    runtime.variants = [];
    runtime.error = '';
    runtime.running = true;
    runtime.ids = ids.slice();
    runtime.results = [];
    runtime.index = 0;
    runtime.earlySignal = null;
    runtime.runId = Date.now();
    persist();
    try {
      chrome.runtime.sendMessage({ type: 'SIMILAR_REGISTER_LIST' });
    } catch {
      /* 忽略 */
    }

    let consecutiveFailures = 0;
    for (let index = 0; index < runtime.ids.length; index++) {
      if (!runtime.running) break;
      const id = runtime.ids[index];
      runtime.index = index;
      // 每条新记录开始前清掉上一轮可能残留的信号，避免"提前收到结果"导致串位
      runtime.earlySignal = null;
      // 让兜底逻辑知道前面几条是什么，防止命中上一条的结果行
      previousIds = runtime.ids.slice(0, index);
      persist();

      try {
        await searchAndOpenSimilar(id, index, runtime.ids.length);
      } catch (error) {
        runtime.results.push({ id, ok: false, reason: error.message, issues: [], at: Date.now() });
        persist();
        report(`第 ${index + 1}/${runtime.ids.length} 条：${error.message}，跳过`, { index, total: runtime.ids.length });
        await sleep(1200);
        continue;
      }

      report(`第 ${index + 1}/${runtime.ids.length} 条：等待发布页提交结果…`);
      const signal = await waitSignal();
      if (signal.stopped) break;
      if (signal.timeout) {
        runtime.results.push({ id, ok: false, reason: '等待发布页超时', issues: [], at: Date.now() });
        persist();
        report(`第 ${index + 1}/${runtime.ids.length} 条：等待发布页超时，跳过`);
        continue;
      }

      runtime.results.push({ id, ok: Boolean(signal.ok), reason: signal.reason || '', issues: signal.issues || [], at: Date.now() });
      persist();
      if (!signal.ok) {
        consecutiveFailures += 1;
        // 失败继续跑，最后汇总原因；但连续失败多半是共性问题（页面改版/账号状态），
        // 再跑下去只是白等，连续 3 条就停下并说明原因
        if (consecutiveFailures >= 3) {
          runtime.running = false;
          report(`连续 ${consecutiveFailures} 条发布失败（${signal.reason || '原因未知'}），已停止`, {
            index, total: runtime.ids.length, stopped: true
          });
          persist();
          break;
        }
        report(`第 ${index + 1}/${runtime.ids.length} 条发布失败：${signal.reason || '原因未知'}，继续下一条`, {
          index, total: runtime.ids.length
        });
        await sleep(1200);
        continue;
      }
      consecutiveFailures = 0;
      await sleep(1500);
    }

    runtime.running = false;
    const success = runtime.results.filter(item => item.ok).length;
    report(`已结束：成功 ${success} / 共 ${runtime.ids.length} 条${runtime.results.length > success ? `，失败 ${runtime.results.length - success}` : ''}`, {
      done: true, ok: success, total: runtime.ids.length
    });
    persist();
    return { ok: true };
  }

  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message.type === 'SIMILAR_PING') {
      reply({ ok: true, version: VERSION });
      return;
    }
    if (message.type === 'SIMILAR_DIAG') {
      try {
        reply({ text: diagnose() });
      } catch (error) {
        reply({ text: `自检失败：${error.message}` });
      }
      return;
    }
    if (message.type === 'SIMILAR_PUBLISH') {
      // 先切模式：applyVariant / publishNow 里的 report 与 logStep 都按它分流，
      // 不切的话发布页的进度和日志会写到「旧链上新」那边，裂变链接面板里一片空白
      if (message.variant) runtime.mode = 'variant';
      (message.variant ? applyVariant() : Promise.resolve(null))
        .then(pending => {
          // 只填不发（裂变链接测试阶段）：填完标题与主图就回报成功，
          // 不点「发布商品」、也不关标签页，留给人工核对
          if (pending && pending.publish === false) {
            const no = Number(pending.index) + 1;
            report(`第 ${no} 条：标题与主图已填好，本版不点发布，请人工核对这个页面`);
            logStep(`第 ${no} 条：已填好标题与主图，未点发布（只填模式）`);
            try {
              chrome.runtime.sendMessage({
                type: 'SIMILAR_PUBLISH_DONE',
                ok: true,
                filled: true,
                keepTab: true,
                variant: true
              });
            } catch {
              /* 忽略 */
            }
            return { ok: true, filled: true };
          }
          return publishNow();
        })
        .then(result => reply(result))
        .catch(error => {
          // 失败也要回报，否则后台一直等，整条流程会卡住；把校验提示一起带回去
          try {
            chrome.runtime.sendMessage({
              type: 'SIMILAR_PUBLISH_DONE',
              ok: false,
              reason: error.message,
              issues: Array.isArray(error.issues) ? error.issues : [],
              variant: runtime.mode === 'variant',
              // 类目这类内容问题：脚本改不了，页面留着给人工改完手动发布。
              // 后台会控量（最多留几张），超了自动关最早的
              holdTab: runtime.mode === 'variant' && Boolean(error.contentIssue),
              contentIssue: Boolean(error.contentIssue)
            });
          } catch {
            /* 忽略 */
          }
          reply({ ok: false, error: error.message });
        });
      return true;
    }
    if (message.type === 'VARIANT_RUN') {
      runVariants(message.sourceId, message.items, { publish: message.publish !== false });
      reply({ ok: true, started: true });
      return;
    }
    if (message.type === 'VARIANT_STOP') {
      runtime.running = false;
      runtime.earlySignal = { stopped: true };
      if (runtime.pendingSignal) runtime.pendingSignal({ stopped: true });
      report('已手动停止', { stopped: true });
      persist();
      reply({ ok: true });
      return;
    }
    if (message.type === 'SIMILAR_RUN') {
      runQueue(Array.isArray(message.ids) ? message.ids : []);
      reply({ ok: true, started: true });
      return;
    }
    if (message.type === 'SIMILAR_NEXT') {
      const payload = {
        ok: Boolean(message.ok),
        filled: Boolean(message.filled),
        reason: message.reason || '',
        issues: Array.isArray(message.issues) ? message.issues : [],
        contentIssue: Boolean(message.contentIssue)
      };
      if (runtime.pendingSignal) runtime.pendingSignal(payload);
      else if (runtime.running) runtime.earlySignal = payload;
      reply({ ok: true });
      return;
    }
    if (message.type === 'SIMILAR_STOP') {
      runtime.running = false;
      runtime.earlySignal = { stopped: true };
      if (runtime.pendingSignal) runtime.pendingSignal({ stopped: true });
      report('已手动停止', { stopped: true });
      persist();
      reply({ ok: true });
      return;
    }
  });
})();
