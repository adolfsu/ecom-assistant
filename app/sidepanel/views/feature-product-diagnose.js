/*
 * 商品体检（抖店 · 电商罗盘）—— 侧边栏视图。
 *
 * 只做一件事：把罗盘导出的明细变成「该重做哪些链接」的清单，然后送去旧链上新。
 * 不读页面、不联网，整个功能在侧边栏里跑完，跑的时候前台随便用。
 *
 * 两步：① 拖入表格（顺带确认预设）② 看结果、勾选、导出或交接。
 * 预设存在 storage 里，下次打开直接生效 —— 拖进来就出表，不用每次重设。
 */

import { h, clear } from '../../shared/dom.js';
import { icon } from '../../shared/icons.js';
import { KEYS, read, write } from '../../shared/storage.js';
import { parseWorkbook } from '../../shared/excel.js';
import { downloadText } from '../../shared/download.js';
import { stepper, sectionTitle, statusLine } from './wizard.js';
import { resetCache as resetSimilarPublish } from './feature-similar-publish.js';
import * as D from '../../shared/diagnose.js';

const STEP_TITLES = ['导入与筛选', '结果与交接'];
const HOMEPAGE = 'douyin.similar-publish';

let cache = null;

function blankState() {
  return {
    step: 0,
    fileName: '',
    loadedAt: 0,
    table: null,          // 导出的原始二维数组，改预设时重算，不用再读一次文件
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
  const data = await read(KEYS.diagnosePreset, null);
  if (data) state.preset = D.normalizePreset(data);
  const saved = await read(KEYS.diagnoseTable, null);
  if (saved && Array.isArray(saved.rows) && saved.rows.length) {
    state.table = saved.rows;
    state.fileName = saved.fileName || '';
    state.loadedAt = Number(saved.at || 0);
    recompute(state);
    state.step = 1;
  }
  return state;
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
  const steps = feature && feature.steps && feature.steps.length
    ? feature.steps
    : STEP_TITLES.map(title => ({ title }));

  const stepsBox = h('div', { class: 'wizard-steps' });
  const body = h('div', { class: 'wizard-body' });
  const root = h('div', { class: 'wizard' }, [stepsBox, body]);

  function draw() {
    clear(stepsBox);
    stepsBox.append(stepper({
      steps,
      current: state.step,
      onJump: index => {
        if (index === 1 && !state.result) return;
        state.step = index;
        draw();
      },
    }));
    clear(body);
    if (state.step === 0) body.append(stepImport());
    else body.append(stepResult());
  }

  /* ---------- 预设 ---------- */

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

  /* ---------- 第一步：导入 ---------- */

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
      state.step = 1;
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
      h('div', { class: 'dropzone-hint', text: '文件只在本机读取，不上传。导出时记得勾上「上架时间」和各指标。' }),
      fileInput,
    ]);

    const loaded = state.result
      ? h('div', { class: 'card', style: 'margin-top:12px' }, [
        h('div', { class: 'row row-between' }, [
          h('div', {}, [
            h('div', { class: 'list-item-title', text: state.fileName || '已导入的表格' }),
            h('div', { class: 'list-item-sub', text: `${state.result.summary.total} 条商品 · 读取于 ${new Date(state.loadedAt).toLocaleString('zh-CN')}` }),
          ]),
          h('button', { class: 'btn btn-sm', onclick: () => { state.step = 1; draw(); } }, ['看结果']),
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
    ]);
  }

  /* ---------- 第二步：结果 ---------- */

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
        h('div', { class: 'setting-desc', text: '还没有数据。回到第一步拖入罗盘导出的表格。' }),
        h('div', { style: 'margin-top:8px' }, [
          h('button', { class: 'btn btn-sm', onclick: () => { state.step = 0; draw(); } }, ['去导入']),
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
      notes.push(`表里缺这些列，已自动降级计算：${state.missing.join('、')}。`);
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

      h('div', { style: 'margin-top:10px' }, [
        h('button', { class: 'btn btn-sm btn-ghost', onclick: () => { state.step = 0; draw(); } }, ['换一份表格']),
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
