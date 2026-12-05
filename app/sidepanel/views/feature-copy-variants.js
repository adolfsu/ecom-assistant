/* 裂变链接侧栏：准备一批素材，核对配对和目标页，再查看逐条执行结果。 */

import { h, clear, debounce } from '../../shared/dom.js';
import { icon } from '../../shared/icons.js';
import { KEYS, read, writeMany, readMany, onChange } from '../../shared/storage.js';
import { parseIds } from '../../shared/ids.js';
import { columnValues } from '../../shared/sku.js';
import { parseTitles, pickImageNames, buildVariants } from '../../shared/images.js';
import { shortTitleOf } from '../../shared/titles.js';
import { copyWithFeedback } from '../../shared/clipboard.js';
import { variantFailure, variantRunText } from '../../shared/run-format.js';
import { recordRun, runStatus } from '../../shared/tasks.js';
import { MSG, toTab } from '../../../core/message-bus.js';
import { resolveTargetTab, ensureScript, isDouyinUrl } from '../../../core/page-bridge.js';
import { detectPlatform } from '../../../core/platform-detector.js';
import { PUBLISH_ENABLED } from '../../../platforms/douyin/features/copy-variants.js';
import { wizardFoot, setStatus, statusLine } from './wizard.js';

const PREPARE = 0;
const REVIEW = 1;
const RESULTS = 2;
const PAGE_SIZE = 20;

let cache = null;
let offChange = null;

function blankState() {
  return {
    step: PREPARE,
    sourceId: '',
    titlesText: '',
    column: '',
    images: [],
    folderName: '',
    status: null,
    starting: false,
    run: null,
    progress: null,
    debug: [],
    logOpen: false,
    successOpen: false,
    reviewPage: 0,
    unmatchedOpen: false,
    workbook: null,
    skuState: {},
  };
}

async function restore() {
  const state = blankState();
  const data = await readMany([
    KEYS.variantSource, KEYS.variantTitles, KEYS.variantImages, KEYS.variantState,
    KEYS.variantRun, KEYS.variantProgress, KEYS.variantDebug,
    KEYS.skuWorkbook, KEYS.skuState,
  ]);

  const saved = data[KEYS.variantState] || {};
  state.sourceId = String(saved.sourceInput ?? data[KEYS.variantSource] ?? saved.sourceId ?? '');
  state.titlesText = String(data[KEYS.variantTitles] || saved.titlesText || '');
  state.images = Array.isArray(data[KEYS.variantImages]) ? data[KEYS.variantImages] : [];
  state.folderName = saved.folderName || '';
  state.column = saved.column || '';
  state.run = data[KEYS.variantRun] || null;
  state.progress = data[KEYS.variantProgress] || null;
  state.debug = Array.isArray(data[KEYS.variantDebug]) ? data[KEYS.variantDebug] : [];
  state.workbook = Array.isArray(data[KEYS.skuWorkbook]) ? data[KEYS.skuWorkbook] : null;
  state.skuState = data[KEYS.skuState] || {};

  if (state.run && (state.run.running || state.run.error || (state.run.results || []).length)) {
    state.step = RESULTS;
  }
  return state;
}

