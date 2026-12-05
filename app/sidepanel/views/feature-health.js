import { h, clear } from '../../shared/dom.js';
import { icon } from '../../shared/icons.js';
import { read, onChange } from '../../shared/storage.js';
import { parseWorkbook } from '../../shared/excel.js';
import { copyText } from '../../shared/clipboard.js';
import { downloadText } from '../../shared/download.js';
import { toCsv } from '../../shared/diagnose.js';
import { JOB, PREF, INITIAL, GROUPS, rules, resultFor, needsDateRescan, picked } from '../../shared/health.js';
import { toBackground } from '../../../core/message-bus.js';
import { resetCache as resetSimilarPublish } from './feature-similar-publish.js';
import { bindDropzone, statusLine, sectionTitle, runningBar, kvRow, wizardFoot } from './wizard.js';

const nextRoute = '#/feature/douyin.similar-publish';
const SORT_OPTIONS = [
  ['default', '默认排序'],
  ['clicks_desc', '点击从高到低'],
  ['exposure_desc', '曝光从高到低'],
  ['age_desc', '上架从久到新'],
  ['orders_asc', '成交从低到高'],
];

let offChange, pendingHandoff = '';

function fmtPct(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '';
  return (v * 100).toFixed(v >= 0.1 ? 1 : 2).replace(/\.?0+$/, '') + '%';
}

function fmtAmount(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '';
  return '¥' + (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, ''));
}

function fmtAge(ts) {
  if (!Number.isFinite(ts)) return '';
  const mins = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (mins < 1) return '刚刚采集';
  if (mins < 60) return mins + ' 分钟前采集';
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + ' 小时前采集';
  return Math.floor(hrs / 24) + ' 天前采集';
}

function sortRows(rows, sortBy) {
  if (sortBy === 'default') return rows;
  const list = [...rows];
  if (sortBy === 'clicks_desc') list.sort((a, b) => (b.clicks - a.clicks) || (b.exposure - a.exposure));
  else if (sortBy === 'exposure_desc') list.sort((a, b) => (b.exposure - a.exposure) || (b.clicks - a.clicks));
  else if (sortBy === 'age_desc') list.sort((a, b) => (b.age - a.age) || (a.clicks - b.clicks));
  else if (sortBy === 'orders_asc') list.sort((a, b) => (a.orders - b.orders) || (b.clicks - a.clicks));
  return list;
}

