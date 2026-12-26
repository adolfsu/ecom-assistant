// 注入隔离环境。默认只读；整榜任务可在核对来源后点击所属分页栏的一个页码。
export async function readRankingPage(expectedUrl, batch = null, linkMode = 'auto') {
  const diag = { layout: 'unknown', headerRows: 0, columnCount: 0, rowCount: 0, rowWidths: [] };
  const fail = code => { throw new Error(code); };
  const visible = n => n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden' &&
    !n.closest('[hidden],[aria-hidden="true"],[role="dialog"],[role="tooltip"],[role="listbox"],template');
  const shown = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(visible);
  const text = n => (n?.innerText ?? n?.textContent ?? '').replace(/\u00a0/g, ' ').trim();
  const compact = n => text(n).replace(/\s+/g, '');
  const tables = 'table,[role="grid"],[role="table"]';
  const selected = '[aria-selected="true"],[aria-current="page"],[aria-checked="true"],[class*="active" i],[class*="selected" i],[class*="checked" i]';
  const selectedItems = root => shown(root, selected).filter(n => !n.matches('[aria-selected="false"],[aria-checked="false"]') &&
    (!/inactive|unselected|unchecked/i.test(n.className) || n.matches('[aria-selected="true"]')));
  const rankLabel = s => /^(排名|排行|名次|榜单排名|排名\/变化)$/.test(s.replace(/\s/g, ''));
  const contentLabel = s => /^(图文|视频|短视频|内容|作品)(信息|标题|文案|详情|名称)?$/.test(s.replace(/\s/g, ''));
  const fixedCopy = '[class*="fixed-left" i],[class*="fixed-right" i],[class*="fixedLeft"],[class*="fixedRight"]';
  const ownRows = table => shown(table, 'tr,[role="row"]').filter(r => r.closest(tables) === table &&
    !r.matches('[class*="measure" i],tfoot tr') && r.getBoundingClientRect().height > 1);
  const cells = row => [...row.children].filter(n => n.matches('td,th,[role="cell"],[role="gridcell"],[role="columnheader"],[role="rowheader"]') && visible(n));
  const isHead = r => !!r.closest('thead') || cells(r).some(c => c.matches('[role="columnheader"]')) ||
    (r.children.length > 0 && [...r.children].every(c => c.matches('th:not([scope="row"])')));
  const caption = n => (text(n) || n.getAttribute('aria-label') || n.title || '').trim()
    .replace(/\s*(?:[▲▼▴▾↑↓]|[（(]?(?:升序|降序)[）)]?)\s*$/, '').replace(/\s*\n\s*/g,' ');

  function expand(head) {
    const matrix = head.map(() => []);
    for (const [y, row] of head.entries()) {
      let x = 0;
      for (const cell of cells(row)) {
        while (matrix[y][x]) x++;
        const w = Number(cell.getAttribute('aria-colspan') || cell.colSpan || 1);
        const h = Number(cell.getAttribute('aria-rowspan') || cell.rowSpan || 1);
        if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || y+h > head.length) fail('UNSUPPORTED_LAYOUT');
        if (x+w > 256) fail('TOO_LARGE');
        for (let j=y; j<y+h; j++) for (let k=x; k<x+w; k++) {
          if (matrix[j][k]) fail('UNSUPPORTED_LAYOUT');
          matrix[j][k] = cell;
        }
        x += w;
      }
    }
    const width = matrix[0].length;
    if (!width || matrix.some(line => line.length !== width || !Array.from(line).every(Boolean))) fail('UNSUPPORTED_LAYOUT');
    return Array.from({length:width}, (_,i) => {
      const parts = [...new Set(matrix.map(line => line[i]))].map(caption).filter(Boolean);
      return {label:parts.join(' / ') || `未命名列 ${i+1}`, leaf:parts.at(-1) || ''};
    });
  }

  function findTable() {
    const views = shown(document, tables).filter(t => !t.closest(fixedCopy) && !t.parentElement?.closest(tables))
      .map(t => {
        const rows = ownRows(t);
        return { t, head:rows.filter(isHead), body:rows.filter(r => !isHead(r)) };
      });
    const candidates = views.filter(v => v.head.length && v.head.some(r => cells(r).some(c => rankLabel(caption(c)))));
    if (candidates.length > 1) fail('UNSUPPORTED_LAYOUT');
    const withHeader = views.filter(v => v.head.length);
    const source = candidates[0] || (withHeader.length === 1 && withHeader[0]);
    if (!source) fail('UNSUPPORTED_LAYOUT');
    const { t, head } = source;
    let { body } = source;
    diag.layout = t.tagName === 'TABLE' ? 'table' : 'grid';
    diag.headerRows = head.length;
    const headers = expand(head);
    diag.columnCount = headers.length;
    if (!body.length) {
      // 固定表头和表体常在两个相邻的 table。只允许唯一且局部的配对。
      for (let p=t.parentElement; p; p=p.parentElement) {
        if (views.filter(v => v.head.length && p.contains(v.t)).length > 1) break;
        const bodies = views.filter(v => !v.head.length && v.body.length && p.contains(v.t));
        if (bodies.length > 1) fail('UNSUPPORTED_LAYOUT');
        if (bodies.length) {
          const sizes = [...bodies[0].t.querySelectorAll('colgroup > col')];
          if (sizes.length && sizes.length !== headers.length) fail('UNSUPPORTED_LAYOUT');
          body = bodies[0].body;
          diag.layout = 'split';
          break;
        }
        if (p.matches('body,main,[class*="table-wrapper" i]')) break;
      }
    }
    const root = body[0]?.closest(tables) || t;
    const scope = root.closest('[class*="table-wrapper" i],[class*="table-container" i],[role="tabpanel"]') || root.parentElement;
    if (shown(scope, '[aria-busy="true"],[class*="spin-spinning"],[class*="skeleton" i]').length || root.matches('[aria-busy="true"]')) fail('NOT_READY');
    diag.rowCount = body.length;
    diag.rowWidths = body.slice(0,3).map(r => cells(r).length);
    if (!body.length || (body.length === 1 && /^(暂无(相关)?数据|无数据|暂无记录|没有找到相关数据)/.test(compact(body[0])))) fail('EMPTY');
    if (body.length > 1000) fail('TOO_LARGE');
    const count = Number(root.getAttribute('aria-rowcount'));
    if (count > body.length + head.length || count < 0 || root.closest('[class*="virtual-list" i],[class*="virtualized" i]') ||
        shown(scope, '[class*="virtual-list" i],[class*="virtualized" i]').length) fail('UNSUPPORTED_LAYOUT');
    return { headers, body, root };
  }

  const pagerSelector = '[class*="pagination" i],nav[aria-label*="分页"],[role="navigation"][aria-label*="分页"]';
  let pager;
  function pageInfo(root) {
    pager = null;
    for (let area=root.parentElement; area; area=area.parentElement) {
      const pagers = shown(area, pagerSelector).filter(n => !n.matches('li,button,a,span') &&
        !n.closest('table,li') && n.querySelector('li,button,[aria-current="page"]') && selectedItems(n).some(v=>/^\d+$/.test(compact(v))));
      if (!pagers.length) continue;
      const roots = pagers.filter(n=>!pagers.some(p=>p!==n && p.contains(n)));
      if (roots.length !== 1) fail('UNSUPPORTED_LAYOUT');
      pager = roots[0];
      const active = [...new Set(selectedItems(pager).map(compact).filter(s => /^\d+$/.test(s)))];
      if (active.length !== 1) fail('UNSUPPORTED_LAYOUT');
      const label = text(pager);
      const size = label.match(/(?:每页\s*(\d+)\s*条|(\d+)\s*条\s*[/／]\s*页)/);
      const totals = [...new Set([...text(pager.parentElement).matchAll(/共\s*([\d,]+)\s*条/g)].map(m=>Number(m[1].replace(/,/g,''))))];
      const total = label.match(/共\s*([\d,]+)\s*条/);
      const nums = shown(pager,'li,button,a,[role="button"]').map(compact).filter(s=>/^\d+$/.test(s)).map(Number);
      return {page:Number(active[0]), size:Number(size?.[1] || size?.[2]) || null,
        total:total ? Number(total[1].replace(/,/g,'')) : totals.length===1 ? totals[0] : null,
        maxVisible:Math.max(0,...nums)};
    }
    return {page:null, size:null, total:null, maxVisible:0};
  }

  function turnPage(current, target) {
    if (!pager || !current || !Number.isSafeInteger(target) || target < 1) fail('NO_PAGER');
    const controls = shown(pager, 'li,button,a,[role="button"]')
      .filter(n => !n.closest(':disabled,[aria-disabled="true"],[class*="disabled" i],[class*="jump" i],[class*="ellipsis" i]'));
    let control = controls.find(n => compact(n) === String(target));
    if (!control && target === current + 1) control = controls.find(n =>
      [n.title,n.getAttribute('aria-label'),compact(n)].some(s=>/^(下一页|next(?: page)?|›)$/i.test(s)) ||
      /(?:^|[-_])(?:pagination|pager)(?:[-_]item)?[-_]next(?:\s|$)/i.test(n.className));
    if (!control || control.closest('a[target="_blank"]')) fail('NO_PAGER');
    (control.querySelector('button:not(:disabled),a') || control).click();
  }

  // 红升绿降仅用于排名格的变化文字或箭头，不从奖牌、头像、其他列取色。
  function trendHints(cell) {
    const signals = new Set();
    const colors = new Set();
    const addColor = value => {
      const m = value.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
      if (!m) return;
      const [r,g,b] = m.slice(1).map(Number);
      if (r>=170 && r-g>65 && r-b>40 && Math.abs(g-b)<75) colors.add('up');
      if (g>=105 && g-r>45 && g-b>12) colors.add('down');
    };
    const shapes = new Set();
    const delta = text(cell).split(/\s+/).at(-1);
    // 装饰箭头通常设置 aria-hidden，不能用面向表格的 visible() 排除它们。
    for (const n of cell.querySelectorAll('span,div,i,svg,use,path,polyline,polygon,img,em,b')) {
      if (!n.getClientRects().length || getComputedStyle(n).visibility==='hidden') continue;
      const style = getComputedStyle(n);
      const arrow = n.closest('svg,i,img') || n;
      const transform = getComputedStyle(arrow).transform;
      const inverted = transform !== 'none' && new DOMMatrixReadOnly(transform).d < -0.9;
      const label = [n.getAttribute('class'),n.getAttribute('aria-label'),n.getAttribute('title'),
        n.getAttribute('data-icon'),n.getAttribute('href')?.split('#').at(-1),n.querySelector('title')?.textContent]
        .filter(Boolean).join(' ').replace(/([a-z])([A-Z])/g,'$1-$2');
      const up = /(?:^|[\s_#-])(?:up|rise|rising|increase|asc)(?:$|[\s_-])|上升|上涨|↑/i.test(label);
      const down = /(?:^|[\s_#-])(?:down|fall|falling|decrease|desc)(?:$|[\s_-])|下降|下跌|↓/i.test(label);
      if (up !== down) signals.add(up !== inverted ? 'up' : 'down');
      if (n.matches('svg,use,path,polyline,polygon')) {
        addColor(style.fill); addColor(style.stroke);
      }
      if (n.matches('path,polygon,polyline') && n.getScreenCTM && n.getTotalLength) {
        // 按屏幕坐标识别上下箭头的尖端，包含父节点旋转。仅接受一端居中收尖、一端明显展开的形状。
        const matrix=n.getScreenCTM(), length=n.getTotalLength();
        if (matrix && length>0 && length<10000) {
          const points=Array.from({length:41},(_,i)=>n.getPointAtLength(i*length/40).matrixTransform(matrix));
          const x=points.map(p=>p.x), y=points.map(p=>p.y);
          const w=Math.max(...x)-Math.min(...x), h=Math.max(...y)-Math.min(...y);
          const mid=(Math.min(...x)+Math.max(...x))/2;
          if (w>=3 && h>=3 && w<=32 && h<=32) {
            const widthAt = edge => Math.max(...points.filter(p=>Math.abs(p.y-edge)<h*0.12).map(p=>Math.abs(p.x-mid)/w));
            const top=widthAt(Math.min(...y)), bottom=widthAt(Math.max(...y));
            if (top<0.18 && bottom>0.36) shapes.add('up');
            if (bottom<0.18 && top>0.36) shapes.add('down');
          }
        }
      }
      if (/^\d+$/.test(delta) && compact(n)===delta) addColor(style.color);
      if (n.matches('i,svg')) addColor(style.color);
      for (const pseudo of ['::before','::after']) {
        const s = getComputedStyle(n,pseudo);
        if (!s.content || s.content==='none') continue;
        if (/[↑▲⬆]/.test(s.content)) signals.add('up');
        if (/[↓▼⬇]/.test(s.content)) signals.add('down');
        addColor(s.color);
      }
    }
    const hints = signals.size ? signals : shapes.size ? shapes : colors;
    return hints.size === 1 ? [...hints][0] : hints.size ? 'conflict' : '';
  }

  function titleInfo() {
    // 有些挂在 body 的提示框在退场时仍带 active 类，不能当成筛选项。
    const picked = selectedItems(document).filter(n => !n.closest(tables) && !n.closest(pagerSelector) &&
      !n.contains(pager || document.body) && text(n).length < 90 && !workLabel.test(cleanLabel(text(n))));
    const headings = shown(document, 'h1,h2,h3,[role="heading"],[role="tab"][aria-selected="true"]');
    const labels = [...picked,...headings].map(compact).filter(s => s.length <= 30 && /榜(?:单)?$/.test(s));
    const specific = [...new Set(labels.filter(s => s.endsWith('榜') && !s.endsWith('排行榜')))];
    const title = specific.length === 1 ? specific[0] : labels.find(s => s.endsWith('榜单')) || labels[0];
    // 用于同页两次读取的稳定性校验，不回传筛选控件文本。
    const filters = shown(document,'[role="combobox"],select,[class*="cascader" i] input,[class*="picker" i] input')
      .filter(n=>!n.closest(tables) && !n.closest(pagerSelector) && !n.closest('.ranking-flow') && n.type!=='password')
      .map(n=>n.selectedOptions?.[0]?.text || n.value || text(n));
    return { title, selection:[...picked.map(text), ...filters].join('\n') };
  }

  function content(cell) {
    const node = shown(cell, '[data-title],[class*="title" i],[class*="caption" i],[class*="desc" i],[class*="ellipsis" i],a,[title]')
      .find(n => text(n) && !/^ID$/i.test(text(n)) && !/\d{1,2}\/\d{1,2}\s+\d\d:\d\d/.test(text(n)) &&
        text(cell).replace(/^\s*ID\s*/i,'').startsWith(text(n)));
    const title = text(node);
    const hints = [cell, ...shown(cell, '[title],[data-title],[aria-label]')]
      .flatMap(n => [n.title,n.getAttribute('data-title'),n.getAttribute('aria-label')])
      .filter(v => typeof v === 'string' && v.length > 2 && v.length <= 32767);
    // 有的榜单只用普通 span 把标签和相邻正文分开，innerText 会丢失这条边界。
    const tags = shown(cell, '[data-topic],[data-hashtag],a,span,[class*="hashtag" i],[class*="topic" i]')
      .filter(n => !n.children.length || n.matches('a,[data-topic],[data-hashtag]'))
      .map(text).filter(s => /^[#＃][^#＃\s]+$/.test(s));
    return {title, hints, tags};
  }

  // 只认作品专属属性、抖音作品地址或 ID 控件，不在文案、账号和商品中搜索长数字。
  const validId = s => /^[1-9]\d{15,19}$/.test(s || '');
  const workLabel = /^(?:点击|单击|一键)?(?:复制)?(?:图文|短视频|视频|作品|内容)ID[:：]?[“"'‘「【]?(\d{16,20})[”"'’」】]?(?:点击复制)?$/i;
  const cleanLabel = s => (s || '').replace(/[\s\u{200B}-\u{200F}\u{FEFF}]/gu, '');
  const labels = node => ['aria-label','title','alt','data-tooltip','data-original-title','data-popper-content'].map(k => cleanLabel(node.getAttribute(k)));
  const excludeWork = '[class*="author" i],[class*="account" i],[class*="product" i],[class*="avatar" i],[class*="user-info" i],[role="tooltip"],[hidden],template';
  function iconHint(node) {
    const name = ['class','data-icon','data-testid','href','xlink:href'].map(k=>node.getAttribute(k) || '').join(' ');
    return /(?:^|[\s#_-])(?:aweme|video|work|note|icon|copy|content|item)?[-_]?id(?:copy|icon|btn|button|wrap)?(?:$|[\s_-])/i.test(name) ||
      /(?:^|[\s#_-])(?:icon[-_]?)?copy(?:$|[\s_-])/i.test(name) || labels(node).some(s=>/^(?:点击)?复制(?:ID)?$/i.test(s));
  }
  function uniqueTargets(nodes) {
    return nodes.filter(n => !nodes.some(other => other !== n && n.contains(other)));
  }
  function directWork(cell, explicitId) {
    const ids = new Set();
    const add = id => { if (validId(id)) ids.add(id); };
    add(explicitId);
    const controls = [], icons = [], small = [];
    const attrs = ['data-aweme-id','data-video-id','data-work-id','data-note-id','data-awemeid','data-videoid'];
    for (const node of [cell,...cell.querySelectorAll('*')]) {
      if (node !== cell && (node.closest(excludeWork) || !node.getClientRects().length || getComputedStyle(node).visibility === 'hidden')) continue;
      const hiddenIcon = node.closest('[aria-hidden="true"]');
      if (hiddenIcon && !node.closest('svg,button,[role="button"]') && !iconHint(node)) continue;
      if (!hiddenIcon) for (const attr of attrs) add(node.getAttribute(attr));
      if (!hiddenIcon && node.matches('a[href]')) {
        add(node.href?.match?.(/^https?:\/\/(?:www\.)?douyin\.com\/(?:video|note)\/(\d+)\/?(?:[?#]|$)/i)?.[1]);
      }
      if (node === cell || node.matches('path,defs,symbol,rect,circle,polygon,g')) continue;
      const hints = labels(node);
      const isControl = /^(?:(?:点击)?复制)?(?:图文|短视频|视频|作品|内容)?ID$/i.test(compact(node)) ||
        hints.some(s => /^(?:点击)?(?:复制)?(?:图文|短视频|视频|作品|内容)ID$/i.test(s) || workLabel.test(s));
      if (isControl) {
        if (!hiddenIcon) {
          for (const hint of hints) add(hint.match(workLabel)?.[1]);
          for (const attr of ['data-clipboard-text','data-copy-text','data-item-id','data-id']) add(node.getAttribute(attr)?.trim());
        }
        controls.push(node);
      } else if (iconHint(node)) {
        icons.push(node);
      } else if (!compact(node) && (node.matches('svg,img,i,button,[role="button"]') || getComputedStyle(node).cursor === 'pointer')) {
        const box = node.getBoundingClientRect();
        if (box.width >= 8 && box.width <= 48 && box.height >= 8 && box.height <= 32) small.push(node);
      }
    }
    // 无文字图标只能用于触发悬停，不能把它的通用 data-id 当成作品 ID。
    const kind = controls.length ? 'label' : icons.length ? 'icon' : small.length ? 'small' : 'none';
    const targets = uniqueTargets(controls.length ? controls : icons.length ? icons : small);
    const state = ids.size === 1 ? 'direct' : ids.size > 1 ? 'conflict' : targets.length > 1 ? 'ambiguous' : targets.length ? 'ready' : 'noControl';
    return {id:state === 'direct' ? [...ids][0] : '', target:state === 'ready' ? targets[0] : null, kind, state};
  }

  const tipSelector = '[role="tooltip"],[class*="tooltip" i],[class*="popover" i],[class*="popper" i],[class*="trigger-popup" i]';
  const workPrompt = /(?:图文|短视频|视频|作品|内容)ID/i;
  function tipText(n) {
    if (!n?.isConnected || !n.getClientRects().length || n.closest('[hidden],[aria-hidden="true"],template') ||
        getComputedStyle(n).visibility === 'hidden' || n.textContent.length > 300) return '';
    return cleanLabel(text(n));
  }

  async function hoverWork(target, deadline, seen) {
    const cell = target.closest('td,th,[role="cell"],[role="gridcell"]');
    const guard = () => {
      if (document.hidden || location.href !== expectedUrl) pageChanged('navigation');
      if (!target.isConnected || !cell?.contains(target)) pageChanged('target');
    };
    guard();
    // enter/leave 不冒泡。由外向内进入控件和包装层，退出时反向清理。
    const chain = [];
    for (let n=target; n && n!==cell && chain.length<5; n=n.parentElement) {
      if (n!==target && [...n.querySelectorAll('button,[role="button"]')].some(btn=>!btn.contains(target) && !target.contains(btn))) break;
      chain.push(n);
    }
    const rect = target.getBoundingClientRect();
    function fire(type, node=target) {
      const EventType = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      node.dispatchEvent(new EventType(type,{bubbles:!/(enter|leave)$/.test(type),pointerType:'mouse',isPrimary:true,
        clientX:rect.x+rect.width/2,clientY:rect.y+rect.height/2,view:window}));
    }
    const refs = () => chain.flatMap(n=>['aria-describedby','aria-controls'].flatMap(k=>
      (n.getAttribute(k)||'').split(/\s+/).filter(Boolean).map(id=>document.getElementById(id)).filter(Boolean)));
    const initial = new Set([...document.querySelectorAll(tipSelector),...refs()]);
    for (const n of initial) {
      const id = tipText(n).match(workLabel)?.[1];
      if (validId(id)) seen.add(id);
    }
    // 监听本次新增或更新的短文本及其包装层，不靠固定类名找浮窗，也不扫描整页数字。
    const changed = new Set();
    const observeNode = node => {
      let n = node.nodeType===1 ? node : node.parentElement;
      for (let i=0; n && n!==document.body && i<5 && changed.size<160; i++,n=n.parentElement) {
        if (n.matches('html,script,style,template') || n.contains(target) || n.closest('.ranking-flow')) break;
        if (n.childElementCount>20 || n.textContent.length>300) break;
        changed.add(n);
      }
    };
    const observer = new MutationObserver(records=>{
      for (const m of records) {
        if (m.type==='childList') {
          m.addedNodes.forEach(node=>{
            observeNode(node);
            if (node.nodeType!==1 || node.contains(target) || node.childElementCount>20) return;
            // 有些浮窗把正文包在全屏遮罩内，判定距离时使用正文自身的位置。
            const walker = document.createTreeWalker(node,NodeFilter.SHOW_ELEMENT);
            for (let i=0; i<40 && walker.nextNode(); i++) observeNode(walker.currentNode);
          });
        } else observeNode(m.target);
      }
    });
    observer.observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['class','style','hidden','aria-hidden']});
    let state = 'noPopup';
    try {
      for (const prefix of ['pointer','mouse']) {
        fire(prefix+'over');
        for (const node of [...chain].reverse()) fire(prefix+'enter',node);
        fire(prefix+'move');
      }
      const end = Math.min(deadline, performance.now()+1350);
      let candidate = '';
      while (performance.now() < end) {
        await new Promise(resolve => setTimeout(resolve, 60));
        guard();
        const linked = refs(), ids = new Set();
        const r = target.getBoundingClientRect();
        for (const n of new Set([...changed,...linked])) {
          const value = tipText(n);
          if (!value || n.contains(target)) continue;
          const bound = linked.some(p=>p.contains(n));
          const b = n.getBoundingClientRect();
          const near = b.width>0 && b.height>0 && b.height<=180 && b.width<=480 &&
            b.left<=r.right+32 && b.right>=r.left-32 && b.top<=r.bottom+32 && b.bottom>=r.top-32;
          const prompt = workPrompt.test(value);
          if (!bound && (!near || n.closest(tables) && !n.closest(tipSelector))) {
            if (prompt && state==='noPopup') state='unbound';
            continue;
          }
          if (!prompt && !bound && !n.matches(tipSelector)) continue;
          if (state==='noPopup' || state==='unbound') state='unreadable';
          const id = value.match(workLabel)?.[1];
          if (!validId(id)) continue;
          if (seen.has(id)) { state='stale'; continue; }
          ids.add(id);
        }
        if (ids.size>1) { for (const id of ids) seen.add(id); return {state:'conflict'}; }
        const id = [...ids][0];
        if (candidate && id===candidate) { seen.add(id); return {id,state:'hover'}; }
        candidate = id || '';
      }
      return {state};
    } finally {
      observer.disconnect();
      for (const prefix of ['pointer','mouse']) {
        fire(prefix+'out');
        for (const node of chain) fire(prefix+'leave',node);
      }
    }
  }

  function pageChanged(reason) {
    diag.changeReason = reason;
    fail('PAGE_CHANGED');
  }

  // 只在复核时剔除仍挂在单元格内的作品 ID 提示。不要改动用于导出的原文。
  function withoutWorkTip(cell, value) {
    for (const tip of cell.querySelectorAll(tipSelector)) {
      const label = text(tip);
      if (workLabel.test(cleanLabel(label))) value = value.replace(label, '');
    }
    return value;
  }

  function snapshot(targets, recheck = false) {
    if (location.href !== expectedUrl || document.hidden) pageChanged('navigation');
    if (shown(document,'input[type="password"]').length) fail('LOGIN_REQUIRED');
    const {headers,body,root} = findTable();
    const {title,selection} = titleInfo();
    const ranked = headers.some(h => rankLabel(h.leaf));
    if (!ranked && !title) fail('WRONG_PAGE');
    const info = headers.findIndex(h => contentLabel(h.leaf));
    const rank = headers.findIndex(h => rankLabel(h.leaf));
    const links = info >= 0 && ['auto','direct'].includes(linkMode);
    const idColumn = links ? headers.findIndex(h => /^(图文|短视频|视频|作品|内容)ID$/i.test(h.leaf.replace(/\s/g,''))) : -1;
    const page = pageInfo(root);
    diag.page = page.page;
    diag.total = page.total;
    diag.pageSize = page.size;
    diag.maxVisible = page.maxVisible;
    diag.hasRank = rank >= 0;
    if (page.page && page.size && page.total != null && body.length !== Math.min(page.size, page.total-(page.page-1)*page.size)) fail('UNSUPPORTED_LAYOUT');
    let characters = 0;
    const rows = body.map(row => {
      const line = cells(row);
      if (line.length !== headers.length || line.some((c,i) => c.colSpan > 1 || c.rowSpan > 1 ||
          Number(c.getAttribute('aria-colspan')) > 1 || Number(c.getAttribute('aria-rowspan')) > 1 ||
          (c.hasAttribute('aria-colindex') && Number(c.getAttribute('aria-colindex')) !== i+1))) fail('UNSUPPORTED_LAYOUT');
      const values = line.map(text);
      if (recheck && info >= 0) values[info] = withoutWorkTip(line[info], values[info]);
      characters += values.reduce((n,v) => n + v.length, 0);
      if (characters > 8000000 || values.some(v => v.length > 32767)) fail('TOO_LARGE');
      const markers = rank < 0 ? [] : [line[rank],...shown(line[rank], 'img,svg,[aria-label],[title],[class]')]
        .flatMap(n => [n.getAttribute('alt'),n.getAttribute('aria-label'),n.getAttribute('title'),n.getAttribute('class')])
        .filter(v => v && v.length < 150);
      const trend = rank < 0 ? '' : trendHints(line[rank]);
      const work = links ? directWork(line[info],values[idColumn]) : null;
      targets?.push(work);
      return { values, markers, trend, content:info >= 0 ? content(line[info]) : null, workId:work?.id };
    });
    diag.trendHints = rows.slice(0, 20).map(row => row.trend || 'none');
    const fallback = info < 0 ? '罗盘排行榜' : headers[info].leaf + '榜';
    return {title:title || fallback, selection, ...page, headers, info, rank, rows, links, idColumn};
  }

  // 悬停后的快照仅用来确认仍是同一榜单、同一批作品，不替换起始时采集的指标。
  // 提示属性、图标 class、颜色及变化幅度不是作品身份，不能用整份快照作比较。
  function changedAfterHover(before, current) {
    if (before.page !== current.page || before.total !== current.total || before.size !== current.size) return 'pagination';
    if (before.title !== current.title) return 'board';
    if (before.selection !== current.selection) return 'filters';
    if (JSON.stringify(before.headers) !== JSON.stringify(current.headers)) return 'headers';
    if (before.rows.length !== current.rows.length) return 'rowCount';
    const normalize = s => s.replace(/\s+/g,' ').trim();
    const position = row => {
      const medal = row.markers.map(s=>s.match(/^(?:TOP\s*|第\s*|rank[-_]?)([123])\s*名?$/i)?.[1]).find(Boolean);
      return medal || normalize(row.values[before.rank]).match(/^(?:TOP\s*|第\s*)?(\d+)/i)?.[1] || '';
    };
    for (const [i,row] of before.rows.entries()) {
      const fresh = current.rows[i];
      if (before.rank >= 0 && position(row) !== position(fresh)) return 'rank';
      // 内容格包含原文、作者、账号和时间，按行比对，不能只看名次是否连续。
      if (normalize(row.values[before.info]) !== normalize(fresh.values[before.info])) return 'content';
      if (row.workId && fresh.workId && row.workId !== fresh.workId) return 'workId';
    }
    return '';
  }

  try {
    const first = snapshot();
    await new Promise(resolve => setTimeout(resolve, 220));
    const targets = [];
    const second = snapshot(targets);
    if (JSON.stringify(first) !== JSON.stringify(second)) pageChanged('initial');
    if (batch) {
      const {title, selection, headers, total, page} = second;
      if (second.rank < 0 || !page || !total) fail('NO_PAGER');
      const identity = JSON.stringify([title, selection, headers, total]);
      if (batch.identity && identity !== batch.identity) fail('FILTER_CHANGED');
      if (batch.target && batch.target !== page) {
        if (batch.source !== page) fail('PAGE_CHANGED');
        if (document.hidden || location.href !== expectedUrl) fail('PAGE_CHANGED');
        turnPage(page, batch.target);
        return {ok:true, turning:true};
      }
      second.identity = identity;
    }
    // 跳过定位首页、翻页和自定义范围外的行。留出 worker 超时前的复核时间。
    if (second.links && (!batch || batch.target || second.page === 1)) {
      const deadline = performance.now()+15000;
      const seen = new Set(second.rows.map(r=>r.workId).filter(Boolean));
      const offset = batch ? (second.page-1)*(batch.size || second.size || second.rows.length) : 0;
      let hovered = false;
      diag.linkChecks = [];
      for (const [i,work] of targets.entries()) {
        if (batch && (offset+i+1 < batch.from || offset+i+1 > batch.to)) continue;
        const row = second.rows[i];
        let state = work.state;
        if (work.target) {
          if (linkMode === 'direct') state = 'quickOnly';
          else if (performance.now() >= deadline) state = 'budget';
          else {
            hovered = true;
            const result = await hoverWork(work.target,deadline,seen);
            state = result.state;
            if (result.id) Object.assign(row,{workId:result.id,hovered:true});
          }
        }
        row.linkState = state;
        diag.linkChecks.push({kind:work.kind,state});
      }
      if (hovered) {
        // 最后一个浮窗通常异步退场。只复读页面，不重复悬停或合并数据。
        await new Promise(resolve => setTimeout(resolve, 250));
        const reason = changedAfterHover(second, snapshot(null, true));
        if (reason) pageChanged(reason);
      }
    }
    delete second.selection;
    return {ok:true, table:second, diagnostics:diag};
  } catch (error) {
    const codes = ['NO_PAGER','FILTER_CHANGED','NOT_READY','PAGE_CHANGED','LOGIN_REQUIRED','WRONG_PAGE','UNSUPPORTED_LAYOUT','TOO_LARGE','EMPTY'];
    return {ok:false, code:codes.includes(error.message) ? error.message : 'READ_FAILED', diagnostics:diag};
  }
}
