/*
 * 商品体检（抖店 · 电商罗盘）—— 侧边栏视图。
 *
 * 三步：
 *   ① 罗盘导出：按预设把「罗盘 › 商品」导出弹窗里的列勾好，一键导出（compass.js 在页面上跑）
 *   ② 拖入导出的表，按点击人数和成交订单数分成四类
 *   ③ 看结果、勾选、导出或交接给旧链上新
 *
 * 第三步还可以和「抖店 › 商品管理」的名单对一遍（roster.js 在页面上跑）：
 * 名单有、报表没有的补成「无数据链接」；报表有、名单没有的标出来，一键剔除。
 * 报表在本机分析，名单也只存在本机。
 */

import { h, clear } from '../../shared/dom.js';
import { icon } from '../../shared/icons.js';
import { KEYS, read, write, writeMany } from '../../shared/storage.js';
import { parseWorkbook } from '../../shared/excel.js';
import { downloadText } from '../../shared/download.js';
import { stepper, sectionTitle, statusLine, setStatus, wizardFoot } from './wizard.js';
import { resetCache as resetSimilarPublish } from './feature-similar-publish.js';
import { ensureScript } from '../../../core/page-bridge.js';
import { activeTab, toTab, MSG } from '../../../core/message-bus.js';
import * as D from '../../shared/diagnose.js';
import * as CE from '../../shared/compass-export.js';

const FALLBACK_STEPS = [
  { title: '罗盘导出', hint: '按预设勾好导出列' },
  { title: '导入与筛选', hint: '拖入罗盘导出，按预设筛一遍' },
  { title: '结果与交接', hint: '核对名单、勾选要重做的链接' },
];
const HOMEPAGE = 'douyin.similar-publish';
const COMPASS_HOST = /^https?:\/\/compass\.jinritemai\.com\//i;
const ROSTER_PAGE = /\/ffa\/g\/list|\/product\//i;

let cache = null;
let repaint = null;

function blankState() {
  return {
    step: 0,

    /* 罗盘导出 */
    exportPreset: CE.normalizePreset(CE.DEFAULT_PRESET),
    presets: [],           // 多套命名预设：{id,name,columns,period,strict,savedAt}
    presetName: '',        // 「保存为预设」输入框里的名字
    selectedPreset: '',    // 当前选中的已存预设 id
    columnsOpen: false,
    probe: null,
    exportBusy: '',        // probe / export / import
    exportLog: null,
    page: undefined,       // undefined=还没检测；null=没找到罗盘页

    /* 体检 */
    fileName: '',
    loadedAt: 0,
    table: null,           // 导出的原始二维数组，改预设时重算，不用再读一次文件
    // 走一遍 normalize：预设里的排除词是数组，默认值里是空字符串，界面直接 join
    preset: D.normalizePreset(D.DEFAULT_PRESET),
    result: null,
    checked: new Set(),
    collapsedGroups: new Set(Object.keys(D.GROUP_LABELS)),
    // 商品管理名单：rows 是抓到的 {id,name,listedAt}，applied 表示已经和报表对过
    roster: { rows: [], total: 0, page: 0, at: 0, applied: false, hasNext: false },
    rosterBusy: '',        // '' / page / all
    rosterLog: [],
    excluded: new Set(),   // 已剔除的「名单里没有」的 ID
    searchRequest: 0,
    status: null,
  };
}

async function restore() {
  const state = blankState();
  const compass = await read(KEYS.compassPreset, null);
  if (compass) state.exportPreset = CE.normalizePreset(compass);
  const presets = await read(KEYS.compassPresets, null);
  if (Array.isArray(presets)) {
    state.presets = presets.filter(item => item && item.id && item.name)
      .map(item => {
        const { columns, period, strict } = CE.normalizePreset(item);
        return { ...item, columns, period, strict };
      });
    const current = state.presets.find(item => item.period === state.exportPreset.period
      && item.strict === state.exportPreset.strict
      && JSON.stringify(item.columns) === JSON.stringify(state.exportPreset.columns));
    if (current) {
      state.selectedPreset = current.id;
      state.presetName = current.name;
    }
  }
  const data = await read(KEYS.diagnosePreset, null);
  if (data) state.preset = D.normalizePreset(data);
  const savedRoster = await read(KEYS.diagnoseRoster, null);
  if (savedRoster && Array.isArray(savedRoster.rows)) {
    state.roster = {
      rows: savedRoster.rows.filter(item => item && /^\d{6,}$/.test(String(item.id || ''))),
      total: Number(savedRoster.total) || 0,
      page: Number(savedRoster.page) || 0,
      at: Number(savedRoster.at) || 0,
      applied: Boolean(savedRoster.applied),
      hasNext: Boolean(savedRoster.hasNext),
    };
    state.excluded = new Set(Array.isArray(savedRoster.excluded) ? savedRoster.excluded.map(String) : []);
  }
  const saved = await read(KEYS.diagnoseTable, null);
  if (saved && Array.isArray(saved.rows) && saved.rows.length) {
    state.table = saved.rows;
    state.fileName = saved.fileName || '';
    state.loadedAt = Number(saved.at || 0);
    recompute(state);
    state.step = state.result ? 2 : 1;
  }
  return state;
}

/* ---------------- 页面（罗盘） ---------------- */

async function findCompassTab() {
  const current = await activeTab();
  const active = current && COMPASS_HOST.test(String(current.url || '')) ? current : null;
  if (active && isProductList(active)) return active;
  const list = await chrome.tabs.query({ url: ['https://compass.jinritemai.com/*'] });
  const tabs = (list || []).filter(tab => tab && tab.id);
  return tabs.find(tab => isProductList(tab) && tab.windowId === current?.windowId)
    || tabs.find(isProductList) || (active && isCommodityPage(active) ? active : null)
    || tabs.find(isCommodityPage) || active || tabs[0] || null;
}

