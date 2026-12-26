import { h, clear } from '../../shared/dom.js';
import { activeTab, toBackground } from '../../../core/message-bus.js';
import { copyWithFeedback } from '../../shared/clipboard.js';
import { downloadText, downloadBlob } from '../../shared/download.js';
import { workbookBlob } from '../../shared/workbook.js';
import { stepper, wizardFoot, sectionTitle, statusLine, runningBar, kvRow } from './wizard.js';
import { checkResponse, messages, diagnostic } from './ranking-response.js';

const button = (text, onclick, style = '') => h('button', { type: 'button', class: `btn ${style}`, text, onclick });

function record(data, row, position) {
  const value = key => data.get(row, key);
  const rank = value('rank');
  const tags = data.topics.map(value).filter(Boolean);
  const overview = data.hasCopy ? value('copy') || (tags.length ? '仅含话题' : '未获取纯文案')
    : data.columns.flatMap(({key}, i) => key !== 'rank' && key !== 'note' && row[i] ? [row[i]] : []).slice(0, 2).join(' · ');
  const details = h('details', {}, [h('summary', { text: '查看全部字段' })]);
  // 只有用户展开时才创建长表格，避免宽榜单占满侧栏。
  details.addEventListener('toggle', () => {
    if (!details.open || details.querySelector('dl')) return;
    details.append(h('dl', {}, data.columns.flatMap(({label}, i) => [
      h('dt', { text: label }), h('dd', { text: row[i] || '—' }),
    ])));
  });
  return h('li', {}, [
    h('div', { class: 'ranking-byline' }, [
      h('strong', { text: rank ? `排名 ${rank}` : `本页第 ${position + 1} 条` }),
      value('trend') ? h('span', { text: `${value('trend') === '未知' ? '方向未知' : value('trend')} ${value('amount')}` }) : null,
      h('span', { text: value('author') }), h('span', { text: value('published') }),
    ]),
    h('p', { text: overview }),
    tags.length ? h('p', { class: 'ranking-tags', text: tags.map(tag => `#${tag}`).join('  ') }) : null,
    value('note') ? h('p', { class: 'ranking-note', text: value('note') }) : null,
    details,
  ]);
}