export async function render(ctx) {
  offChange?.();
  const root = h('section', { class: 'health-flow' });
  let job = await read(JOB), draft = { ...INITIAL, ...await read(PREF, {}) };
  let error = '', busy = false, seq = 0, result = null, loaded = '';
  let query = '', sortBy = 'default', configuring = false;
  const open = new Set(), limits = {};

  const button = (label, fn, primary = false, props = {}) =>
    h('button', { type: 'button', class: 'btn ' + (primary ? 'btn-primary' : 'btn-sm'), disabled: busy, onclick: fn, ...props }, [label]);
  const note = t => h('p', { class: 'setting-desc', text: t });
  function goNext() { resetSimilarPublish(); ctx.navigate(nextRoute); }

  async function command(op, data = {}) {
    if (busy) return;
    busy = true; error = '';
    if (op === 'handoff') pendingHandoff = job.id;
    draw();
    try {
      const r = await toBackground({ type: 'PRODUCT_HEALTH', op, id: job?.id, ...data }, op === 'export' ? 155000 : 95000);
      if (!r?.ok) throw Error(r?.error || '后台没有返回结果');
      if (op === 'export') ctx.toast?.('罗盘已提交导出，取得明细后在此选择文件');
    } catch (e) {
      error = e.message;
      if (op === 'handoff') pendingHandoff = '';
    } finally {
      busy = false;
      await refresh();
    }
  }

  function disclosure(key, title, body) {
    const d = h('details', { class: 'health-disclosure', open: open.has(key) }, [h('summary', {}, [title]), body]);
    d.addEventListener('toggle', () => {
      if (root.contains(d)) { if (d.open) open.add(key); else open.delete(key); }
    });
    return d;
  }

  function form() {
    const ageInput = h('input', {
      class: 'input', type: 'number', min: 1, max: 3650, step: 1,
      value: draft.age, 'aria-label': '上架已满天数',
      oninput: e => { draft.age = e.target.value; syncAgeChips(); },
    });
    const chips = [7, 30].map(n => h('button', {
      type: 'button',
      class: 'health-chip' + (Number(draft.age) === n ? ' is-active' : ''),
      disabled: busy,
      onclick: () => { draft.age = n; ageInput.value = String(n); syncAgeChips(); },
    }, [n + '天']));
    function syncAgeChips() {
      chips.forEach((btn, i) => btn.classList.toggle('is-active', Number(draft.age) === [7, 30][i]));
    }
    const ageField = h('div', { class: 'health-field' }, [
      h('span', { class: 'health-label-row' }, ['上架已满（天）', h('span', { class: 'health-chips' }, chips)]),
      ageInput,
    ]);
    const periodSelect = h('select', {
      class: 'input', 'aria-label': '罗盘统计周期',
      onchange: e => { draft.period = Number(e.target.value); },
    }, [7, 30].map(n => h('option', { value: n, selected: Number(draft.period) === n }, ['近 ' + n + ' 天'])));
    const numField = (title, key) => h('label', { class: 'health-field' }, [
      title,
      h('input', {
        class: 'input', type: 'number', min: 0, step: 1,
        value: draft[key], 'aria-label': title,
        oninput: e => { draft[key] = e.target.value; },
      }),
    ]);
    return h('div', { class: 'health-grid' }, [
      ageField,
      h('label', { class: 'health-field' }, ['罗盘统计周期', periodSelect]),
      numField('点击达标（人）', 'clicks'),
      numField('成交达标（单）', 'orders'),
    ]);
  }

  function submit(op) {
    try {
      const config = rules(draft);
      if (op === 'start') configuring = false;
      return command(op, { rules: config });
    } catch (e) {
      error = e.message;
      draw();
    }
  }

  function setup() {
    const actions = [button('开始体检', () => submit('start'), true)];
    if (job) actions.push(button('返回当前结果', () => { configuring = false; error = ''; draw(); }));
    return [
      sectionTitle('体检范围', '当前在售商品 · 接口直读'),
      form(),
      note('自动读取商品管理「全部」与电商罗盘所选周期数据，剔除已下架/删除商品，并补全罗盘无流量商品。'),
      h('div', { class: 'health-actions' }, actions),
    ];
  }

  const caption = () => [
    job.shop?.name || (job.shop?.id ? '店铺 ' + job.shop.id : ''),
    '上架满 ' + job.rules.age + ' 天',
    '近 ' + job.rules.period + ' 天',
  ].filter(Boolean).join(' · ');

  const scanText = s => !s ? '等待读取'
    : s.done ? '已核对 ' + s.count + ' 条'
    : s.page ? '第 ' + s.page + ' 页 · ' + s.count + (s.total == null ? '' : ' / ' + s.total) + ' 条'
    : '等待读取';

  function progress() {
    const verify = Boolean(job.recheck) || job.status === 'checking';
    const lines = verify
      ? [['交接前在售复查', job.recheck || job.fresh]]
      : [['商品管理 · 全部', job.roster], ['电商罗盘 · 近 ' + job.rules.period + ' 天', job.compass]];
    const actions = [button('暂停', () => command('stop'))];
    if (!verify && job.origin !== 'excel') {
      actions.push(button('改用罗盘 Excel 兜底', () => command('fallbackFile')));
    }
    return [
      sectionTitle(verify ? '复查所选商品' : '正在体检', caption()),
      runningBar(),
      ...lines.map(([title, s]) => kvRow(title, scanText(s))),
      job.note ? statusLine(job.note, 'warn') : null,
      h('div', { class: 'health-actions' }, actions),
    ];
  }

  async function loadFile(file) {
    if (!file || busy) return;
    try {
      if (!/\.xlsx$/i.test(file.name)) throw Error('请选择罗盘导出的 .xlsx 商品明细');
      const sheets = await parseWorkbook(file);
      await command('file', { sheets, file: { name: file.name, size: file.size } });
    } catch (e) {
      error = e.message;
      draw();
    }
  }

  function blocked() {
    const legacy = needsDateRescan(job), isFile = !legacy && job.status === 'file';
    const message = legacy ? '继续采集会按原条件重新读取「全部」中的创建时间。' : job.note || '采集已暂停';
    const nodes = [sectionTitle(isFile ? '罗盘 Excel 兜底导入' : '体检已暂停', caption()), statusLine(message, 'warn')];
    if (isFile) {
      if (!job.roster?.done) {
        nodes.push(runningBar(), kvRow('商品管理 · 全部', scanText(job.roster)));
      }
      const inp = h('input', { type: 'file', accept: '.xlsx', hidden: true, onchange: e => loadFile(e.target.files?.[0]) });
      const zone = button('选择或拖入本批 .xlsx 明细', () => inp.click(), false, { class: 'btn dropzone health-drop' });
      bindDropzone(zone, loadFile);
      const totalHint = typeof job.proof?.total === 'number' ? '，罗盘共 ' + job.proof.total + ' 件商品' : '';
      nodes.push(
        note('统计范围：' + (job.range || '').replace('/', ' 至 ') + totalHint + '。'),
        button('从罗盘导出本批明细', () => command('export')),
        inp,
        zone
      );
    }
    const actions = [button('继续采集', () => command('resume'), !isFile)];
    if (!isFile && !legacy && !job.recheck && job.origin !== 'excel' && !job.shopConflict) {
      actions.push(button('改用罗盘 Excel 兜底', () => command('fallbackFile')));
    }
    actions.push(button('重新开始', () => submit('start')));
    nodes.push(h('div', { class: 'health-actions' }, actions));
    return nodes;
  }

  async function lookup(id) {
    try {
      const r = await toBackground({ type: 'PRODUCT_HEALTH', op: 'lookup', id: job.id, product: id }, 35000);
      if (!r?.ok) throw Error(r?.error || '无法定位罗盘商品');
    } catch (e) {
      error = e.message;
      draw();
    }
  }

  function filterRows(rows) {
    const q = query.trim().toLowerCase();
    const matched = q ? rows.filter(r => r.id.includes(q) || String(r.name || '').toLowerCase().includes(q)) : rows;
    return sortRows(matched, sortBy);
  }

  function rowMetrics(row) {
    if (row.noData) {
      return [
        h('span', { text: '近 ' + job.rules.period + ' 天罗盘无曝光/点击/成交' }),
        h('span', { text: '上架 ' + row.age + ' 天' }),
      ];
    }
    const items = [
      '点击 ' + row.clicks + ' 人',
      '成交 ' + row.orders + ' 单',
      '曝光 ' + (row.exposure ?? '—'),
      '上架 ' + row.age + ' 天',
    ];
    const ctr = fmtPct(row.ctr);
    const cvr = fmtPct(row.clickPayRate);
    const amt = fmtAmount(row.amount);
    if (ctr) items.push('点击率 ' + ctr);
    if (cvr) items.push('转化率 ' + cvr);
    if (amt && row.amount > 0) items.push('成交额 ' + amt);
    return items.map(s => h('span', { text: s }));
  }

  function listGroup(k, selected) {
    const allRows = result.group[k];
    const rows = filterRows(allRows);
    const limit = limits[k] || 20, select = k !== 'bothHigh';
    const list = h('div', { class: 'health-list' });
    for (const row of rows.slice(0, limit)) {
      const check = select ? h('input', {
        type: 'checkbox', checked: selected.has(row.id), disabled: busy,
        'aria-label': '选择 ' + (row.name || row.id),
        onchange: e => command('select', { group: k, ids: [row.id], on: e.target.checked }),
      }) : null;
      const titleLine = h('div', { class: 'health-title-line' }, [
        h('strong', { text: row.name || '商品 ' + row.id }),
        row.noData ? h('span', { class: 'health-tag', text: '罗盘无数据' }) : null,
      ]);
      list.append(h('div', { class: 'health-row' }, [
        check,
        h('div', { class: 'health-product' }, [
          titleLine,
          h('button', {
            type: 'button', class: 'health-id', title: '在罗盘查验 ' + row.id,
            onclick: () => lookup(row.id), text: row.id,
          }),
          h('div', { class: 'health-data' }, rowMetrics(row)),
        ]),
      ]));
    }
    if (rows.length > limit) {
      list.append(button('再显示 ' + Math.min(20, rows.length - limit) + ' 条', () => { limits[k] = limit + 20; draw(); }));
    }
    if (!rows.length) list.append(note(query.trim() ? '无匹配筛选条件的商品' : '本组没有商品'));
    const shownSelected = rows.reduce((v, r) => v + Number(selected.has(r.id)), 0);
    const totalSelected = allRows.reduce((v, r) => v + Number(selected.has(r.id)), 0);
    if (rows.length && select) {
      const filtered = Boolean(query.trim()) && rows.length !== allRows.length;
      const label = shownSelected === rows.length
        ? (filtered ? '取消筛选结果勾选' : '取消本组勾选')
        : (filtered ? '选中筛选结果（' + rows.length + ' 条）' : '选中本组');
      list.prepend(h('div', { class: 'health-actions' }, [
        button(label, () => command('select', { group: k, ids: rows.map(r => r.id), on: shownSelected !== rows.length })),
      ]));
    }
    const countText = query.trim() && rows.length !== allRows.length
      ? rows.length + '/' + allRows.length + ' 条'
      : allRows.length + ' 条';
    const extraInfo = k === 'bothHigh' ? countText + ' · 保留' : countText + ' · 已选 ' + totalSelected;
    const label = h('span', { class: 'health-group-title' }, [
      GROUPS[k],
      h('span', { class: 'muted', text: extraInfo }),
    ]);
    return disclosure(k, label, list);
  }

  function review() {
    if (!result) return [statusLine('正在读取本批结果…')];
    const ids = picked(result, job.overrides), selected = new Set(ids), g = result.group;
    const skipped = result.skipped;
    const noDataCount = g.bothLow.filter(r => r.noData).length;
    const bothLowSelected = g.bothLow.filter(r => selected.has(r.id)).length;
    const originText = job.origin === 'excel' ? '官方明细' : '接口直读';
    const metaLine = [
      (job.range || '').replace('/', ' 至 '),
      '点击 ' + job.rules.clicks + ' 人 / 成交 ' + job.rules.orders + ' 单达标',
      fmtAge(job.fetchedAt),
      originText,
    ].filter(Boolean).join(' · ');

    const toolbar = h('div', { class: 'health-toolbar' }, [
      h('input', {
        class: 'input', type: 'search', value: query,
        placeholder: '搜商品名或 ID', 'aria-label': '搜索商品',
        oninput: e => { query = e.target.value; draw(); },
      }),
      h('select', {
        class: 'input', 'aria-label': '排序方式',
        onchange: e => { sortBy = e.target.value; draw(); },
      }, SORT_OPTIONS.map(([val, text]) => h('option', { value: val, selected: sortBy === val }, [text]))),
    ]);

    const head = h('div', { class: 'health-head' }, [
      sectionTitle('复核名单', caption()),
      button('重新体检', () => { draft = { ...draft, ...job.rules }; configuring = true; error = ''; draw(); }),
    ]);

    return [
      head,
      note(metaLine),
      statusLine(
        '双低已选 ' + bothLowSelected + ' 条' + (noDataCount ? '（含罗盘无数据 ' + noDataCount + ' 条）' : '') +
        '，低转化 ' + g.lowOrders.length + ' 条，低点击 ' + g.lowClicks.length + ' 条。',
        'ok'
      ),
      toolbar,
      ...['lowOrders', 'lowClicks', 'bothLow', 'bothHigh'].map(k => listGroup(k, selected)),
      result.issues.length ? disclosure('issues', '未判定 · ' + result.issues.length + ' 条',
        h('ul', {}, result.issues.map(r => h('li', { text: r.id + '：' + r.reason })))) : null,
      note('已排除非在售 ' + skipped.status + ' 条、上架不足 ' + skipped.age + ' 条。'),
      job.note ? statusLine(job.note, 'warn') : null,
      wizardFoot([button('导入旧链上新（' + ids.length + ' 条）', () => command('handoff'), true, { disabled: busy || !ids.length })]),
      disclosure('options', '调整条件与导出', h('div', { class: 'health-stack' }, [
        form(),
        h('div', { class: 'health-actions' }, [
          button('重算本批', () => submit('rules')),
          button('开始新一批', () => submit('start')),
        ]),
        h('div', { class: 'health-actions' }, [
          button(h('span', { html: icon('copy') }), async () =>
            ctx.toast?.(await copyText(ids.join('\n')) ? '已复制' : '没有可复制的 ID'),
            false, { title: '复制已选 ID', 'aria-label': '复制已选 ID', disabled: !ids.length }),
          button('导出已选 CSV', () => {
            const table = [['商品ID', '商品名称', '分类', '罗盘无数据', '上架天数', '曝光人数', '点击人数', '成交订单数', '成交人数', '成交金额(元)', '曝光点击率', '点击转化率']];
            for (const [group, rows] of Object.entries(g)) {
              for (const r of rows) {
                if (!selected.has(r.id)) continue;
                table.push([
                  r.id, r.name, GROUPS[group], r.noData ? '是' : '否',
                  r.age, r.exposure ?? '', r.clicks, r.orders, r.buyers ?? '',
                  r.amount ?? '', fmtPct(r.ctr), fmtPct(r.clickPayRate),
                ]);
              }
            }
            downloadText(job.day + '_商品体检_' + ids.length + '条.csv', toCsv(table));
          }, false, { disabled: !ids.length }),
        ]),
      ])),
    ];
  }

  function draw() {
    const activeEl = document.activeElement && root.contains(document.activeElement) ? document.activeElement : null;
    const oldFocus = activeEl?.getAttribute('aria-label') || null;
    const selStart = typeof activeEl?.selectionStart === 'number' ? activeEl.selectionStart : null;
    const selEnd = typeof activeEl?.selectionEnd === 'number' ? activeEl.selectionEnd : null;

    clear(root);
    const nodes = (!job || configuring) ? setup()
      : needsDateRescan(job) ? blocked()
      : ['running', 'checking'].includes(job.status) ? progress()
      : ['paused', 'file'].includes(job.status) ? blocked()
      : job.status === 'sent' ? [
        sectionTitle('已导入 ' + job.sent.count + ' 条', caption()),
        note(job.sent.skipped ? '复查时跳过 ' + job.sent.skipped + ' 条已不在售商品。' : '已将所选在售商品导入旧链上新确认页。'),
        h('div', { class: 'health-actions' }, [
          button('查看旧链上新', goNext, true),
          button('重新体检', () => { draft = { ...draft, ...job.rules }; configuring = true; error = ''; draw(); }),
        ]),
      ] : review();
    if (error) root.append(statusLine(error, 'error'));
    root.append(...nodes.filter(Boolean));

    if (oldFocus) {
      const input = [...root.querySelectorAll('[aria-label]')].find(n => n.getAttribute('aria-label') === oldFocus);
      if (input) {
        input.focus({ preventScroll: true });
        if (selStart != null && typeof input.setSelectionRange === 'function') {
          try { input.setSelectionRange(selStart, selEnd ?? selStart); } catch {}
        }
      }
    }
  }

  async function refresh(next) {
    const n = ++seq;
    const j = next ?? await read(JOB);
    if (seq !== n) return;
    if (j?.id !== job?.id) { open.clear(); result = null; loaded = ''; query = ''; sortBy = 'default'; }
    job = j;
    if (j?.status === 'ready' && !needsDateRescan(j)) {
      const sig = j.id + JSON.stringify(j.rules) + (j.fetchedAt || '');
      if (loaded !== sig) {
        try {
          const nextResult = await resultFor(j);
          if (seq !== n) return;
          result = nextResult;
          if (!loaded) {
            const k = ['lowOrders', 'lowClicks'].find(g => result.group[g].length);
            if (k) open.add(k);
          }
          loaded = sig;
        } catch (e) {
          if (seq !== n) return;
          error = e.message;
          result = null;
        }
      }
    }
    if (j?.status === 'sent' && pendingHandoff === j.id) {
      setTimeout(() => {
        if (root.isConnected && pendingHandoff === j.id) {
          pendingHandoff = '';
          ctx.toast?.('已导入 ' + j.sent.count + ' 条' + (j.sent.skipped ? '，跳过 ' + j.sent.skipped + ' 条' : ''));
          goNext();
        }
      }, 0);
    }
    draw();
  }

  if (job) draft = { ...draft, ...job.rules };
  const unsubscribe = onChange(changes => {
    if (!changes[JOB]) return;
    if (!root.isConnected && mounted) { unsubscribe(); return; }
    refresh(changes[JOB].newValue).catch(e => { error = e.message; draw(); });
  });
  let mounted = false;
  offChange = unsubscribe;
  await refresh();
  setTimeout(() => { mounted = true; }, 0);
  if (job && ['running', 'checking'].includes(job.status)) toBackground({ type: 'PRODUCT_HEALTH', op: 'wake' }).catch(() => {});
  return root;
}