function isProductList(tab) {
  return /\/(?:commodity\/list|product[-_/]list)(?:[/?#]|$)/i.test(tab.url || '')
    || /商品列表/.test(tab.title || '');
}

/** 旧版商品分析也有独立的导出弹窗。 */
function isCommodityPage(tab) {
  return isProductList(tab) || /\/commodity(?:[/?#]|$)/i.test(tab.url || '') || /商品分析/.test(tab.title || '');
}

async function connectCompass() {
  const tab = await findCompassTab();
  if (!tab) throw new Error('没找到电商罗盘标签页，请先打开「电商罗盘 › 商品」');
  await ensureScript(tab.id, { ping: MSG.COMPASS_PING, file: 'compass.js' });
  return tab;
}

/* ---------------- 页面（商品管理） ---------------- */

function isRosterPage(tab) {
  const url = String(tab && tab.url || '');
  if (!/^https?:\/\/[^/]*jinritemai\.com\//i.test(url) || COMPASS_HOST.test(url)) return false;
  return ROSTER_PAGE.test(url) || /商品管理|商品列表/.test(tab.title || '');
}

async function findRosterTab() {
  const current = await activeTab();
  if (isRosterPage(current)) return current;
  const list = await chrome.tabs.query({ url: ['https://*.jinritemai.com/*'] });
  const tabs = (list || []).filter(tab => tab && tab.id && !COMPASS_HOST.test(String(tab.url || '')));
  return tabs.find(isRosterPage)
    || tabs.find(tab => /fxg\.jinritemai\.com/i.test(String(tab.url || '')))
    || null;
}

async function connectRoster() {
  const tab = await findRosterTab();
  if (!tab) throw new Error('没找到商品管理页，先在抖店后台打开「商品 › 商品管理」');
  await ensureScript(tab.id, { ping: MSG.ROSTER_PING, file: 'roster.js' });
  return tab;
}

/* ---------------- 计算 ---------------- */

function recompute(state) {
  if (!Array.isArray(state.table) || !state.table.length) {
    state.result = null;
    return;
  }
  // 传进来的可能是只带 table 的临时对象（比如刚拖进来的新表），这两项缺了也要能算
  const roster = state.roster || { rows: [], applied: false };
  const excluded = state.excluded || new Set();
  try {
    const built = D.buildRecords(state.table);
    const today = new Date();
    const result = D.diagnose(built.records, state.preset, today);

    // 和商品管理名单对一遍：筛掉上架不满门槛的，才算真正的「没数据」
    if (roster.applied && roster.rows.length) {
      const rec = D.reconcile({
        records: result.records,
        rawRecords: built.records,
        roster: roster.rows,
        settings: state.preset,
        today,
      });
      D.mergeAbsent(result, rec.absent, today);
      rec.added = result.summary.absent || 0;

      // 已剔除的「名单里没有」的链接不再回到结果里
      const removed = rec.deleted.filter(item => excluded.has(item.id));
      if (removed.length) {
        D.dropIds(result, new Set(removed.map(item => item.id)));
        rec.removed = removed;
        rec.deleted = rec.deleted.filter(item => !excluded.has(item.id));
      }
      rec.deletedIds = new Set(rec.deleted.map(item => item.id));
      result.reconcile = rec;
    }

    state.result = result;
    state.missing = built.missing;
    state.checked = new Set(state.result.records.filter(item => state.checked?.has(item.id)).map(item => item.id));
    state.status = null;
  } catch (error) {
    state.result = null;
    state.status = { text: error.message, tone: 'error' };
  }
}

/** 优先使用具备分类所需三列的明细表，再按表头匹配数择优。 */
function pickSheet(workbook) {
  let best = null;
  for (const sheet of workbook) {
    const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
    if (!rows.length) continue;
    const header = D.detectHeader(rows);
    const columns = D.pickColumns(rows[header.index]);
    const usable = columns.id >= 0 && columns.clicks >= 0 && columns.orders >= 0;
    if (!best || (usable && !best.usable) || (usable === best.usable && header.score > best.score)) {
      best = { usable, score: header.score, rows };
    }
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
    if (repaint && repaint !== draw) return repaint();
    clear(stepsBox);
    stepsBox.append(stepper({
      steps,
      current: state.step,
      locked: Boolean(state.exportBusy),
      onJump: index => {
        if (index === 2 && !state.result) return;
        state.step = index;
        draw();
      },
    }));
    clear(body);
    if (state.step === 0) body.append(stepExport());
    else if (state.step === 1) body.append(stepImport());
    else body.append(stepResult());
  }

  async function detectPage() {
    const tab = await findCompassTab().catch(() => null);
    if (repaint !== draw) return;
    state.page = tab ? { ok: isCommodityPage(tab), title: tab.title || '' } : null;
    if (state.step === 0) draw();
  }

  /* ================= 第一步：罗盘导出 ================= */

  async function saveExportPreset() {
    await write(KEYS.compassPreset, state.exportPreset);
  }

  function patchExport(patch, presetId = '') {
    state.exportPreset = CE.normalizePreset({ ...state.exportPreset, ...patch });
    state.selectedPreset = presetId;
    state.exportLog = null;
    state.status = null;
    saveExportPreset();
    draw();
  }

  /* ================= 多套命名预设 ================= */

  async function savePresetList() {
    await write(KEYS.compassPresets, state.presets);
  }

  function newPresetId() {
    return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  }

  /** 把当前勾选清单 + 周期 + 严格模式存成一套命名预设（同名覆盖） */
  async function saveCurrentAsPreset() {
    const name = (state.presetName || '').trim();
    if (!name) {
      state.status = { text: '先给这套预设起个名字，再点「保存」', tone: 'warn' };
      draw();
      return;
    }
    const exists = state.presets.find(item => item.name === name);
    const entry = {
      id: exists ? exists.id : newPresetId(),
      name: name.slice(0, 16),
      columns: state.exportPreset.columns.slice(),
      period: state.exportPreset.period,
      strict: state.exportPreset.strict,
      savedAt: Date.now(),
    };
    state.presets = exists
      ? state.presets.map(item => (item.id === exists.id ? entry : item))
      : [...state.presets, entry];
    state.selectedPreset = entry.id;
    state.presetName = entry.name;
    await savePresetList();
    state.status = { text: `已保存预设「${entry.name}」（${entry.columns.length} 列）`, tone: 'ok' };
    draw();
  }

  function applyExportPreset(id) {
    const preset = state.presets.find(item => item.id === id);
    if (!preset) return;
    state.presetName = preset.name;
    patchExport({ columns: preset.columns, period: preset.period, strict: preset.strict }, id);
  }

  async function removePreset(id) {
    const preset = state.presets.find(item => item.id === id);
    if (!preset) return;
    state.presets = state.presets.filter(item => item.id !== id);
    state.selectedPreset = '';
    state.presetName = '';
    await savePresetList();
    state.status = { text: `已删除预设「${preset.name}」`, tone: '' };
    draw();
  }

  /* ================= 探测器 ================= */

  async function doProbe() {
    if (state.exportBusy) return;
    state.exportBusy = 'probe';
    state.status = { text: '正在从罗盘重新读取可选列…', tone: '' };
    draw();
    try {
      const tab = await connectCompass();
      const result = await toTab(tab.id, { type: MSG.COMPASS_PROBE }, 60000);
      state.probe = result;
      if (!result || !result.ok) throw new Error((result && result.error) || '页面没有返回结果');
      // 旧版罗盘在「导出明细」弹窗内选列，只有按需重读时才打开它。
      if (!result.columnsLike && !isCommodityPage(tab)) throw new Error('请打开罗盘商品列表后重新探测');
      const scan = result.columnsLike ? result : await toTab(tab.id, { type: MSG.COMPASS_SCAN }, 60000);
      const available = (scan?.items || []).map(item => item.label).filter(label => !CE.isAllLabel(label));
      if (!scan?.ok || !available.length) throw new Error(scan?.error || '未读到商品明细的可选列');
      const periods = scan.periods?.length ? scan.periods : result.periods;
      state.exportPreset = CE.normalizePreset({ ...state.exportPreset, available, periods, checkedAt: Date.now() });
      await saveExportPreset();
      state.status = { text: `已从罗盘更新 ${available.length} 个可选列。`, tone: 'ok' };
    } catch (error) {
      state.status = { text: `探测失败：${error.message}`, tone: 'error' };
    }
    state.exportBusy = '';
    draw();
  }

  /** 保留预设中的旧列名，改版后可以在这里取消已经下线的列。 */
  function columnSource() {
    const { available, columns, checkedAt } = state.exportPreset;
    const pool = checkedAt && available.length ? available : [...new Set([...CE.DEFAULT_AVAILABLE, ...available])];
    const extra = columns.filter(label => !CE.pickMatch(label, pool));
    return [...pool, ...extra];
  }

  function toggleColumn(label, on, pool) {
    const list = state.exportPreset.columns.filter(name => CE.pickMatch(name, pool) !== label);
    if (on) list.push(label);
    patchExport({ columns: list });
  }

  function pageCard() {
    const page = state.page;
    const text = page?.ok ? (page.title || '电商罗盘 › 商品')
      : page === undefined ? '正在查找罗盘商品页…' : '请打开「电商罗盘 › 商品」列表';
    return h('div', { class: 'row row-between' }, [
      h('span', { class: 'muted truncate', title: text, text }),
      h('button', {
        class: 'btn btn-sm btn-ghost',
        title: '罗盘改版后，重新读取可选列',
        disabled: Boolean(state.exportBusy),
        onclick: () => doProbe(),
      }, [h('span', { html: icon('refresh', 'i-sm') }), state.exportBusy === 'probe' ? '正在探测…' : '重新探测']),
    ]);
  }

  async function doExport() {
    if (state.exportBusy) return;
    const { columns, period, strict } = state.exportPreset;
    state.exportBusy = 'export';
    state.exportLog = null;
    state.status = { text: '正在罗盘应用统计周期、设置列并提交导出…', tone: '' };
    draw();
    try {
      const tab = await connectCompass();
      const result = await toTab(tab.id, {
        type: MSG.COMPASS_EXPORT, preset: { columns, period, strict }, checkPage: !isCommodityPage(tab),
      }, 150000);
      state.exportLog = result;
      if (result?.ok && result.downloaded) {
        const scope = period || '页面当前周期';
        const receipt = result.toast?.startsWith('浏览器') ? result.toast : '罗盘已提交导出';
        state.status = { text: `${receipt}（${scope}）。取回 .xlsx 后拖入下方即可分析。`, tone: 'ok' };
        state.step = 1;
      } else {
        state.status = { text: result?.error || '未确认罗盘已提交导出，请查看下载中心。', tone: 'error' };
      }
    } catch (error) {
      state.status = { text: `导出失败：${error.message}`, tone: 'error' };
    } finally {
      state.exportBusy = '';
      draw();
    }
  }

  function columnList() {
    const pool = columnSource();
    const essential = CE.ESSENTIAL.map(item => CE.pickMatch(item.label, pool)).filter(Boolean);
    const wanted = new Set([...essential, ...state.exportPreset.columns.map(label => CE.pickMatch(label, pool))].filter(Boolean));
    const lines = pool.map(label => {
      const required = essential.includes(label);
      return h('label', { style: 'display:flex;gap:8px;align-items:center;padding:4px 0' }, [
        h('input', {
          type: 'checkbox', checked: wanted.has(label), disabled: required,
          onchange: event => toggleColumn(label, event.target.checked, pool),
        }),
        h('span', { style: 'flex:1;font-size:12px', text: label }),
        required ? h('span', { class: 'badge', text: '必需' }) : null,
      ]);
    });
    return h('details', {
      class: 'card', style: 'margin-top:10px', open: state.columnsOpen,
      ontoggle: event => {
        if (event.currentTarget.isConnected) state.columnsOpen = event.currentTarget.open;
      },
    }, [
      h('summary', { class: 'setting-title', style: 'cursor:pointer', text: `导出列设置（已选 ${wanted.size} 列）` }),
      h('div', { class: 'row', style: 'gap:4px;margin:8px 0' }, [
        h('button', { class: 'btn btn-sm btn-ghost', text: '全选', onclick: () => patchExport({ columns: pool }) }),
        h('button', { class: 'btn btn-sm btn-ghost', text: '只留必需', onclick: () => patchExport({ columns: CE.ESSENTIAL.map(item => item.label) }) }),
        h('button', { class: 'btn btn-sm btn-ghost', text: '恢复推荐', onclick: () => patchExport({ columns: CE.DEFAULT_COLUMNS }) }),
      ]),
      h('div', { style: 'max-height:240px;overflow:auto' }, lines),
    ]);
  }

  function exportSettings() {
    const { period, periods } = state.exportPreset;
    const options = periods.length
      ? [CE.PERIODS[0], ...periods.map(value => ({ value, label: value }))]
      : CE.PERIODS.slice();
    if (period && !options.some(item => item.value === period)) options.push({ value: period, label: period });
    const select = h('select', {
      class: 'input', 'aria-label': '统计周期',
      onchange: event => patchExport({ period: event.target.value }),
    }, options.map(item => h('option', {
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
      h('label', { style: 'display:flex;gap:8px;align-items:flex-start;margin-top:8px;cursor:pointer' }, [
        strict,
        h('span', { style: 'font-size:12px;line-height:1.4', text: '严格按预设导出（取消清单外的可选列）' }),
      ]),
    ]);
  }

  function exportLogCard() {
    const lines = state.exportLog?.logs;
    if (!lines?.length) return null;
    return h('details', { style: 'margin-top:8px' }, [
      h('summary', { class: 'setting-desc', style: 'cursor:pointer', text: '查看本次罗盘操作记录' }),
      h('div', { class: 'mono muted', style: 'font-size:11px;white-space:pre-wrap', text: lines.join('\n') }),
    ]);
  }

  function presetCard() {
    const select = h('select', {
      class: 'input', 'aria-label': '导出预设',
      onchange: event => {
        const id = event.target.value;
        if (id) applyExportPreset(id);
        else {
          state.selectedPreset = '';
          state.presetName = '';
          draw();
        }
      },
    }, [
      h('option', {
        value: '',
        text: '当前设置',
      }),
      ...state.presets.map(item => h('option', {
        value: item.id,
        selected: state.selectedPreset === item.id ? true : undefined,
        text: `${item.name}（${item.columns.length} 列${item.period ? ` · ${item.period}` : ''}）`,
      })),
    ]);

    const nameInput = h('input', {
      class: 'input',
      type: 'text',
      maxlength: '16',
      placeholder: '起个名字，如「日常 12 列」',
      value: state.presetName || undefined,
      oninput: event => { state.presetName = event.target.value; },
    });

    const selected = state.presets.find(item => item.id === state.selectedPreset);

    return h('div', { class: 'card', style: 'margin-top:10px' }, [
      h('div', { class: 'row row-between' }, [
        h('div', { class: 'setting-title', text: `预设组合（${state.presets.length}）` }),
        selected
          ? h('button', { class: 'btn btn-sm btn-ghost', text: '删除这套', onclick: () => removePreset(selected.id) })
          : null,
      ]),
      h('div', { class: 'form-row', style: 'margin-top:6px' }, [select]),
      h('div', { class: 'form-row', style: 'margin-top:6px' }, [
        nameInput,
        h('button', { class: 'btn btn-sm', text: '保存当前', onclick: () => saveCurrentAsPreset() }),
      ]),
    ]);
  }

  function stepExport() {
    const busy = Boolean(state.exportBusy);
    const fileInput = filePicker();
    return h('div', {}, [
      pageCard(),
      h('fieldset', { disabled: busy, style: 'border:0;margin:0;padding:0;min-width:0' }, [
        presetCard(),
        exportSettings(),
        columnList(),
      ]),
      state.status ? statusLine(state.status.text, state.status.tone) : null,
      exportLogCard(),
      state.probe ? h('details', { style: 'margin-top:6px' }, [
        h('summary', { class: 'setting-desc', text: '查看探测结果' }),
        h('pre', { class: 'mono muted', style: 'white-space:pre-wrap;max-height:180px;overflow:auto',
          text: JSON.stringify(state.probe, null, 2) }),
      ]) : null,
      h('button', {
        class: 'btn btn-sm btn-ghost', disabled: busy,
        style: 'align-self:center;margin-top:12px',
        text: '导入已有的 .xlsx 文件', onclick: () => fileInput.click(),
      }),
      fileInput,
      wizardFoot([h('button', {
        class: 'btn btn-primary', disabled: busy, onclick: () => doExport(),
        text: state.exportBusy === 'export' ? '正在导出…' : '按预设导出表格',
      })]),
    ]);
  }

  function filePicker() {
    return h('input', {
      type: 'file', accept: '.xlsx', style: 'display:none',
      onclick: event => event.stopPropagation(),
      onchange: event => loadFile(event.target.files?.[0]),
    });
  }

  /* ================= 第二步：导入 ================= */

  async function loadFile(file) {
    if (!file || state.exportBusy) return;
    if (!/\.xlsx$/i.test(file.name)) {
      state.status = { text: '只支持 .xlsx。如果是 .xls，先在 Excel 里另存为 .xlsx。', tone: 'error' };
      draw();
      return;
    }
    state.exportBusy = 'import';
    state.status = { text: `正在读取 ${file.name}…`, tone: '' };
    draw();
    try {
      const workbook = await parseWorkbook(file);
      const picked = pickSheet(workbook);
      if (!picked?.score) throw new Error('没在文件里认出商品明细表头（缺「商品编码」等列）');
      // 必须带上现有的名单与剔除记录：换成新表时要按同一份名单重算一次
      const next = {
        ...state,
        table: picked.rows,
        preset: state.preset,
        fileName: file.name,
        loadedAt: Date.now(),
      };
      recompute(next);
      if (!next.result) throw new Error(next.status?.text || '这份表解析不出商品');
      await write(KEYS.diagnoseTable, { fileName: file.name, at: next.loadedAt, rows: picked.rows });
      Object.assign(state, next, { step: 2 });
    } catch (error) {
      state.status = { text: `读取失败：${error.message}`, tone: 'error' };
    }
    state.exportBusy = '';
    draw();
  }

  function stepImport() {
    const fileInput = filePicker();
    const pick = () => {
      if (state.exportBusy) return;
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
      h('div', { class: 'dropzone-hint', text: '也可以点此选择文件，导入后开始分析商品链接。' }),
      fileInput,
    ]);

    const loaded = state.result
      ? h('div', { class: 'card', style: 'margin-top:12px' }, [
        h('div', { class: 'row row-between' }, [
          h('div', {}, [
            h('div', { class: 'list-item-title', text: `上次导入 · ${state.fileName}` }),
            h('div', { class: 'list-item-sub', text: `${state.result.summary.total} 条商品 · 读取于 ${new Date(state.loadedAt).toLocaleString('zh-CN')}` }),
          ]),
          h('button', { class: 'btn btn-sm', onclick: () => { state.step = 2; draw(); } }, ['看结果']),
        ]),
      ])
      : null;

    return h('div', {}, [
      state.status ? statusLine(state.status.text, state.status.tone) : null,
      zone,
      loaded,
      h('div', { style: 'margin-top:16px' }, [
        sectionTitle('筛选预设', '这几项会一直记住，拖进来就按这套筛'),
        presetEditor(),
      ]),
      h('div', { class: 'row row-between', style: 'margin-top:12px' }, [
        h('button', { class: 'btn btn-sm btn-ghost', disabled: Boolean(state.exportBusy), onclick: () => { state.step = 0; draw(); } }, ['返回：罗盘导出']),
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
    if (state.table) recompute(state);
    draw();
  }

  function presetEditor() {
    const days = h('input', {
      class: 'input', type: 'number', min: '0', step: '1', value: String(state.preset.minAgeDays),
      title: '只处理上架满这么多天的链接；0 = 不限',
      onchange: event => applyPreset({ minAgeDays: event.target.value }),
    });
    const thresholdField = (key, label, unit) => h('label', { class: 'form-row' }, [
      h('span', { class: 'form-label', text: label }),
      h('input', {
        class: 'input', type: 'number', min: '0', step: '1', 'aria-label': label,
        value: String(state.preset[key]), onchange: event => applyPreset({ [key]: event.target.value }),
      }),
      h('span', { class: 'muted', text: unit }),
    ]);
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
      thresholdField('minClicks', '点击人数标准', '人'),
      thresholdField('minOrders', '成交订单标准', '单'),
      h('div', { class: 'form-row' }, [h('span', { class: 'form-label', text: '上架 ≥ 天' }), days,
        h('span', { class: 'muted', style: 'font-size:11px', text: '0=不限' })]),
      h('div', { class: 'form-row' }, [h('span', { class: 'form-label', text: '排除词' }), words]),
      h('div', { class: 'form-row' }, [h('span', { class: 'form-label', text: '导出列' }), template]),
      h('div', { class: 'form-row' }, [h('span', { class: 'form-label', text: '文件名' }), prefix]),
      h('div', { class: 'setting-desc', style: 'margin-top:6px', text: '等于标准算达标。修改后自动保存。' }),
    ]);
  }

  /* ================= 第三步：结果 ================= */

  const selectionUpdates = [];
  let resultStatus;

  function updateSelection() {
    for (const update of selectionUpdates) update();
  }

  async function lookupProduct(id) {
    const request = ++state.searchRequest;
    try {
      const tab = await connectCompass();
      if (request !== state.searchRequest) return;
      const result = await toTab(tab.id, { type: MSG.COMPASS_SEARCH_PRODUCT, id }, 5000);
      if (request !== state.searchRequest) return;
      if (!result?.ok) throw new Error(result?.error || '商品 ID 未写入罗盘搜索框');
      if (tab.active === false) await chrome.tabs.update(tab.id, { active: true });
      state.status = { text: `已在罗盘商品列表搜索 ${id}`, tone: 'ok' };
    } catch (error) {
      if (request !== state.searchRequest) return;
      state.status = { text: error.message, tone: 'error' };
    }
    if (repaint === draw) setStatus(resultStatus, state.status.text, state.status.tone);
    else if (state.step === 2) draw();
  }

  function group(key, label, records) {
    const ids = [...new Set(records.map(item => item.id))];
    const boxes = [];
    const list = h('div', { id: `diagnose-${key}` });
    const count = h('span', { class: 'setting-desc' });
    const fold = h('button', {
      class: 'diagnose-group-toggle', type: 'button', 'aria-controls': list.id, 'aria-label': label,
      onclick: () => {
        if (state.collapsedGroups.has(key)) state.collapsedGroups.delete(key);
        else state.collapsedGroups.add(key);
        showRows();
      },
    }, [h('span', { class: 'setting-title', text: label }), count]);
    const toggleAll = h('button', {
      class: 'btn btn-sm btn-ghost', type: 'button', disabled: !ids.length,
      onclick: () => {
        const all = ids.every(id => state.checked.has(id));
        for (const id of ids) {
          if (all) state.checked.delete(id);
          else state.checked.add(id);
        }
        updateSelection();
      },
    });

    function showRows() {
      const expanded = !state.collapsedGroups.has(key);
      fold.setAttribute('aria-expanded', String(expanded));
      list.hidden = !expanded;
      if (expanded && !list.firstChild) {
        for (const item of records) list.append(rowOf(item, boxes));
      }
    }

    selectionUpdates.push(() => {
      const n = ids.filter(id => state.checked.has(id)).length;
      count.textContent = n ? `${ids.length} 条 · 已选 ${n}` : `${ids.length} 条`;
      toggleAll.textContent = n && n === ids.length ? '取消全选' : '全选';
      toggleAll.setAttribute('aria-label', toggleAll.textContent + label);
      for (const { id, box } of boxes) box.checked = state.checked.has(id);
    });
    showRows();
    return h('section', { class: 'card diagnose-group', 'aria-label': label }, [
      h('div', { class: 'row row-between' }, [fold, toggleAll]),
      // 把判定标准写在卡片上，带上当前门槛值：改标准时能立刻看出这一档为什么变了
      D.GROUP_HINTS[key]
        ? h('div', { class: 'setting-desc', style: 'margin:-2px 0 6px',
          text: `${D.GROUP_HINTS[key]}（点击 ${state.preset.minClicks} 人、成交 ${state.preset.minOrders} 单）` })
        : null,
      list,
    ]);
  }

  function rowOf(item, boxes) {
    const box = h('input', {
      type: 'checkbox', 'aria-label': `勾选 ${item.id}`, checked: state.checked.has(item.id),
      onchange: event => {
        if (event.target.checked) state.checked.add(item.id);
        else state.checked.delete(item.id);
        updateSelection();
      },
    });
    boxes.push({ id: item.id, box });
    const data = [
      `点击 ${item.clicks} 人`, `成交 ${item.orders} 单`,
      (state.missing || []).includes('exposure') ? '' : `曝光 ${item.exposure} 人`,
      (state.missing || []).includes('amount') ? '' : `¥${item.amount.toFixed(2)}`,
      item.age === null ? '上架时间未知' : `上架 ${item.age} 天`,
    ].filter(Boolean).join(' · ');
    const missing = state.result?.reconcile?.deletedIds?.has(item.id);
    const badges = [
      item.from === 'roster' ? h('span', { class: 'badge badge-primary', text: '名单补入' }) : null,
      missing ? h('span', { class: 'badge badge-warn', text: '名单里没有' }) : null,
    ].filter(Boolean);
    return h('div', { class: 'diagnose-row' }, [
      box,
      h('div', { class: 'grow' }, [
        h('div', { class: 'list-item-title', text: item.name || '（无名称）' }),
        h('button', {
          class: 'diagnose-id mono', type: 'button', text: item.id,
          title: '在罗盘商品列表搜索此 ID', onclick: () => lookupProduct(item.id),
        }),
        h('div', { class: 'list-item-sub', text: data }),
        badges.length ? h('div', { class: 'row', style: 'gap:4px;margin-top:4px;flex-wrap:wrap' }, badges) : null,
      ]),
      missing ? h('button', {
        class: 'btn btn-sm btn-ghost', text: '剔除', title: '商品管理里已经没有这条链接',
        onclick: () => dropOne(item.id),
      }) : null,
    ]);
  }

  function selectedRecords() {
    if (!state.result) return [];
    return state.result.records.filter(item => state.checked.has(item.id));
  }


  async function exportCsv() {
    const rows = selectedRecords();
    if (!rows.length) {
      state.status = { text: '还没勾选任何商品', tone: 'warn' };
      draw();
      return;
    }
    const matrix = D.toMatrix(rows, state.preset.template);
    // 核过名单就用名单条数当「在售数」，比报表条数更接近实际
    const total = state.roster.applied && state.roster.rows.length
      ? state.roster.rows.length : state.result.summary.total;
    const name = D.suggestFileName(state.preset, { total, picked: rows.length }, new Date());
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
    try {
      const previous = await read(KEYS.similarRun, null);
      if (previous?.running) {
        state.status = { text: '旧链上新还有一批在跑，结束后再导入', tone: 'warn' };
        draw();
        return;
      }
      await writeMany({
        [KEYS.similarIds]: D.idsForHandoff(rows),
        [KEYS.similarRun]: null,
        [KEYS.similarProgress]: null,
      });
    } catch (error) {
      state.status = { text: `导入旧链上新失败：${error.message}`, tone: 'error' };
      draw();
      return;
    }
    // 旧链上新把状态缓存在模块里，不重置会读到上一次进去时的数据
    resetSimilarPublish();
    ctx.navigate(`#/feature/${encodeURIComponent(HOMEPAGE)}`);
  }

  /* ================= 商品管理名单 ================= */

  async function saveRoster() {
    await write(KEYS.diagnoseRoster, {
      rows: state.roster.rows,
      total: state.roster.total,
      page: state.roster.page,
      at: state.roster.at,
      applied: state.roster.applied,
      hasNext: state.roster.hasNext,
      excluded: [...state.excluded],
    });
  }

  /** 合并一页抓到的行：同一个 ID 只留一条，名称/上架时间缺了就用后来的补 */
  function mergeRosterRows(rows) {
    const map = new Map(state.roster.rows.map(item => [item.id, item]));
    let added = 0;
    for (const row of rows || []) {
      const id = String(row && row.id || '').trim();
      if (!/^\d{6,}$/.test(id)) continue;
      const current = map.get(id);
      if (!current) {
        map.set(id, {
          id,
          name: String(row.name || '').trim(),
          listedAt: String(row.listedAt || '').trim(),
        });
        added += 1;
      } else {
        if (!current.name && row.name) current.name = String(row.name).trim();
        if (!current.listedAt && row.listedAt) current.listedAt = String(row.listedAt).trim();
      }
    }
    state.roster.rows = [...map.values()];
    return added;
  }

  /**
   * 抓名单。mode='page' 只抓当前页，mode='all' 一直翻到最后一页。
   * 翻页由这里驱动而不是页面里跑循环：每页都能刷新进度，用户中途也能停。
   */
  async function scrapeRoster(mode) {
    if (state.rosterBusy || state.exportBusy) return;
    state.rosterBusy = mode;
    state.rosterLog = [];
    state.status = { text: mode === 'all' ? '正在抓商品管理名单（自动翻页）…' : '正在抓商品管理当前页…', tone: '' };
    draw();
    const logs = [];
    let reachedEnd = true;
    try {
      const tab = await connectRoster();
      let payload = await toTab(tab.id, { type: MSG.ROSTER_SCRAPE }, 30000);
      for (let round = 0; round < 30; round += 1) {
        if (!payload || !payload.ok) throw new Error((payload && payload.error) || '页面没有返回名单');
        const added = mergeRosterRows(payload.rows);
        if (payload.total) state.roster.total = payload.total;
        state.roster.page = payload.page || round + 1;
        state.roster.hasNext = Boolean(payload.hasNext);
        logs.push(`第 ${state.roster.page} 页：读到 ${payload.rows.length} 条，新增 ${added} 条，累计 ${state.roster.rows.length} 条`);
        if (mode !== 'all' || !payload.hasNext) break;
        payload = await toTab(tab.id, { type: MSG.ROSTER_NEXT }, 45000);
        if (!payload || !payload.ok) {
          reachedEnd = false;
          logs.push(payload?.error || '翻页失败，已停在当前页');
          break;
        }
      }
      state.roster.at = Date.now();
      state.roster.applied = false;
      recompute(state);
      await saveRoster();
      const total = state.roster.total;
      if (total && state.roster.rows.length < total) {
        const tail = reachedEnd ? `还差 ${total - state.roster.rows.length} 条，继续抓剩下的页` : '自动翻页停了，可再点一次继续';
        state.status = { text: `已抓 ${state.roster.rows.length} 条 / 页面共 ${total} 条。${tail}。`, tone: 'warn' };
      } else {
        state.status = { text: `已抓 ${state.roster.rows.length} 条${total ? ` / 页面共 ${total} 条` : ''}，点「完成核对」开始比对。`, tone: 'ok' };
      }
    } catch (error) {
      state.status = { text: `抓取失败：${error.message}`, tone: 'error' };
    } finally {
      state.rosterBusy = '';
      state.rosterLog = logs;
      draw();
    }
  }

  function incompleteRoster() {
    // 读到「共 N 条」就按条数比；读不到就退一步：还在第 1 页、后面还有页，也算没抓完
    if (state.roster.total) return state.roster.rows.length < state.roster.total;
    return Boolean(state.roster.hasNext);
  }

  async function finishRoster() {
    if (!state.roster.rows.length) {
      state.status = { text: '还没抓到名单，先点「抓当前页」或「自动翻到底」', tone: 'warn' };
      draw();
      return;
    }
    // 只抓了一部分就核对，会把没抓到的商品全算成「已删除」——必须拦住
    if (incompleteRoster()) {
      state.status = {
        text: state.roster.total
          ? `页面共 ${state.roster.total} 条，只抓到 ${state.roster.rows.length} 条。先把剩下的页抓完（建议每页设为 100 条），再核对。`
          : '还没翻到最后一页，先把剩下的页抓完再核对，否则没抓到的商品会被当成已删除。',
        tone: 'warn',
      };
      draw();
      return;
    }
    state.roster.applied = true;
    state.roster.at = Date.now();
    recompute(state);
    await saveRoster();
    const rec = state.result && state.result.reconcile;
    state.status = rec
      ? { text: `核对完成：名单 ${rec.rosterCount} 条，罗盘报表里对上 ${rec.summary.matched} 条`, tone: 'ok' }
      : { text: '核对完成', tone: 'ok' };
    draw();
  }

  async function clearRoster() {
    state.roster = { rows: [], total: 0, page: 0, at: 0, applied: false, hasNext: false };
    state.excluded.clear();
    await saveRoster();
    recompute(state);
    state.status = { text: '已清空商品管理名单，结果回到只按报表分类', tone: '' };
    draw();
  }

  async function removeDeleted() {
    const rec = state.result && state.result.reconcile;
    if (!rec || !rec.deleted.length) return;
    const count = rec.deleted.length;
    for (const item of rec.deleted) state.excluded.add(item.id);
    recompute(state);
    await saveRoster();
    state.status = { text: `已剔除 ${count} 条在商品管理里找不到的链接`, tone: 'ok' };
    draw();
  }

  async function dropOne(id) {
    state.excluded.add(id);
    recompute(state);
    await saveRoster();
    draw();
  }

  function rosterCard() {
    const busy = Boolean(state.rosterBusy);
    const roster = state.roster;
    const rec = state.result && state.result.reconcile;
    const done = Boolean(roster.applied && rec);
    const progress = roster.rows.length
      ? `已抓 ${roster.rows.length} 条${roster.total ? ` / 页面共 ${roster.total} 条` : ''}${roster.page ? `（第 ${roster.page} 页）` : ''}`
      : '还没抓名单';
    const finishButton = h('button', {
      class: 'btn btn-sm' + (done ? ' btn-ghost' : ''), text: done ? '重新核对' : '完成核对',
      disabled: busy || !roster.rows.length || incompleteRoster(),
      onclick: () => finishRoster(),
    });

    return h('section', { class: 'card diagnose-group', 'aria-label': '核对商品管理' }, [
      h('div', { class: 'setting-title', text: '核对商品管理' }),
      h('div', { class: 'setting-desc', style: 'margin-top:2px', text:
        '抓「抖店 › 商品管理」的商品 ID 与报表对一遍：名单里有、报表里没数据的补成「无数据链接」；'
        + '报表里有、名单里已经没有的标出来，可以一键剔除。' }),
      h('div', { class: 'setting-desc', style: 'margin-top:4px', text:
        '建议先把商品管理筛到「售卖中」再抓，这样「名单里没有」才等于已删除/已下架。' }),
      h('div', { class: 'row row-between', style: 'margin-top:8px' }, [
        h('span', { class: 'mono muted', style: 'font-size:11px', text: progress }),
        h('span', { class: 'setting-desc', text: roster.at ? new Date(roster.at).toLocaleString('zh-CN') : '' }),
      ]),
      h('div', { class: 'row', style: 'flex-wrap:wrap;gap:6px;margin-top:6px' }, [
        h('button', {
          class: 'btn btn-sm', text: state.rosterBusy === 'page' ? '正在抓…' : '抓当前页',
          disabled: busy, onclick: () => scrapeRoster('page'),
        }),
        h('button', {
          class: 'btn btn-sm', text: state.rosterBusy === 'all' ? '正在翻页…' : '自动翻到底',
          disabled: busy, onclick: () => scrapeRoster('all'),
        }),
        finishButton,
        h('button', {
          class: 'btn btn-sm btn-ghost', text: '清空名单',
          disabled: busy || (!roster.rows.length && !state.excluded.size),
          onclick: () => clearRoster(),
        }),
      ]),
      incompleteRoster()
        ? h('div', { class: 'setting-desc', style: 'margin-top:6px;color:var(--c-warn)', text: roster.total
          ? `还差 ${roster.total - roster.rows.length} 条没抓：回到第 1 页（每页条数调成 100），再点「自动翻到底」，抓全了才能核对。`
          : '还没翻到最后一页：先把剩下的页抓完，抓全了才能核对。' })
        : null,
      done ? reconcileBlock(rec) : null,
      state.rosterLog.length ? h('details', { style: 'margin-top:8px' }, [
        h('summary', { class: 'setting-desc', style: 'cursor:pointer', text: '查看抓取记录' }),
        h('div', { class: 'mono muted', style: 'font-size:11px;white-space:pre-wrap', text: state.rosterLog.join('\n') }),
      ]) : null,
    ]);
  }

  function reconcileBlock(rec) {
    const lines = [
      `名单 ${rec.rosterCount} 条，罗盘报表里对上 ${rec.summary.matched} 条。`,
    ];
    if (rec.summary.deleted) {
      const gone = rec.removed ? rec.removed.length : 0;
      lines.push(`已删除 ${rec.summary.deleted} 条：罗盘还有数据，商品管理里已经找不到`
        + `${gone ? `（已剔除 ${gone} 条，还剩 ${rec.deleted.length} 条）` : ''}。`);
    }
    if (rec.summary.noData) lines.push(`从名单补入 ${rec.summary.noData} 条：罗盘报表里完全没有，已并入「无数据链接」。`);
    if (rec.summary.tooNew) lines.push(`上架未满 ${state.preset.minAgeDays} 天 ${rec.summary.tooNew} 条：本来就被上架条件筛掉，不算异常。`);
    if (rec.summary.unknown) lines.push(`上架时间没读到 ${rec.summary.unknown} 条：分不清是不是被筛掉，留在这里人工确认。`);
    if (rec.summary.skippedWord) lines.push(`按排除词跳过 ${rec.summary.skippedWord} 条。`);

    const removeButton = rec.deleted.length
      ? h('button', {
        class: 'btn btn-sm', text: `一键剔除 ${rec.deleted.length} 条`,
        onclick: () => removeDeleted(),
      })
      : null;

    const deletedList = rec.deleted.length
      ? h('details', { style: 'margin-top:6px' }, [
        h('summary', { class: 'setting-desc', style: 'cursor:pointer', text: `名单里没有的链接（${rec.deleted.length}）` }),
        h('div', {}, rec.deleted.map(item => h('div', { class: 'diagnose-row', style: 'padding:4px 0' }, [
          h('div', { class: 'grow' }, [
            h('div', { class: 'list-item-title', style: 'font-size:12px', text: item.name || '（无名称）' }),
            h('div', { class: 'mono muted', style: 'font-size:11px', text: item.id }),
          ]),
          h('button', { class: 'btn btn-sm btn-ghost', text: '剔除', onclick: () => dropOne(item.id) }),
        ]))),
      ])
      : null;

    const absentItems = rec.absent.filter(item => item.reason !== 'noData');
    const absentList = absentItems.length
      ? h('details', { style: 'margin-top:6px' }, [
        h('summary', { class: 'setting-desc', style: 'cursor:pointer', text: `名单里有、报表里没有的其余链接（${absentItems.length}）` }),
        h('div', {}, absentItems.map(item => h('div', { class: 'diagnose-row', style: 'padding:4px 0' }, [
          h('div', { class: 'grow' }, [
            h('div', { class: 'list-item-title', style: 'font-size:12px', text: item.name || '（无名称）' }),
            h('div', { class: 'mono muted', style: 'font-size:11px', text: `${item.id} · ${item.listedAt || '上架时间未读到'}` }),
          ]),
          h('span', {
            class: 'badge' + (item.reason === 'tooNew' ? '' : ' badge-warn'),
            text: item.reason === 'tooNew' ? '上架未满' : '时间未知',
          }),
        ]))),
      ])
      : null;

    return h('div', { style: 'margin-top:8px;padding-top:8px;border-top:1px solid var(--c-border)' }, [
      ...lines.map(text => h('div', { class: 'setting-desc', style: 'margin-top:2px', text })),
      rec.deleted.length ? h('div', { class: 'row row-between', style: 'margin-top:6px' }, [
        h('span', { class: 'setting-desc', text: '这些链接在商品管理里找不到，留着也没法再上新。' }),
        removeButton,
      ]) : null,
      deletedList,
      absentList,
    ]);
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
    const { groups, summary } = state.result;
    selectionUpdates.length = 0;
    const groupCards = Object.entries(D.GROUP_LABELS).map(([key, label]) => group(key, label, groups[key]));
    const count = h('span', { class: 'setting-title', 'aria-live': 'polite' });
    const handoffButton = h('button', { class: 'btn btn-sm btn-primary', text: '导入旧链上新', onclick: handoff });
    const csvButton = h('button', { class: 'btn btn-sm', text: '导出 CSV', onclick: exportCsv });
    const copyButton = h('button', { class: 'btn btn-sm', text: '复制', onclick: copyRows });
    const clearButton = h('button', {
      class: 'btn btn-sm btn-ghost', text: '清空勾选',
      onclick: () => { state.checked.clear(); updateSelection(); },
    });
    selectionUpdates.push(() => {
      count.textContent = `已选 ${state.checked.size} 条`;
      for (const button of [handoffButton, csvButton, copyButton, clearButton]) button.disabled = !state.checked.size;
    });
    updateSelection();
    resultStatus = statusLine(state.status?.text || '', state.status?.tone || '');
    resultStatus.setAttribute('aria-live', 'polite');
    const notes = [];
    if (summary.skippedAge) notes.push(`跳过 ${summary.skippedAge} 条上架不足 ${state.preset.minAgeDays} 天的商品`);
    if (summary.skippedWord) notes.push(`按排除词跳过 ${summary.skippedWord} 条`);
    if (summary.skippedNoDate) notes.push(`${summary.skippedNoDate} 条缺少上架日期，已保留`);

    return h('div', {}, [
      sectionTitle(`商品分类（${summary.total} 条）`,
        `按「点击标准 × 成交标准」分四类：都低于门槛 → 无数据；点击低、成交达标 → 无流量；点击达标、成交低 → 无成交；都达标 → 正常。当前门槛：点击 ${state.preset.minClicks} 人、成交 ${state.preset.minOrders} 单，等于门槛算达标。点击商品 ID 可在罗盘核实。`),
      notes.length ? h('div', { class: 'setting-desc', text: notes.join('。') }) : null,
      resultStatus,
      rosterCard(),
      ...groupCards,
      h('div', { class: 'card diagnose-group' }, [
        h('div', { class: 'row row-between' }, [count, clearButton]),
        h('div', { class: 'row', style: 'flex-wrap:wrap;gap:6px;margin-top:8px' }, [handoffButton, csvButton, copyButton]),
      ]),

      h('div', { style: 'margin-top:14px' }, [
        sectionTitle('筛选预设', '改完立刻重算'),
        presetEditor(),
      ]),

      h('div', { class: 'row row-between', style: 'margin-top:10px' }, [
        h('button', { class: 'btn btn-sm btn-ghost', onclick: () => { state.step = 1; draw(); } }, ['换一份表格']),
        h('button', { class: 'btn btn-sm btn-ghost', onclick: () => { state.step = 0; draw(); } }, ['回罗盘导出']),
      ]),
    ]);
  }

  repaint = draw;
  draw();
  detectPage();
  return root;
}

/** 供离线测试清理模块缓存 */
export function resetCache() {
  cache = null;
  repaint = null;
}
