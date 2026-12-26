// 只校验侧栏展示契约。页面内容、话题和指标的识别交给采集端。
export const messages = {
  NO_PAGER: '未能确认分页栏、总条数或下一页。请切回第 1 页重试，或使用仅当前页。',
  BAD_RANGE: '请输入有效的起止名次，起始名次不能超过榜单总数。',
  FILTER_CHANGED: '榜单、筛选条件或列已改变。请恢复原条件后继续，或停止后重新采集。',
  STALE_ROWS: '排名不连续或本页与上一页重复。请检查罗盘列表，再继续采集。',
  WRONG_PAGE: '请切到电商罗盘的市场榜单，再试一次。',
  LOGIN_REQUIRED: '请在罗盘登录后重新读取。',
  NOT_READY: '榜单尚未加载完，请稍后重试。',
  EMPTY: '本页没有记录，请调整罗盘筛选条件。',
  PAGE_CHANGED: '读取期间页面发生变化，请在目标榜单重新读取。',
  UNSUPPORTED_LAYOUT: '无法对应表头和数据。可导出诊断文件，帮助适配此榜单。',
  NO_PERMISSION: '请检查扩展对罗盘网站的访问权限，再刷新榜单。',
  TOO_LARGE: '本页数据太多或文字过长，请减少每页条数或调整筛选条件。',
  TIMEOUT: '读取超时，请等榜单加载完再试。',
  READ_FAILED: '读取失败，请刷新榜单后重试。',
  UNAVAILABLE: '未连接到榜单采集模块。请确认已安装带采集后台的版本，再重新加载扩展。',
  INVALID_RESPONSE: '采集结果格式不匹配，已停止导出。请检查扩展版本或导出诊断文件。',
};

// 显式挑选允许导出的结构数据，绝不序列化完整回包或网页文本。
export function diagnostic(code, info) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  return {
    version: 1,
    code: code === 'OK' || (typeof code === 'string' && Object.hasOwn(messages, code)) ? code : 'READ_FAILED',
    layout: ['table', 'split', 'grid'].includes(info?.layout) ? info.layout : 'unknown',
    headerRows: count(info?.headerRows) ? info.headerRows : null,
    columnCount: count(info?.columnCount) ? info.columnCount : null,
    rowCount: count(info?.rowCount) ? info.rowCount : null,
    rowWidths: Array.isArray(info?.rowWidths) ? info.rowWidths.slice(0, 3).filter(count) : [],
    page: count(info?.page) ? info.page : null,
    total: count(info?.total) ? info.total : null,
    pageSize: count(info?.pageSize) ? info.pageSize : null,
    maxVisible: count(info?.maxVisible) ? info.maxVisible : null,
    hasRank: info?.hasRank === true,
    changeReason: ['navigation','target','initial','pagination','board','filters','headers','rowCount','rank','content','workId'].includes(info?.changeReason) ? info.changeReason : null,
    linkChecks: Array.isArray(info?.linkChecks) ? info.linkChecks.slice(0,1000).map(check=>({
      kind: ['label','icon','small','none'].includes(check?.kind) ? check.kind : 'unknown',
      state: ['direct','hover','noControl','ambiguous','conflict','quickOnly','budget','noPopup','unreadable','stale','unbound'].includes(check?.state) ? check.state : 'unknown',
    })) : [],
    trendHints: Array.isArray(info?.trendHints) ? info.trendHints.slice(0,20).filter(s=>['up','down','none','conflict'].includes(s)) : [],
  };
}

export function checkResponse(reply) {
  const fail = (code = 'INVALID_RESPONSE') => ({ report: diagnostic(code, reply?.diagnostics) });
  if (reply == null) return fail('UNAVAILABLE');
  if (reply.version !== 1) return fail();
  if (reply.ok === false) return fail(typeof reply.code === 'string' && Object.hasOwn(messages, reply.code) ? reply.code : 'READ_FAILED');
  const {title, page, columns, rows} = reply;
  if (reply.ok !== true || typeof title !== 'string' || !title.trim() ||
      !(page === null || (Number.isSafeInteger(page) && page > 0)) ||
      !Array.isArray(columns) || !columns.length || !Array.isArray(rows)) return fail();
  if (!rows.length) return fail('EMPTY');
  if (rows.length > 1000 || columns.length > 256) return fail('TOO_LARGE');
  const index = new Map();
  for (const [i, col] of columns.entries()) {
    if (typeof col?.key !== 'string' || !/^[a-zA-Z0-9_]+$/.test(col.key) || index.has(col.key) ||
        typeof col.label !== 'string' || !col.label.trim() || col.label.length > 32767) return fail();
    index.set(col.key, i);
  }
  const topics = ['topic1','topic2','topic3','topic4','topic5'];
  if ((index.has('copy') || index.has('raw')) && !['copy','raw','note',...topics].every(k => index.has(k))) return fail();
  let characters = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== columns.length) return fail();
    for (const value of row) {
      if (typeof value !== 'string') return fail();
      characters += value.length;
      if (value.length > 32767 || characters > 8000000) return fail('TOO_LARGE');
    }
  }
  const get = (row, key) => index.has(key) ? row[index.get(key)] : '';
  const linkStats = index.has('workLink') ? reply.linkStats : null;
  if (index.has('workLink')) {
    if (!['direct','hover','missing'].every(k => Number.isSafeInteger(linkStats?.[k]) && linkStats[k] >= 0) ||
        linkStats.direct + linkStats.hover + linkStats.missing !== rows.length ||
        rows.some(row => get(row,'workLink') && !/^https:\/\/www\.douyin\.com\/video\/[1-9]\d{15,19}$/.test(get(row,'workLink')))) return fail();
  }
  const review = rows.filter(row => get(row, 'note').trim());
  const stamp = new Date().toLocaleDateString('sv-SE').replace(/\D/g, '');
  const name = Array.from(title.trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')).slice(0, 50).join('');
  const batch = reply.batch;
  const scope = !batch ? (page ? `第${page}页` : '当前页') : batch.partial ? '部分'
    : batch.from === 1 && batch.to === batch.total ? '全部' : `第${batch.from}-${batch.to}名`;
  const filename = `${stamp}_${name}_${scope}${batch ? '' : '_'}${rows.length}条.xlsx`;
  return { report: diagnostic('OK', reply.diagnostics), data: {
    title, page, columns, rows, review, get, topics, filename, scope, batch, linkStats, hasCopy: index.has('copy'),
  }};
}