export function render(ctx, feature) {
  const root = h('div', { class: 'ranking-flow' });
  let step = 0, busy = false, onlyReview = false;
  let data, report, job, poll;
  let mode = 'all', from = '1', to = '200', revision = 0;
  let getLinks = true, quickOnly = false;
  const linkMode = () => !getLinks ? 'off' : quickOnly ? 'direct' : 'auto';
  const linkSummary = stats => kvRow('作品链接', `直接 ${stats.direct} · 悬停 ${stats.hover} · 未获取 ${stats.missing}`);
  const live = () => job && ['running','paused'].includes(job.status);
  const request = (op, args = {}) => toBackground({type: 'RANKING_BATCH', version:1, op, id:job?.id, ...args},22000);

  function watch() {
    clearTimeout(poll);
    if (job?.status === 'running') poll = setTimeout(() => {
      if (root.isConnected) sync();
    }, 650);
  }

  async function result(partial = false) {
    const {data: snapshot, report: info} = checkResponse(await request('result'));
    if (!snapshot) throw Error(messages[info.code]);
    if (partial) {
      downloadBlob(snapshot.filename,workbookBlob(snapshot.columns,snapshot.rows));
      ctx.toast('已发起下载，采集进度不受影响');
    } else {
      data=snapshot; report=info; onlyReview=false;
      go(1);
    }
  }

  async function sync(op = 'status', args = {}) {
    const token = ++revision;
    clearTimeout(poll);
    try {
      const response = await request(op, args);
      if (revision !== token) return;
      if (!response?.ok) {
        report = diagnostic(response?.code || 'UNAVAILABLE',response?.diagnostics);
        draw();
        return;
      }
      const previous = job;
      job = response.job;
      if (!job) return;
      if (job.status === 'done' && (previous?.status === 'running' || op === 'start')) await result();
      else if (op !== 'status' || JSON.stringify(previous)!==JSON.stringify(job)) draw();
    } catch (e) {
      if (revision === token) {
        if (op !== 'status') ctx.toast(e.message,'error');
        else if (job) ctx.toast('暂时无法更新进度，正在重连','error');
      }
    } finally {
      if (revision === token) watch();
    }
  }

  async function startBatch() {
    if (busy || live()) return;
    if (mode==='current') return read();
    const start = mode==='custom' ? Number(from) : 1;
    const limit = mode==='custom' ? Number(to) : mode==='all' ? null : Number(mode);
    if (!Number.isSafeInteger(start) || start<1 || (limit!==null && (!Number.isSafeInteger(limit) || limit<start))) {
      report=diagnostic('BAD_RANGE');draw();return;
    }
    busy=true; data=report=job=undefined; revision++; draw();
    try {
      const tab=await activeTab();
      if (!tab?.id || !tab.url?.startsWith('https://compass.jinritemai.com/')) report=diagnostic('WRONG_PAGE');
      else await sync('start',{tabId:tab.id,from:start,limit,linkMode:linkMode()});
    } catch { report=diagnostic('UNAVAILABLE'); }
    finally { busy=false; draw(); }
  }

  function scopeForm() {
    const select = h('select',{class:'input','aria-label':'采集范围',disabled:busy,
      onchange:e=>{ mode=e.target.value;report=undefined;draw();root.querySelector('select').focus(); }},
      [['all','全部榜单'],['current','仅当前页'],['50','前 50 名'],['100','前 100 名'],['custom','自定义排名']]
        .map(([value,text])=>h('option',{value,selected:mode===value,text})));
    const quick = h('input',{type:'checkbox',checked:quickOnly,disabled:busy || !getLinks,
      onchange:e=>{ quickOnly=e.target.checked; updateHint(); }});
    const links = h('input',{type:'checkbox',checked:getLinks,disabled:busy,
      onchange:e=>{ getLinks=e.target.checked; quick.disabled=!getLinks; updateHint(); }});
    const hint = h('div',{class:'setting-desc'});
    function updateHint() {
      hint.textContent = !getLinks ? '不添加作品链接列。' : quickOnly ? '跳过悬停，读不到的链接留空。' : '内容榜会自动悬停补取链接，请将鼠标移出榜单。';
    }
    updateHint();
    return h('div',{class:'ranking-scope'},[
      select,
      mode==='custom' ? h('div',{class:'ranking-range'},[
        h('input',{class:'input',type:'number',min:1,value:from,'aria-label':'开始排名',oninput:e=>{from=e.target.value;}}),'至',
        h('input',{class:'input',type:'number',min:1,value:to,'aria-label':'结束排名',oninput:e=>{to=e.target.value;}}),
      ]) : null,
      h('div',{class:'setting-desc',text:mode==='current' ? '只读当前页，不翻页。' : '从第 1 页开始自动翻页。请保持罗盘标签在前台，不要更改筛选。'}),
      h('div',{class:'ranking-tools'},[
        h('label',{class:'check-row'},[links,'获取作品链接']),
        h('label',{class:'check-row'},[quick,'仅快速读取']),
      ]), hint,
    ]);
  }

  function progress() {
    const paused=job.status==='paused';
    const total=job.to ? job.to-job.from+1 : job.total;
    const where=job.last ? `第 ${Math.min(job.next,job.last)} / ${job.last} 页` : '正在定位首页';
    root.append(sectionTitle(job.title,paused?'采集已暂停':'正在自动翻页'),
      h('div',{class:'card'},[
        h('div',{class:'ranking-count'},[h('strong',{text:`${job.count} / ${total} 条`}),h('span',{text:where})]),
        h('progress',{max:total,value:job.count,'aria-label':'已采集条数'}),
        job.linkStats ? linkSummary(job.linkStats) : null,
        kvRow('已提取话题',`${job.topics} 个`),kvRow('待核对',`${job.review} 条`),
      ]));
    if (job.error) root.append(statusLine((paused?'':`重试 ${job.retries}/3 · `)+(messages[job.error] || messages.READ_FAILED),'warn'));
    else root.append(statusLine(paused?'回到原榜单后可继续采集。':'关闭侧栏不影响采集。请保持榜单标签在前台。'));
    if (job.count) root.append(button(`导出已采集数据（${job.count} 条）`,()=>result(true).catch(e=>ctx.toast(e.message,'error')),'btn-ghost'));
    if (paused && job.error) { report=diagnostic(job.error,job.diagnostics);root.append(diagnostics()); }
    root.append(wizardFoot([button('停止采集',()=>sync('stop')),button(paused?'继续采集':'暂停采集',()=>sync(paused?'resume':'pause'),'btn-primary')]));
  }

  function go(next) {
    step = next;
    draw();
    const view = root.closest?.('#view');
    if (view) view.scrollTop = 0;
  }

  async function read() {
    if (busy) return;
    busy = true;
    revision++;
    data = report = job = undefined;
    onlyReview = false;
    draw();
    try {
      const tab = await activeTab();
      if (!tab?.id || !tab.url?.startsWith('https://compass.jinritemai.com/')) {
        report = diagnostic('WRONG_PAGE');
        return;
      }
      const reply = await toBackground({ type: 'RANKING_READ_PAGE', version: 1, tabId: tab.id, linkMode: linkMode() }, 22000);
      const current = await activeTab();
      if (current?.id !== tab.id || current.url !== tab.url) report = diagnostic('PAGE_CHANGED');
      else ({ data, report } = checkResponse(reply));
    } catch (error) {
      report = diagnostic(error.message?.includes('超时') ? 'TIMEOUT' : 'UNAVAILABLE');
    } finally {
      busy = false;
      go(data ? 1 : 0);
    }
  }

  function diagnostics() {
    return button('导出诊断文件', () => {
      try {
        downloadText('榜单结构诊断.json', JSON.stringify(report, null, 2), { mime: 'application/json', bom: false });
      } catch { ctx.toast('诊断文件下载失败，请重试', 'error'); }
    }, 'btn-sm btn-ghost');
  }

  function save() {
    try {
      const blob = workbookBlob(data.columns, data.rows);
      downloadBlob(data.filename, blob);
      ctx.toast('已发起下载，请在浏览器下载列表查看');
    } catch { ctx.toast('表格生成失败，请减少每页条数后重试', 'error'); }
  }

  function draw() {
    clear(root);
    root.append(stepper({ steps: feature.steps, current: step, locked: busy, onJump: go }));
    if (step === 0) {
      if (live()) return progress();
      root.append(sectionTitle('识别当前榜单', '在电商罗盘「市场」里选好榜单、行业和日期，等列表加载完成。'),
        scopeForm(),
        h('div', { class: 'card' }, [
          kvRow('导出内容', '按页面实际表头保留各项指标'),
          kvRow('内容榜单', '另列纯文案、话题 1–5、作者和原文'),
        ]));
      if (busy) root.append(runningBar(), statusLine('正在读取当前榜单，请保持页面不变。'));
      else if (report && report.code !== 'OK') {
        root.append(statusLine(messages[report.code], 'error'));
        if (!['WRONG_PAGE', 'EMPTY', 'UNAVAILABLE', 'LOGIN_REQUIRED'].includes(report.code)) root.append(diagnostics());
      }
      if (data) root.append(button(`返回上次结果（${data.rows.length} 条）`, () => go(1), 'btn-ghost'));
      else if (job?.count) root.append(button(`查看${job.status==='done'?'上次':'部分'}结果（${job.count} 条）`,()=>result().catch(e=>ctx.toast(e.message,'error')),'btn-ghost'));
      const label = mode === 'current' ? (data ? '重新读取当前页' : '识别当前榜单') : '开始采集';
      const start = button(busy ? '读取中…' : label, startBatch, 'btn-primary');
      start.disabled = busy;
      root.append(wizardFoot([start]));
      return;
    }

    const { title, page, rows, columns, review, get, filename } = data;
    const scope = data.batch ? (data.batch.partial ? '部分结果' : data.scope) : '本页';
    const summary = `${page ? `第 ${page} 页` : scope} · ${rows.length} 条 · ${columns.length} 列`;
    root.append(sectionTitle(title, summary));
    if (data.linkStats) root.append(linkSummary(data.linkStats));
    if (step === 1) {
      const bar = h('div', { class: 'ranking-tools' });
      if (review.length) bar.append(button(onlyReview ? '显示全部' : `只看待核对（${review.length}）`, () => {
        onlyReview = !onlyReview;
        draw();
      }, 'btn-sm'));
      bar.append(diagnostics());
      const list = h('ol', { class: 'ranking-list' });
      const visible = new Set(onlyReview ? review : rows);
      rows.forEach((row, i) => { if (visible.has(row)) list.append(record(data, row, i)); });
      root.append(bar, list, wizardFoot([
        button('重新选择', () => go(0)),
        button(`导出${data.batch?'':'本页'} ${rows.length} 条`, () => go(2), 'btn-primary'),
      ]));
    } else {
      root.append(h('div', { class: 'card' }, [
        kvRow('文件名', filename),
        kvRow('待核对', `${review.length} 条`),
        kvRow('导出范围', `${scope} ${rows.length} 条，包含待核对项`),
      ]));
      if (data.hasCopy) {
        const copies = rows.map(row => get(row, 'copy')).filter(text => text.trim());
        if (copies.length) root.append(button(`复制纯文案（${copies.length} 条）`, e =>
          copyWithFeedback(e.currentTarget, copies.join('\n')), 'btn-ghost'));
      }
      root.append(wizardFoot([button('返回核对', () => go(1)), button('下载 Excel', save, 'btn-primary')]));
    }
  }
  draw();
  if (chrome.storage?.session) void sync();
  return root;
}
