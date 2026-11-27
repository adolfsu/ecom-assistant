/*
 * 商品体检（抖店 · 电商罗盘）—— 侧边栏视图。
 *
 * 三步：
 *   ① 罗盘导出：按预设把「罗盘 › 商品」导出弹窗里的列勾好，一键导出（compass.js 在页面上跑）
 *   ② 拖入导出的表：按预设筛一遍，确定处理 / 待判断 / 正常 三档
 *   ③ 看结果、勾选、导出或交接给旧链上新
 *
 * ①②③ 全在本机完成，不联网、不上传。①要碰页面，②③只读本地文件。
 */

import { h, clear } from '../../shared/dom.js';
import { icon } from '../../shared/icons.js';
import { KEYS, read, write } from '../../shared/storage.js';
import { parseWorkbook } from '../../shared/excel.js';
import { downloadText } from '../../shared/download.js';
import { stepper, sectionTitle, statusLine } from './wizard.js';
import { resetCache as resetSimilarPublish } from './feature-similar-publish.js';
import { ensureScript } from '../../../core/page-bridge.js';
import { activeTab, toTab, MSG } from '../../../core/message-bus.js';
import * as D from '../../shared/diagnose.js';
import * as CE from '../../shared/compass-export.js';

const FALLBACK_STEPS = [
  { title: '罗盘导出', hint: '按预设勾好导出列' },
  { title: '导入与筛选', hint: '拖入罗盘导出，按预设筛一遍' },
  { title: '结果与交接', hint: '勾选要重做的链接' },
];
const HOMEPAGE = 'douyin.similar-publish';
const COMPASS_HOST = /^https?:\/\/compass\.jinritemai\.com\//i;

let cache = null;

function blankState() {
  return {
    step: 0,

    /* 罗盘导出 */
    exportPreset: CE.normalizePreset(CE.DEFAULT_PRESET),
    scan: null,            // {items:[{label,checked}], tabCount, at}
    exportBusy: false,
    exportLog: null,       // {ok, columns, failed, periodNote, toast, logs, error}
    page: undefined,       // undefined=还没检测；null=没找到罗盘页

    /* 体检 */
    fileName: '',
    loadedAt: 0,
    table: null,           // 导出的原始二维数组，改预设时重算，不用再读一次文件
    // 走一遍 normalize：预设里的排除词是数组，默认值里是空字符串，界面直接 join
    preset: D.normalizePreset(D.DEFAULT_PRESET),
    result: null,
    checked: new Set(),
    showNormal: false,
    status: null,
  };
}

async function restore() {
  const state = blankState();
  const compass = await read(KEYS.compassPreset, null);
  if (compass) state.exportPreset = CE.normalizePreset(compass);
  // 还没读过页面时，先用推荐清单占位：清单在界面上必须是稳定的，
  // 否则用户取消一列、那一列就从列表里消失了，勾不回来
  if (!state.exportPreset.available.length) {
    state.exportPreset.available = CE.DEFAULT_COLUMNS.slice();
  }
  const data = await read(KEYS.diagnosePreset, null);
  if (data) state.preset = D.normalizePreset(data);
  const saved = await read(KEYS.diagnoseTable, null);
  if (saved && Array.isArray(saved.rows) && saved.rows.length) {
    state.table = saved.rows;
    state.fileName = saved.fileName || '';
    state.loadedAt = Number(saved.at || 0);
    recompute(state);
    state.step = 2;
  }
  return state;
}

/* ---------------- 页面（罗盘） ---------------- */

async function findCompassTab() {
  const current = await activeTab();
  if (current && COMPASS_HOST.test(String(current.url || ''))) return current;
  const list = await chrome.tabs.query({ url: ['https://compass.jinritemai.com/*'] });
  return (list || []).find(tab => tab && tab.id) || null;
}

/** 罗盘页面地址是不是「商品」板块（导出按钮只在那儿） */
function isCommodityPage(url) {
  const text = String(url || '');
  return /\/commodity/i.test(text) || /product-list/i.test(text);
}

/* ---------------- 计算 ---------------- */

function recompute(state) {
  if (!Array.isArray(state.table) || !state.table.length) {
    state.result = null;
    return;
  }
  try {
    const built = D.buildRecords(state.table);
    state.result = D.diagnose(built.records, state.preset, new Date());
    state.missing = built.missing || Object.keys(built.columns).filter(key => built.columns[key] < 0);
    // 默认只勾「确定处理」，其余留给人工判断
    state.checked = new Set(D.idsForHandoff(state.result.records));
    state.status = null;
  } catch (error) {
    state.result = null;
    state.status = { text: error.message, tone: 'error' };
  }
}