export async function render(ctx, feature) {
  if (!cache) cache = await restore();
  const state = cache;
  const steps = feature.steps;
  const stepsBox = h('ol', { class: 'variant-steps', 'aria-label': '任务步骤' });
  const body = h('div', { class: 'wizard-body' });
  const root = h('div', { class: 'wizard variant-workflow' }, [stepsBox, body]);

  /* ---------- 数据 ---------- */

  function sourceId() {
    return parseIds(state.sourceId)[0] || '';
  }

  function titles() {
    return parseTitles(state.titlesText);
  }

  function pair() {
    return buildVariants(titles(), state.images);
  }

  function headerRow() {
    const sheet = state.workbook?.[Number(state.skuState.sheet ?? 0)];
    const rows = Array.isArray(sheet?.rows) ? sheet.rows : [];
    const index = Number(state.skuState.header ?? 0);
    return { rows, header: rows[index] || [], index };
  }

  async function persist() {
    try {
      await writeMany({
        [KEYS.variantSource]: sourceId(),
        [KEYS.variantTitles]: state.titlesText,
        [KEYS.variantImages]: state.images,
        [KEYS.variantState]: {
          folderName: state.folderName,
          column: state.column,
          sourceId: sourceId(),
          sourceInput: state.sourceId,
          titlesText: state.titlesText,
        },
      });
    } catch {
      /* 存储失败不阻塞操作，页面里还有一份内存状态 */
    }
  }

  /* ---------- 任务记录 ---------- */

  function syncTask(run) {
    if (!run || !run.runId || !Array.isArray(run.items) || !run.items.length) return;
    const results = Array.isArray(run.results) ? run.results : [];
    const success = results.filter(item => item.ok).length;
    const total = run.items.length;
    recordRun({
      featureId: 'douyin.copy-variants',
      platformId: 'douyin',
      name: '裂变链接',
      signature: `variant:${run.runId}`,
      status: run.error && !results.length
        ? 'failed'
        : runStatus({ running: Boolean(run.running), total, done: results.length, failed: results.length - success }),
      total,
      done: results.length,
      success,
      failed: results.length - success,
      startedAt: Number(run.runId) || Date.now(),
      at: run.at,
    }).catch(() => {});
  }

  function targetStatus(tab) {
    if (!tab || !isDouyinUrl(tab.url)) {
      return { ready: false, text: '切到抖店商品列表后重新检查。' };
    }
    const { page } = detectPlatform(tab.url);
    if (page && page.key !== 'product-list') {
      return { ready: false, text: `当前为「${page.name}」，请切到商品列表。` };
    }
    return page
      ? { ready: true, tone: 'ok', text: '抖店 · 商品列表已就绪' }
      : { ready: true, tone: 'warn', text: '已连接抖店。请核对当前标签页是商品列表。' };
  }

  function goTo(step) {
    state.status = null;
    state.step = step;
    if (step === REVIEW) {
      state.reviewPage = 0;
      state.unmatchedOpen = false;
    }
    draw();
    focusStep();
  }

  function section(content) {
    return h('section', { class: 'variant-section' }, content);
  }

  function stepPrepare() {
    const sourceHint = statusLine('');
    const titleHint = statusLine('');
    const folderHint = statusLine('');
    const counts = h('p', { class: 'variant-input-counts', role: 'status' });
    const saveSoon = debounce(persist, 200);
    const nextBtn = h('button', {
      class: 'btn btn-primary',
      type: 'button',
      onclick: async () => {
        if (parseIds(state.sourceId).length !== 1 || !pair().used || state.run?.running) return;
        await persist();
        if (root.isConnected) goTo(REVIEW);
      },
      text: '核对配对',
    });

    function refresh() {
      const ids = parseIds(state.sourceId);
      const built = pair();
      setStatus(sourceHint, ids.length > 1 ? '检测到多个商品 ID，请只保留一个。' : '', 'warn');
      setStatus(titleHint, built.titleCount ? `已读取 ${built.titleCount} 条标题` : '', 'ok');
      counts.textContent = `${built.titleCount} 条标题 · ${built.imageCount} 张图片`;
      nextBtn.disabled = ids.length !== 1 || !built.used || Boolean(state.run?.running);
    }

    const input = h('input', {
      id: 'variant-source-id',
      class: 'input mono',
      type: 'text',
      inputmode: 'numeric',
      spellcheck: 'false',
      'aria-describedby': 'variant-source-hint',
      placeholder: '输入一个商品 ID',
      oninput: event => {
        state.sourceId = event.target.value;
        refresh();
        saveSoon();
      },
    });
    input.value = state.sourceId;
    sourceHint.id = 'variant-source-hint';

    const area = h('textarea', {
      id: 'variant-titles',
      class: 'input',
      rows: '4',
      spellcheck: 'false',
      'aria-describedby': 'variant-title-hint',
      placeholder: '粘贴商品标题，一行一条',
      oninput: event => {
        state.titlesText = event.target.value;
        state.column = '';
        columnSelect.value = '';
        refresh();
        saveSoon();
      },
    });
    area.value = state.titlesText;
    titleHint.id = 'variant-title-hint';

    const { rows, header, index } = headerRow();
    const columns = Array.from(header.entries())
      .map(([cell, name]) => [cell, String(name ?? '').trim()])
      .filter(([, name]) => name);
    const columnSelect = h('select', {
      class: 'input',
      'aria-label': '从已导入的表格选择标题列',
      onchange: event => {
        const column = event.target.value;
        if (column === '') return;
        const list = parseTitles(columnValues(rows, index, column).join('\n'));
        if (!list.length) {
          event.target.value = state.column;
          setStatus(titleHint, '这一列没有可用标题。', 'warn');
          return;
        }
        state.column = column;
        state.titlesText = list.join('\n');
        area.value = state.titlesText;
        refresh();
        saveSoon();
      },
    }, [
      h('option', { value: '', text: '选择已导入的表格列' }),
      ...columns.map(([cell, name]) => h('option', { value: String(cell), text: name })),
    ]);
    columnSelect.value = state.column;

    const folderName = h('span');
    const folderBtn = h('button', {
      class: 'btn variant-folder-btn',
      type: 'button',
      onclick: () => {
        folderInput.value = '';
        folderInput.click();
      },
    }, [h('span', { class: 'i', html: icon('upload'), 'aria-hidden': 'true' }), folderName]);
    function refreshFolder() {
      folderName.textContent = state.images.length ? '更换文件夹' : '选择文件夹';
      setStatus(folderHint, state.images.length
        ? `${state.folderName || '已选择文件夹'} · ${state.images.length} 张图片`
        : state.folderName ? '此文件夹没有可用图片，请重新选择。' : '');
    }
    const folderInput = h('input', {
      type: 'file',
      multiple: true,
      webkitdirectory: true,
      hidden: true,
      onchange: event => {
        const files = Array.from(event.target.files || []);
        if (!files.length) return;
        state.folderName = (files[0].webkitRelativePath || '').split('/')[0];
        state.images = pickImageNames(files);
        refreshFolder();
        refresh();
        saveSoon();
      },
    });

    refresh();
    refreshFolder();
    return h('div', {}, [
      section([
        h('label', { class: 'variant-label', for: 'variant-source-id', text: '源商品 ID' }),
        input,
        sourceHint,
      ]),
      section([
        h('label', { class: 'variant-label', for: 'variant-titles', text: '商品标题' }),
        area,
        columns.length ? columnSelect : null,
        titleHint,
      ]),
      section([
        h('h2', { class: 'variant-label', text: '主图文件夹' }),
        h('p', { class: 'variant-help', text: '文件名须与店铺素材库一致。按文件名中的数字顺序和标题配对。' }),
        folderBtn,
        folderInput,
        folderHint,
      ]),
      wizardFoot([counts, nextBtn]),
    ]);
  }

  function reviewList(built) {
    const pages = Math.ceil(built.used / PAGE_SIZE);
    const rows = h('tbody');
    const pageLabel = h('span', { role: 'status' });
    const prev = h('button', { class: 'btn btn-sm', type: 'button', text: '上一页', onclick: () => turn(-1) });
    const next = h('button', { class: 'btn btn-sm', type: 'button', text: '下一页', onclick: () => turn(1) });

    function turn(direction) {
      show(state.reviewPage + direction);
      rows.closest('.variant-preview')?.scrollIntoView({ block: 'start' });
    }

    function detailCell(className, label, value) {
      return h('td', { role: 'cell', class: className }, [
        h('span', { class: 'variant-review-label', 'aria-hidden': 'true', text: label }),
        value,
      ]);
    }

    function show(page) {
      state.reviewPage = page;
      const start = page * PAGE_SIZE;
      const items = built.items.slice(start, start + PAGE_SIZE);
      rows.replaceChildren(...items.map(item => h('tr', { role: 'row' }, [
        h('th', { scope: 'row', role: 'rowheader', class: 'variant-row-number', text: String(item.no) }),
        h('td', { role: 'cell', class: 'variant-review-title', text: item.title }),
        detailCell('variant-review-image', '主图', item.image),
        detailCell('variant-review-short', '短标题', shortTitleOf(item.title)),
      ])));
      pageLabel.textContent = `${start + 1}–${start + items.length} / ${built.used} 条`;
      prev.disabled = page === 0;
      next.disabled = page >= pages - 1;
      if (document.activeElement === prev && prev.disabled) next.focus();
      if (document.activeElement === next && next.disabled) prev.focus();
    }

    show(Math.max(0, Math.min(state.reviewPage, pages - 1)));
    return h('div', { class: 'variant-preview' }, [
      pages > 1 ? h('div', { class: 'variant-pagination' }, [prev, pageLabel, next]) : null,
      h('table', { class: 'variant-review-table', 'aria-label': '标题与主图配对', role: 'table' }, [
        h('thead', { role: 'rowgroup' }, [
          h('tr', { role: 'row' }, ['序号', '商品标题', '主图文件名', '导购短标题'].map(label =>
            h('th', { scope: 'col', role: 'columnheader', text: label }))),
        ]),
        rows,
      ]),
    ]);
  }

  function unmatchedList(built) {
    const groups = [
      ['条标题未配对', built.unusedTitles],
      ['张图片未配对', built.unusedImages],
    ].filter(([, items]) => items.length);
    if (!groups.length) return null;
    const list = h('div', { class: 'variant-unmatched-list' });
    return h('details', {
      class: 'variant-disclosure variant-unmatched',
      open: state.unmatchedOpen,
      ontoggle: event => {
        state.unmatchedOpen = event.currentTarget.open;
        if (!state.unmatchedOpen || list.firstChild) return;
        list.append(...groups.map(([label, items]) => h('div', {}, [
          h('h3', { text: `${items.length} ${label}` }),
          h('ul', {}, items.map(item => h('li', { text: item }))),
        ])));
      },
    }, [
      h('summary', { text: groups.map(([label, items]) => `${items.length} ${label}`).join(' · ') + '，本次跳过' }),
      list,
    ]);
  }

  function stepConfirm() {
    const built = pair();
    const id = sourceId();
    const targetHint = statusLine('正在检查目标页…');
    let confirmedTab = null;

    const startBtn = h('button', {
      class: 'btn btn-primary',
      type: 'button',
      disabled: true,
      onclick: () => startRun(confirmedTab),
      text: state.starting ? '正在启动…' : PUBLISH_ENABLED ? `发布 ${built.used} 条相似品` : `填写 ${built.used} 条变体`,
    });
    const checkBtn = h('button', {
      class: 'btn btn-icon',
      type: 'button',
      title: '重新检查目标页',
      'aria-label': '重新检查目标页',
      html: icon('refresh'),
      onclick: checkTarget,
    });

    async function checkTarget() {
      confirmedTab = null;
      startBtn.disabled = true;
      checkBtn.disabled = true;
      setStatus(targetHint, '正在检查目标页…');
      try {
        const tab = await resolveTargetTab();
        const result = targetStatus(tab);
        setStatus(targetHint, result.text, result.tone || 'warn');
        if (result.ready) {
          confirmedTab = tab;
          startBtn.disabled = state.starting || !id || !built.used || Boolean(state.run?.running);
        }
      } catch {
        setStatus(targetHint, '无法检查目标页，请重试。', 'error');
      } finally {
        checkBtn.disabled = state.starting;
      }
    }

    if (!state.starting) void checkTarget();
    return h('div', {}, [
      section([
        h('div', { class: 'variant-target' }, [targetHint, checkBtn]),
        h('h2', { class: 'variant-review-heading', text: `${built.used} 条${PUBLISH_ENABLED ? '待发布' : '待填写'}` }),
        h('p', { class: 'variant-source' }, ['源商品 ', h('span', { class: 'mono', text: id })]),
        h('p', { class: 'variant-help', text: PUBLISH_ENABLED
          ? '将逐条填写商品标题、导购短标题和主图，然后自动发布。'
          : '只填写商品标题、导购短标题和主图，发布页会保留供核对。' }),
        unmatchedList(built),
        state.status ? statusLine(state.status.text, state.status.tone) : null,
      ]),
      section([
        h('h2', { class: 'variant-label', text: '配对清单' }),
        reviewList(built),
      ]),
      wizardFoot([
        h('button', { class: 'btn', type: 'button', disabled: state.starting, onclick: () => goTo(PREPARE), text: '返回修改' }),
        startBtn,
      ]),
    ]);
  }

  async function startRun(confirmedTab) {
    if (state.starting || state.run?.running || !confirmedTab) return;
    const built = pair();
    const ids = parseIds(state.sourceId);
    if (ids.length !== 1 || !built.used) {
      goTo(PREPARE);
      return;
    }

    const [id] = ids;
    const previousRun = state.run;
    state.starting = true;
    state.status = { text: '正在连接商品列表页…' };
    draw();

    try {
      const tab = await resolveTargetTab();
      if (!targetStatus(tab).ready || tab.id !== confirmedTab.id || tab.url !== confirmedTab.url) {
        throw new Error('目标页已变化，请核对后再开始。');
      }
      const activeRun = await read(KEYS.variantRun);
      if (activeRun?.running || state.run?.running) {
        state.run = activeRun?.running ? activeRun : state.run;
        state.step = RESULTS;
        state.status = null;
        return;
      }

      await ensureScript(tab.id, { ping: MSG.SIMILAR_PING, file: 'similar.js' });
      const result = await toTab(tab.id, {
        type: MSG.VARIANT_RUN,
        sourceId: id,
        publish: PUBLISH_ENABLED,
        items: built.items,
      }, 20000);
      if (result?.error || !result?.started) throw new Error(result?.error || '页面没有确认启动。');

      // 存储事件可能在启动回执之前到达，优先保留真实批次。
      if (state.run === previousRun) {
        const savedRun = await read(KEYS.variantRun).catch(() => null);
        if (state.run === previousRun) {
          state.run = savedRun && savedRun.runId !== previousRun?.runId
            ? savedRun
            : { running: true, sourceId: id, publish: PUBLISH_ENABLED, items: built.items, results: [] };
        }
      }
      state.successOpen = false;
      state.logOpen = false;
      state.step = RESULTS;
      state.status = null;
    } catch (error) {
      state.status = { text: `无法开始：${error.message}`, tone: 'error' };
    } finally {
      state.starting = false;
      draw();
      if (state.step === RESULTS) focusStep();
    }
  }

  async function stopRun() {
    try {
      const tabId = await read(KEYS.similarListTabId);
      if (!tabId) throw new Error('没有记录到列表页，可能已经关闭。');
      await toTab(tabId, { type: MSG.VARIANT_STOP }, 8000);
      state.status = { text: '已请求停止任务。', tone: 'warn' };
    } catch (error) {
      state.status = { text: `停止失败：${error.message}`, tone: 'error' };
    }
    draw();
  }

  function resultRow(item, filledOnly) {
    const result = item.ok
      ? { text: filledOnly || item.filled ? '已填未发' : '已发布', tone: 'ok' }
      : { text: item.contentIssue ? '待人工处理' : '失败', tone: 'error' };
    return h('li', { class: 'variant-result-row' }, [
      h('span', { class: 'variant-row-number', text: String(item.no || '–') }),
      h('div', {}, [
        h('div', { class: 'variant-result-title', text: item.title || '无标题' }),
        h('div', { class: 'variant-result-image', text: item.image || '未配图' }),
        h('span', { class: `variant-result-status is-${result.tone}`, text: result.text }),
        !item.ok ? h('div', { class: 'variant-result-reason', text: variantFailure(item) }) : null,
      ]),
    ]);
  }

  function stepRun() {
    const run = state.run || {};
    const total = run.items?.length || 0;
    const results = Array.isArray(run.results) ? run.results : [];
    const success = results.filter(item => item.ok);
    const failed = results.filter(item => !item.ok);
    const manual = failed.filter(item => item.contentIssue);
    const remaining = Math.max(0, total - results.length);
    const filledOnly = run.publish === false;
    const heading = run.running ? (filledOnly ? '正在填写' : '正在发布')
      : run.error ? '任务中止'
        : remaining ? '任务已结束'
          : failed.length ? '已完成，有失败项' : '任务完成';
    const progress = h('div', { class: 'progress-bar', role: 'progressbar', 'aria-label': '已返回结果的条数',
      'aria-valuemin': 0, 'aria-valuemax': total || 1, 'aria-valuenow': results.length }, [
      h('div', { class: 'progress-fill', style: `width:${total ? results.length / total * 100 : 0}%` }),
    ]);

    return h('div', {}, [
      section([
        h('h2', { class: 'variant-review-heading', text: heading }),
        run.sourceId ? h('p', { class: 'variant-source' }, ['源商品 ', h('span', { class: 'mono', text: run.sourceId })]) : null,
        h('p', { class: 'variant-run-counts', role: 'status' }, [
          h('span', { text: `${filledOnly ? '已填写' : '已发布'} ${success.length}` }),
          h('span', { text: `失败 ${failed.length}` }),
          remaining ? h('span', { text: `${run.running ? '等待结果' : '未返回结果'} ${remaining}` }) : null,
        ]),
        total ? progress : null,
        run.running && state.progress?.text ? h('p', { class: 'variant-help', text: state.progress.text }) : null,
        run.running ? h('p', { class: 'variant-help', text: '关闭侧栏后任务会继续。运行期间请保留商品列表和任务打开的标签页。' }) : null,
        run.error ? statusLine(run.error, 'error') : null,
        state.status ? statusLine(state.status.text, state.status.tone) : null,
      ]),
      failed.length ? section([
        h('h2', { class: 'variant-label', text: '需要处理' }),
        manual.length ? h('p', { class: 'variant-help', text: `${manual.length} 条需要人工处理。仍保留的发布页可在修正后手动发布，浏览器最多保留最近 4 个。` }) : null,
        h('ul', { class: 'variant-result-list' }, [
          ...manual.map(item => resultRow(item, filledOnly)),
          ...failed.filter(item => !item.contentIssue).map(item => resultRow(item, filledOnly)),
        ]),
      ]) : null,
      results.length ? section([
        h('div', { class: 'variant-copy-actions' }, [
          h('button', { class: 'btn btn-sm', id: 'variant-copy-all',
            onclick: event => copyWithFeedback(event.currentTarget, variantRunText(run)) }, [
            h('span', { class: 'i', html: icon('copy'), 'aria-hidden': 'true' }), '复制全部结果',
          ]),
          failed.length ? h('button', { class: 'btn btn-sm', id: 'variant-copy-failed',
            onclick: event => copyWithFeedback(event.currentTarget, variantRunText(run, true)),
            text: '复制失败项' }) : null,
        ]),
        success.length ? h('details', {
          class: 'variant-disclosure',
          open: state.successOpen,
          ontoggle: event => { state.successOpen = event.currentTarget.open; },
        }, [
          h('summary', { id: 'variant-success-list', text: `${filledOnly ? '已填写' : '已发布'}清单 · ${success.length} 条` }),
          h('ul', { class: 'variant-result-list' }, success.map(item => resultRow(item, filledOnly))),
        ]) : null,
      ]) : null,
      section([
        h('details', {
          class: 'variant-disclosure',
          open: state.logOpen,
          ontoggle: event => { state.logOpen = event.currentTarget.open; },
        }, [
          h('summary', { id: 'variant-log', text: '运行日志' }),
          h('pre', { class: 'diag-box', text: state.debug.slice(-40).join('\n') || '暂无运行日志。' }),
        ]),
      ]),
      wizardFoot([
        run.running
          ? h('button', { class: 'btn', id: 'variant-stop', onclick: stopRun, text: '停止任务' })
          : h('button', { class: 'btn btn-primary', onclick: () => goTo(PREPARE), text: '准备下一批' }),
      ]),
    ]);
  }

  function focusStep() {
    if (!root.isConnected) return;
    root.closest('.content')?.scrollTo(0, 0);
    stepsBox.querySelector('[aria-current="step"]')?.focus({ preventScroll: true });
  }

  function draw() {
    const focusedId = body.contains?.(document.activeElement) ? document.activeElement.id : '';
    clear(stepsBox);
    stepsBox.append(...steps.map((step, index) => h('li', {
      class: index === state.step ? 'is-current' : index < state.step ? 'is-complete' : '',
      'aria-current': index === state.step ? 'step' : null,
      tabindex: index === state.step ? '-1' : null,
    }, [
      h('span', { class: 'variant-step-number', text: String(index + 1), 'aria-hidden': 'true' }),
      h('span', { text: step.title }),
    ])));
    clear(body);
    body.append(state.step === PREPARE ? stepPrepare() : state.step === REVIEW ? stepConfirm() : stepRun());
    if (focusedId) document.getElementById(focusedId)?.focus({ preventScroll: true });
  }

  syncTask(state.run);
  draw();

  if (typeof offChange === 'function') offChange();
  const off = onChange(changes => {
    let dirty = false;
    if (changes[KEYS.variantRun]) {
      state.run = changes[KEYS.variantRun].newValue || null;
      syncTask(state.run);
      dirty = true;
    }
    if (changes[KEYS.variantProgress]) {
      state.progress = changes[KEYS.variantProgress].newValue || null;
      dirty = true;
    }
    if (changes[KEYS.variantDebug]) {
      state.debug = changes[KEYS.variantDebug].newValue || [];
      dirty ||= state.logOpen;
    }
    if (!dirty) return;
    if (typeof root.isConnected === 'boolean' && !root.isConnected) {
      off();
      return;
    }
    if (state.run?.running && !state.starting) state.step = RESULTS;
    if (state.step === RESULTS) draw();
  });
  offChange = off;

  return root;
}