/** 挑最像商品明细的那个工作表：列命中数最多的一张 */
function pickSheet(workbook) {
  let best = null;
  for (const sheet of workbook) {
    const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
    if (!rows.length) continue;
    const header = D.detectHeader(rows);
    if (!best || header.score > best.score) best = { sheet, score: header.score, rows };
  }
  return best;
}

/* ---------------- 视图 ---------------- */

export async function render(ctx, feature) {
  if (!cache) cache = await restore();
  const state = cache;
  const steps = feature && feature.steps && feature.steps.length ? feature.steps : FALLBACK_STEPS;

  const stepsBox = h('div', { class: 'wizard-steps' });
  const body = h('div', { class: 'wizard-body' });
  const root = h('div', { class: 'wizard' }, [stepsBox, body]);

  function draw() {
    clear(stepsBox);
    stepsBox.append(stepper({
      steps,
      current: state.step,
      onJump: index => {
        if (index === 1 && !state.result && !state.table) return;
        if (index === 2 && !state.result) return;
        state.step = index;
        draw();
      },
    }));
    clear(body);
    if (state.step === 0) body.append(stepExport());
    else if (state.step === 1) body.append(stepImport());
    else body.append(stepResult());
    if (state.step === 0 && state.page === undefined) detectPage();
  }

  async function detectPage() {
    const tab = await findCompassTab();
    state.page = tab
      ? { ok: isCommodityPage(tab.url), url: String(tab.url || ''), title: String(tab.title || '') }
      : null;
    if (state.step === 0) draw();
  }

  /* ================= 第一步：罗盘导出 ================= */

  async function saveExportPreset() {
    await write(KEYS.compassPreset, state.exportPreset);
  }

  function patchExport(patch) {
    state.exportPreset = CE.normalizePreset({ ...state.exportPreset, ...patch });
    saveExportPreset();
    draw();
  }

  /** 清单来源：本次读到的 → 上次读到的 → 预设里的名字 */
  function columnSource() {
    if (state.scan && state.scan.items.length) {
      return state.scan.items.map(item => ({ label: item.label, checked: item.checked }));
    }
    if (state.exportPreset.available.length) {
      return state.exportPreset.available.map(label => ({ label, checked: false }));
    }
    // 兜底：推荐清单和用户列合并，保证取消一项后它还在列表里
    const merged = Array.from(new Set([...CE.DEFAULT_COLUMNS, ...state.exportPreset.columns]));
    return merged.map(label => ({ label, checked: false }));
  }

  /** 这一列是不是已经被用户勾上（存的是别名也算） */
  function isWanted(label) {
    return CE.pickMatch(label, state.exportPreset.columns) !== null;
  }

  function isEssential(label) {
    return CE.ESSENTIAL.some(essential =>
      essential.names.some(name => CE.normLabel(name) === CE.normLabel(label)
        || CE.looseOf(name) === CE.looseOf(label)));
  }

  function toggleColumn(label, on) {
    const list = state.exportPreset.columns.slice();
    // 预设里可能存的是别名（点击UV / 商品点击人数），按匹配结果找回它
    const matched = CE.pickMatch(label, list);
    const index = matched ? list.indexOf(matched) : -1;
    if (on && index < 0) list.push(label);
    if (!on && index >= 0) list.splice(index, 1);
    patchExport({ columns: list });
  }

  function pageCard() {
    const busy = state.exportBusy;
    let tone = '';
    let text = '正在看当前标签页…';
    if (state.page === null) {
      text = '没找到电商罗盘的标签页。先打开「电商罗盘 › 商品」，再回来点导出。';
      tone = 'is-warn';
    } else if (state.page) {
      if (state.page.ok) {
        text = '已连上罗盘的商品列表，导出时会在这一页点「导出明细」。';
        tone = 'is-ok';
      } else {
        text = `当前罗盘页不是「商品」板块（${state.page.url.slice(0, 60)}…），请切到商品列表。`;
        tone = 'is-warn';
      }
    }

    return h('div', { class: 'card' }, [
      h('div', { class: 'row row-between' }, [
        h('div', { class: 'setting-title', text: '罗盘页面' }),
        h('button', {
          class: 'btn btn-sm btn-ghost',
          disabled: busy ? true : undefined,
          onclick: () => { state.page = undefined; draw(); },
        }, [h('span', { html: icon('refresh', 'i-sm') }), '重新检测']),
      ]),
      h('div', { class: `status-line ${tone}`.trim(), style: 'margin-top:6px', text }),
    ]);
  }

  async function readColumns() {
    if (state.exportBusy) return;
    state.exportBusy = true;
    state.exportLog = null;
    state.status = { text: '正在打开罗盘导出弹窗读取列…', tone: '' };
    draw();
    try {
      const tab = await findCompassTab();
      if (!tab) throw new Error('没找到电商罗盘标签页，先打开「罗盘 › 商品」');
      await ensureScript(tab.id, { ping: MSG.COMPASS_PING, file: 'compass.js' });
      const result = await toTab(tab.id, { type: MSG.COMPASS_SCAN }, 60000);
      if (!result || !result.ok) throw new Error((result && result.error) || '页面没有返回结果');
      state.scan = { items: result.items, tabCount: result.tabCount || 0, at: Date.now() };
      // 读完就把清单落到预设里，下次打开面板直接照着这份清单显示
      state.exportPreset = CE.normalizePreset({
        ...state.exportPreset,
        available: result.items.map(item => item.label),
        checkedAt: Date.now(),
      });
      await saveExportPreset();
      state.status = {
        text: `读到 ${result.items.length} 个可选列，勾选状态已同步。改完点「按预设导出」即可。`,
        tone: 'ok',
      };
    } catch (error) {
      state.status = { text: `读取失败：${error.message}`, tone: 'error' };
    }
    state.exportBusy = false;
    draw();
  }

  async function doExport() {
    if (state.exportBusy) return;
    state.exportBusy = true;
    state.exportLog = null;
    state.status = { text: '正在按预设勾选列并点导出…', tone: '' };
    draw();
    try {
      const tab = await findCompassTab();
      if (!tab) throw new Error('没找到电商罗盘标签页，先打开「罗盘 › 商品」');
      await ensureScript(tab.id, { ping: MSG.COMPASS_PING, file: 'compass.js' });
      const result = await toTab(tab.id, { type: MSG.COMPASS_EXPORT, preset: state.exportPreset }, 150000);
      state.exportLog = result || { ok: false, error: '页面没有返回结果' };
      if (result && result.ok) {
        state.status = {
          text: `已勾 ${result.columns.on} 列、取消 ${result.columns.off} 列并点了导出。到罗盘「下载中心」取文件，下一步拖进来。`,
          tone: 'ok',
        };
        state.step = 1;
      } else {
        state.status = { text: `导出没走完：${(result && result.error) || '未知原因'}`, tone: 'error' };
      }
    } catch (error) {
      state.exportLog = { ok: false, error: error.message, logs: [] };
      state.status = { text: `导出失败：${error.message}`, tone: 'error' };
    }
    state.exportBusy = false;
    draw();
  }

  function columnList() {
    const rows = columnSource();
    const essentialCount = rows.filter(item => isEssential(item.label)).length;
    const lines = rows.map(item => {
      const essential = isEssential(item.label);
      const checked = essential || isWanted(item.label);
      return h('label', {
        style: 'display:flex;gap:8px;align-items:flex-start;padding:6px 0;border-top:1px solid var(--c-border);cursor:pointer',
      }, [
        h('input', {
          type: 'checkbox',
          checked: checked ? true : undefined,
          disabled: essential ? true : undefined,
          style: 'margin-top:2px',
          onchange: event => { if (!essential) toggleColumn(item.label, event.target.checked); },
        }),
        h('span', { style: 'flex:1;min-width:0;font-size:12px;line-height:1.4', text: item.label }),
        essential ? h('span', { class: 'badge', style: 'font-size:10px', text: '必需' }) : null,
      ]);
    });

    const note = state.scan
      ? `这是刚从页面读到的 ${rows.length} 个列${state.scan.tabCount ? `（分 ${state.scan.tabCount} 组）` : ''}。`
      : state.exportPreset.checkedAt
        ? `这是上次读到的 ${rows.length} 个列，页面改过的话点「读取页面可选列」重读一次。`
        : '还没和页面对过列，下面是推荐清单。点「读取页面可选列」会按罗盘实际的列名核对一遍，对不上的还能改。';

    return h('div', { class: 'card', style: 'margin-top:10px' }, [
      h('div', { class: 'row row-between' }, [
        h('div', { class: 'setting-title', text: `导出列（${rows.length}）` }),
        h('div', { class: 'row', style: 'gap:4px' }, [
          h('button', {
            class: 'btn btn-sm btn-ghost', text: '全选',
            onclick: () => patchExport({ columns: columnSource().map(item => item.label) }),
          }),
          h('button', {
            class: 'btn btn-sm btn-ghost', text: '只留必需',
            // 显式给 6 列，而不是空数组：空会被 normalize 当成"没设置"回退成推荐清单
            onclick: () => patchExport({ columns: CE.ESSENTIAL.map(item => item.label) }),
          }),
          h('button', {
            class: 'btn btn-sm btn-ghost', text: '恢复推荐',
            onclick: () => patchExport({ columns: CE.DEFAULT_COLUMNS.slice() }),
          }),
        ]),
      ]),
      h('div', { class: 'setting-desc', style: 'margin-top:2px', text: note }),
      h('div', { style: 'margin-top:6px;max-height:240px;overflow:auto' }, lines),
      h('div', { class: 'setting-desc', style: 'margin-top:6px' }, [
        h('span', { text: `标「必需」的 ${essentialCount} 列是体检要用的，会自动带上、不可取消。` }),
      ]),
    ]);
  }

  function exportSettings() {
    const select = h('select', {
      class: 'input',
      onchange: event => patchExport({ period: event.target.value }),
    }, CE.PERIODS.map(item => h('option', {
      value: item.value,
      selected: state.exportPreset.period === item.value ? true : undefined,
      text: item.label,
    })));

    const strict = h('input', {
      type: 'checkbox',
      checked: state.exportPreset.strict ? true : undefined,
      onchange: event => patchExport({ strict: event.target.checked }),
    });

    return h('div', { class: 'card', style: 'margin-top:10px' }, [
      h('div', { class: 'setting-title', text: '导出设置' }),
      h('div', { class: 'form-row', style: 'margin-top:6px' }, [
        h('span', { class: 'form-label', text: '统计周期' }), select,
      ]),
      h('div', { class: 'setting-desc', text: '弹窗里有这个选项才会切；没有就保持页面当前设置。' }),
      h('label', { style: 'display:flex;gap:8px;align-items:flex-start;margin-top:8px;cursor:pointer' }, [
        strict,
        h('span', { style: 'font-size:12px;line-height:1.4', text: '清单外的列一律取消（不勾就是只补不减，保留页面上已选的其它列）' }),
      ]),
    ]);
  }

  function exportLogCard() {
    const log = state.exportLog;
    if (!log) return null;
    if (!log.ok) {
      return h('div', { class: 'card', style: 'margin-top:10px' }, [
        h('div', { class: 'row' }, [
          h('span', { class: 'badge', text: '没走完' }),
          h('span', { class: 'muted', style: 'font-size:11px', text: log.error || '未知原因' }),
        ]),
        log.logs && log.logs.length ? logDetail(log.logs) : null,
      ]);
    }
    const columns = log.columns || { on: 0, off: 0, total: 0, missing: [] };
    const lines = [
      `勾上 ${columns.on} 列，取消 ${columns.off} 列（弹窗里共 ${columns.total} 列）`,
      log.periodNote || '',
      log.failed && log.failed.length ? `有 ${log.failed.length} 列没点动：${log.failed.slice(0, 3).join('、')}` : '',
      log.toast || '没看到导出提示 —— 到罗盘右上角「下载中心」确认一下',
    ].filter(Boolean);

    return h('div', { class: 'card', style: 'margin-top:10px' }, [
      h('div', { class: 'row' }, [
        h('span', { class: 'badge badge-primary', text: '已提交导出' }),
        h('span', { class: 'muted', style: 'font-size:11px', text: '罗盘生成文件要几秒，稍等再去下载' }),
      ]),
      h('div', { style: 'margin-top:6px' }, lines.map(text => h('div', { class: 'setting-desc', text }))),
      columns.missing && columns.missing.length
        ? h('div', { class: 'setting-desc', style: 'margin-top:4px', text: `预设里有 ${columns.missing.length} 列页面上没有：${columns.missing.slice(0, 4).join('、')}` })
        : null,
      log.logs && log.logs.length ? logDetail(log.logs) : null,
    ]);
  }

  function logDetail(lines) {
    return h('details', { style: 'margin-top:8px' }, [
      h('summary', { class: 'setting-desc', style: 'cursor:pointer', text: `操作记录（${lines.length} 条）` }),
      h('div', { class: 'mono muted', style: 'font-size:10px;line-height:1.6;margin-top:4px;white-space:pre-wrap' },
        lines.join('\n')),
    ]);
  }

  function stepExport() {
    const busy = state.exportBusy;
    return h('div', {}, [
      pageCard(),
      h('div', { class: 'row', style: 'gap:6px;margin-top:10px' }, [
        h('button', {
          class: 'btn btn-sm btn-primary',
          disabled: busy ? true : undefined,
          onclick: () => doExport(),
        }, [busy ? '正在操作页面…' : '按预设导出']),
        h('button', {
          class: 'btn btn-sm',
          disabled: busy ? true : undefined,
          onclick: () => readColumns(),
        }, ['读取页面可选列']),
      ]),
      h('div', { class: 'setting-desc', style: 'margin-top:6px', text: '导出会在你打开的罗盘页面上点「导出明细」→ 勾列 → 点确定，全程约 5~10 秒。' }),

      columnList(),
      exportSettings(),
      exportLogCard(),

      h('div', { style: 'margin-top:12px' }, [
        statusLine(state.status ? state.status.text : '', state.status ? state.status.tone : ''),
      ]),

      h('div', { class: 'row row-between', style: 'margin-top:12px' }, [
        h('div', { class: 'muted', style: 'font-size:11px', text: '导出完成后到罗盘「下载中心」取文件' }),
        h('button', {
          class: 'btn btn-sm',
          onclick: () => { state.step = 1; draw(); },
        }, ['下一步：导入表格']),
      ]),
    ]);
  }

  /* ================= 第二步：导入 ================= */

  async function loadFile(file) {
    if (!file) return;
    if (!/\.xlsx$/i.test(file.name)) {
      state.status = { text: '只支持 .xlsx。如果是 .xls，先在 Excel 里另存为 .xlsx。', tone: 'error' };
      draw();
      return;
    }
    state.status = { text: `正在读取 ${file.name}…`, tone: '' };
    draw();
    try {
      const workbook = await parseWorkbook(file);
      const picked = pickSheet(workbook);
      if (!picked || picked.score < 3) throw new Error('没在文件里认出商品明细表头（缺「商品编码」等列）');
      state.table = picked.rows;
      state.fileName = file.name;
      state.loadedAt = Date.now();
      recompute(state);
      if (!state.result) throw new Error(state.status ? state.status.text : '这份表解析不出商品');
      await write(KEYS.diagnoseTable, { fileName: state.fileName, at: state.loadedAt, rows: state.table });
      state.step = 2;
    } catch (error) {
      state.status = { text: `读取失败：${error.message}`, tone: 'error' };
    }
    draw();
  }

  function stepImport() {
    const fileInput = h('input', {
      type: 'file', accept: '.xlsx', style: 'display:none',
      onchange: event => loadFile(event.target.files && event.target.files[0]),
    });
    const pick = () => {
      try { fileInput.value = ''; } catch { /* 忽略 */ }
      fileInput.click();
    };
    const zone = h('div', {
      class: 'dropzone', role: 'button', tabindex: '0',
      onclick: () => pick(),
      onkeydown: event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(); }
      },
      ondragover: event => {
        event.preventDefault();
        zone.style.borderColor = 'var(--c-primary)';
        zone.style.background = 'var(--c-primary-soft)';
      },
      ondragleave: () => { zone.style.borderColor = ''; zone.style.background = ''; },
      ondrop: event => {
        event.preventDefault();
        zone.style.borderColor = '';
        zone.style.background = '';
        loadFile(event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0]);
      },
    }, [
      h('span', { class: 'dropzone-icon', html: icon('upload', 'i-lg') }),
      h('div', { class: 'dropzone-title', text: '拖入电商罗盘 › 商品 的导出明细（.xlsx）' }),
      h('div', { class: 'dropzone-hint', text: '文件只在本机读取，不上传。用第一步导出的那份就行，列已经按预设配好。' }),
      fileInput,
    ]);

    const loaded = state.result
      ? h('div', { class: 'card', style: 'margin-top:12px' }, [
        h('div', { class: 'row row-between' }, [
          h('div', {}, [
            h('div', { class: 'list-item-title', text: state.fileName || '已导入的表格' }),
            h('div', { class: 'list-item-sub', text: `${state.result.summary.total} 条商品 · 读取于 ${new Date(state.loadedAt).toLocaleString('zh-CN')}` }),
          ]),
          h('button', { class: 'btn btn-sm', onclick: () => { state.step = 2; draw(); } }, ['看结果']),
        ]),
      ])
      : null;

    return h('div', {}, [
      zone,
      loaded,
      h('div', { style: 'margin-top:16px' }, [
        sectionTitle('筛选预设', '这几项会一直记住，拖进来就按这套筛'),
        presetEditor(),
      ]),
      h('div', { style: 'margin-top:12px' }, [
        statusLine(state.status ? state.status.text : '', state.status ? state.status.tone : ''),
      ]),
      h('div', { class: 'row row-between', style: 'margin-top:12px' }, [
        h('button', { class: 'btn btn-sm btn-ghost', onclick: () => { state.step = 0; draw(); } }, ['返回：罗盘导出']),
        state.result ? h('button', { class: 'btn btn-sm', onclick: () => { state.step = 2; draw(); } }, ['下一步：看结果']) : null,
      ]),
    ]);
  }

  /* ---------- 预设（体检筛选） ---------- */

  async function savePreset() {
    await write(KEYS.diagnosePreset, state.preset);
  }

  function applyPreset(patch) {
    state.preset = D.normalizePreset({ ...state.preset, ...patch });
    savePreset();
    if (state.table) {
      recompute(state);
      draw();
    }
  }

  function presetEditor() {
    const days = h('input', {
      class: 'input', type: 'number', min: '0', step: '1', value: String(state.preset.minAgeDays),
      title: '只处理上架满这么多天的链接；0 = 不限',
      onchange: event => applyPreset({ minAgeDays: event.target.value }),
    });
    const low = h('input', {
      class: 'input', type: 'number', min: '1', step: '1', value: String(state.preset.lowExposure),
      title: '30 天曝光低于这个数，视为没被推过',
      onchange: event => applyPreset({ lowExposure: event.target.value }),
    });
    const words = h('input', {
      class: 'input', type: 'text', value: state.preset.excludeWords.join('，'),
      placeholder: '逗号分隔，名称含这些词就不看',
      onchange: event => applyPreset({ excludeWords: event.target.value }),
    });
    const template = h('select', {
      class: 'input',
      onchange: event => applyPreset({ template: event.target.value }),
    }, Object.entries(D.TEMPLATES).map(([key, item]) =>
      h('option', { value: key, selected: state.preset.template === key ? true : undefined, text: item.label })));
    const prefix = h('input', {
      class: 'input', type: 'text', value: state.preset.prefix,
      title: '导出文件名前缀，最终形如 20261127_商品体检_91在售_19待处理.csv',
      onchange: event => applyPreset({ prefix: event.target.value }),
    });

    return h('div', {}, [
      h('div', { class: 'form-row' }, [h('span', { class: 'form-label', text: '上架 ≥ 天' }), days,
        h('span', { class: 'muted', style: 'font-size:11px', text: '0=不限' })]),
      h('div', { class: 'form-row' }, [h('span', { class: 'form-label', text: '曝光低线' }), low,
        h('span', { class: 'muted', style: 'font-size:11px', text: '低于它算没被推过' })]),
      h('div', { class: 'form-row' }, [h('span', { class: 'form-label', text: '排除词' }), words]),
      h('div', { class: 'form-row' }, [h('span', { class: 'form-label', text: '导出列' }), template]),
      h('div', { class: 'form-row' }, [h('span', { class: 'form-label', text: '文件名' }), prefix]),
      h('div', { class: 'setting-desc', style: 'margin-top:6px', text: '预设会自动保存，下次拖入表格直接按这套筛。' }),
    ]);
  }

  /* ================= 第三步：结果 ================= */

  function group(title, tag, records, tone) {
    if (!records.length) return null;
    return h('div', { class: 'card', style: 'margin-top:10px' }, [
      h('div', { class: 'row row-between' }, [
        h('div', { class: 'row' }, [
          h('span', { class: `badge ${tone}`.trim(), text: tag }),
          h('span', { class: 'muted', style: 'font-size:11px', text: `${records.length} 条` }),
        ]),
      ]),
      h('div', {}, records.map(item => rowOf(item))),
    ]);
  }

  function rowOf(item) {
    const box = h('input', {
      type: 'checkbox',
      checked: state.checked.has(item.id) ? true : undefined,
      style: 'margin-top:2px',
      onchange: event => {
        if (event.target.checked) state.checked.add(item.id);
        else state.checked.delete(item.id);
        updateFoot();
      },
    });
    const data = [
      `曝光 ${Math.round(item.exposure)}`,
      `点击 ${Math.round(item.clicks)}`,
      `订单 ${Math.round(item.orders)}`,
      item.amount ? `¥${item.amount.toFixed(0)}` : '¥0',
      item.age === null ? '上架未知' : `${item.age} 天前上架`,
    ].join(' · ');

    return h('div', { style: 'display:flex;gap:8px;padding:8px 0;border-top:1px solid var(--c-border)' }, [
      box,
      h('div', { style: 'flex:1;min-width:0' }, [
        h('div', { class: 'list-item-title', style: 'font-size:12px;line-height:1.4', text: item.name || '（无名称）' }),
        h('div', { class: 'list-item-sub', text: data }),
        h('div', { class: 'setting-desc', style: 'margin-top:2px;font-size:11px', text: item.tag + '：' + item.watch }),
        h('div', { class: 'mono muted', style: 'font-size:10px;margin-top:2px' }, [item.id]),
      ]),
    ]);
  }

  /** 各标签的条数：一眼看出「待判断」里哪一类最多，不用一行行数 */
  function tagLine(records) {
    const order = ['30天零曝光', '曝光极低·零成交', '有量零成交', '低效出单', '缺量零成交', '小曝光能出单'];
    const counts = new Map();
    for (const item of records) counts.set(item.tag, (counts.get(item.tag) || 0) + 1);
    const pills = order
      .filter(tag => counts.has(tag))
      .map(tag => h('span', { class: 'badge', style: 'font-size:10px', text: `${tag} ${counts.get(tag)}` }));
    if (pills.length < 2) return null;
    return h('div', { class: 'row', style: 'flex-wrap:wrap;gap:4px;margin-top:8px' }, pills);
  }

  function selectedRecords() {
    if (!state.result) return [];
    return state.result.records.filter(item => state.checked.has(item.id));
  }

  const footCount = h('span', { class: 'muted', style: 'font-size:11px' });

  function updateFoot() {
    footCount.textContent = `已选 ${state.checked.size} 条`;
  }

  async function exportCsv() {
    const rows = selectedRecords();
    if (!rows.length) {
      state.status = { text: '还没勾选任何商品', tone: 'warn' };
      draw();
      return;
    }
    const matrix = D.toMatrix(rows, state.preset.template);
    const name = D.suggestFileName(state.preset, { total: state.result.summary.total, picked: rows.length }, new Date());
    downloadText(name, D.toCsv(matrix));
    state.status = { text: `已导出 ${rows.length} 条：${name}`, tone: 'ok' };
    draw();
  }

  async function copyRows() {
    const rows = selectedRecords();
    if (!rows.length) {
      state.status = { text: '还没勾选任何商品', tone: 'warn' };
      draw();
      return;
    }
    await navigator.clipboard.writeText(D.toTsv(D.toMatrix(rows, state.preset.template)))
      .then(() => { state.status = { text: `已复制 ${rows.length} 条，可直接粘进表格`, tone: 'ok' }; })
      .catch(() => { state.status = { text: '复制失败，换个方式：直接导出 CSV', tone: 'error' }; });
    draw();
  }

  async function handoff() {
    const rows = selectedRecords();
    if (!rows.length) {
      state.status = { text: '还没勾选任何商品', tone: 'warn' };
      draw();
      return;
    }
    // 旧链上新恢复时，只要上一轮的 run 里还有结果就停在第 3 步，
    // 交接过去的 ID 会「看不见」——所以先清掉上一轮快照（历史记录仍在任务中心）。
    const previous = await read(KEYS.similarRun, null);
    if (previous && previous.running) {
      state.status = { text: '旧链上新还有一批在跑，先把它停下再交接', tone: 'warn' };
      draw();
      return;
    }
    await write(KEYS.similarIds, rows.map(item => item.id));
    await write(KEYS.similarRun, null);
    await write(KEYS.similarProgress, null);
    // 旧链上新把状态缓存在模块里，不重置会读到上一次进去时的数据
    resetSimilarPublish();
    ctx.navigate(`#/feature/${encodeURIComponent(HOMEPAGE)}`);
  }

  function stepResult() {
    if (!state.result) {
      return h('div', { class: 'card' }, [
        h('div', { class: 'setting-desc', text: '还没有数据。回到第二步拖入罗盘导出的表格。' }),
        h('div', { style: 'margin-top:8px' }, [
          h('button', { class: 'btn btn-sm', onclick: () => { state.step = 1; draw(); } }, ['去导入']),
        ]),
      ]);
    }
    const { records, summary, thresholds } = state.result;
    const deal = records.filter(item => item.verdict === '确定处理');
    const judge = records.filter(item => item.verdict === '待判断');
    const normal = records.filter(item => item.verdict === '正常');

    updateFoot();

    const skipped = summary.skippedAge + summary.skippedWord;
    const notes = [];
    if (skipped) {
      notes.push(`按预设跳过了 ${summary.skippedAge} 条未满 ${state.preset.minAgeDays} 天的、${summary.skippedWord} 条命中排除词的。`);
    }
    if (summary.deal > 0) {
      notes.push(summary.dealExposureShare >= 0.05
        ? `「确定处理」这 ${summary.deal} 条占掉全店 ${(summary.dealExposureShare * 100).toFixed(1)}% 的曝光，却没有成交。`
        : `「确定处理」这 ${summary.deal} 条加起来只有 ${Math.round(summary.dealExposure)} 次曝光（占全店 ${(summary.dealExposureShare * 100).toFixed(2)}%），等于没上架。`);
    }
    if (summary.skippedNoDate) {
      notes.push(`${summary.skippedNoDate} 条读不出上架时间，未参与上架过滤。`);
    }
    if (state.missing && state.missing.length) {
      notes.push(`表里缺这些列，已自动降级计算：${state.missing.join('、')}。回第一步可以补上。`);
    }

    return h('div', {}, [
      h('div', { class: 'stat-row' }, [
        h('div', { class: 'stat' }, [
          h('div', { class: 'stat-value', text: String(summary.deal) }),
          h('div', { class: 'stat-label', text: '确定处理' }),
        ]),
        h('div', { class: 'stat' }, [
          h('div', { class: 'stat-value', text: String(summary.judge) }),
          h('div', { class: 'stat-label', text: '待你判断' }),
        ]),
        h('div', { class: 'stat' }, [
          h('div', { class: 'stat-value', text: String(summary.normal) }),
          h('div', { class: 'stat-label', text: '正常' }),
        ]),
        h('div', { class: 'stat' }, [
          h('div', { class: 'stat-value', text: String(summary.total) }),
          h('div', { class: 'stat-label', text: '在售' }),
        ]),
      ]),

      tagLine(records),

      notes.length
        ? h('div', { class: 'notice', style: 'margin-top:10px' }, [
          h('span', { html: icon('info') }),
          h('div', {}, notes.map(text => h('div', { text }))),
        ])
        : null,

      h('div', { class: 'row row-between', style: 'margin-top:12px' }, [
        h('div', { class: 'row', style: 'gap:6px' }, [
          h('button', {
            class: 'btn btn-sm btn-ghost', text: '全选确定处理',
            onclick: () => { state.checked = new Set(D.idsForHandoff(records)); draw(); },
          }),
          h('button', {
            class: 'btn btn-sm btn-ghost', text: '清空',
            onclick: () => { state.checked = new Set(); draw(); },
          }),
          h('button', {
            class: 'btn btn-sm btn-ghost',
            text: state.showNormal ? '隐藏正常' : `显示正常 ${normal.length}`,
            onclick: () => { state.showNormal = !state.showNormal; draw(); },
          }),
        ]),
        h('span', { class: 'muted', style: 'font-size:11px', text: `曝光中位 ${Math.round(thresholds.medExposure)}` }),
      ]),

      group('确定处理', '确定处理', deal, 'badge-primary'),
      group('待判断', '待判断', judge, ''),
      state.showNormal ? group('正常', '正常', normal, '') : null,

      h('div', { class: 'card', style: 'margin-top:12px' }, [
        h('div', { class: 'setting-title', text: '导出与交接' }),
        h('div', { class: 'setting-desc', style: 'margin-top:4px', text: '文件名固定成「日期_前缀_在售数_待处理数」，方便你回头找。' }),
        h('div', { class: 'row', style: 'gap:6px;margin-top:10px' }, [
          h('button', { class: 'btn btn-sm btn-primary', onclick: () => exportCsv() }, ['导出 CSV']),
          h('button', { class: 'btn btn-sm', onclick: () => copyRows() }, ['复制']),
          h('button', { class: 'btn btn-sm', onclick: () => handoff() }, ['加入旧链上新']),
        ]),
        h('div', { style: 'margin-top:6px' }, [footCount]),
      ]),

      h('div', { style: 'margin-top:14px' }, [
        sectionTitle('筛选预设', '改完立刻重算'),
        presetEditor(),
      ]),

      h('div', { style: 'margin-top:12px' }, [
        statusLine(state.status ? state.status.text : '', state.status ? state.status.tone : ''),
      ]),

      h('div', { class: 'row row-between', style: 'margin-top:10px' }, [
        h('button', { class: 'btn btn-sm btn-ghost', onclick: () => { state.step = 1; draw(); } }, ['换一份表格']),
        h('button', { class: 'btn btn-sm btn-ghost', onclick: () => { state.step = 0; draw(); } }, ['回罗盘导出']),
      ]),
    ]);
  }

  draw();
  return root;
}

/** 供离线测试清理模块缓存 */
export function resetCache() {
  cache = null;
}
