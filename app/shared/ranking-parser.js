// 将页面快照整理为有序列和纯文本行。按索引保留同名指标，不按账号合并作品。
const topicKeys = ['topic1','topic2','topic3','topic4','topic5'];
const column = (key, label) => ({key, label});
const range = s => s.replace(/(?<=[\d万亿%元件人])\s*([-~～–—])\s*(?=[¥￥\d])/g, '$1');

export function splitTopics(raw, marked = []) {
  const tags = [];
  const notes = [];
  const marks = [...new Set(marked)].filter(t => /^[#＃][^#＃\n]+$/u.test(t)).sort((a,b) => b.length-a.length);
  let copy = '', start = 0;
  for (const match of raw.matchAll(/[#＃]/gu)) {
    const i = match.index;
    const token = marks.find(t => raw.startsWith(t, i)) || raw.slice(i).match(/^[#＃][\p{L}\p{M}\p{N}_]+/u)?.[0];
    if (!token) { notes.push('话题边界待确认'); continue; }
    copy += raw.slice(start, i) + ' ';
    start = i + token.length;
    tags.push(token.slice(1));
    if (/^\p{Extended_Pictographic}/u.test(raw.slice(start))) notes.push('话题后的表情已保留在正文');
  }
  copy = (copy + raw.slice(start)).replace(/[ \t]+/g, ' ').replace(/ +(?=[，。！？、；：]|\p{Extended_Pictographic})/gu, '').trim();
  return { copy, tags, notes };
}

function contentFields(value, content, notes) {
  const {title = '', hints = [], tags = []} = content || {};
  const time = value.match(/(?:^|\s)((?:\d{4}[-/.])?\d{1,2}[-/.]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?)\s*$/);
  let raw = time ? value.slice(0,time.index).trimEnd() : value;
  let author = '', account = '';
  // 保持原文换行；只在标题节点或末尾有发布时间等证据时分离作者区。
  const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(s => s && s !== 'ID');
  const last = lines.at(-1) || '';
  // 只截去尾部元信息，不用拆分后的行重拼原文（可能有空行和缩进）。
  const beforeMeta = raw.slice(0,raw.lastIndexOf(last)).trimEnd();
  const handle = /^(?:抖音号[:：]?\s*)?([A-Za-z0-9_.-]{3,})$/;
  if (time && lines.length >= 3 && handle.test(last)) {
    account = last.match(handle)[1];
    author = lines.at(-2);
    raw = beforeMeta.slice(0,beforeMeta.lastIndexOf(author)).trimEnd();
  } else if (time && lines.length >= 2 && /\s/.test(last) && handle.test(last.split(/\s+/).at(-1))) {
    account = last.split(/\s+/).at(-1);
    author = last.slice(0,-account.length).trim().replace(/抖音号[:：]?$/, '').trim();
    raw = beforeMeta;
  } else if (title && raw.startsWith(title) && title.length < raw.length && !raw.slice(title.length).startsWith('#')) {
    const meta = raw.slice(title.length).replace(/^\s*ID\s*/, '').trim();
    const parts = meta.match(/^(.+?)\s+([a-z0-9_.-]{3,})$/is);
    if (parts && time && !meta.includes('#')) {
      raw = title; author = parts[1]; account = parts[2];
    } else if (time && meta) notes.push('作者信息未能分离');
  }
  if (time && !account && raw.includes('\n')) notes.push('作者信息未能分离');
  if (time && title && raw === title + 'ID') raw = title;
  if (time && raw !== title) raw = raw.replace(/\s+ID\s*$/, '').trim();
  const truncated = /(?:…|\.{3})+$/;
  const prefix = raw.replace(truncated,'').trimEnd();
  const full = hints.filter(s => prefix.length && s.startsWith(prefix) && s.length > prefix.length && !truncated.test(s));
  if (truncated.test(raw) && new Set(full).size === 1) raw = full[0];
  if (!raw || truncated.test(raw)) notes.push('文案可能不完整');
  const parsed = splitTopics(raw,tags);
  notes.push(...parsed.notes);
  const fields = {raw, copy:parsed.copy, author, account, published:time?.[1] || '', moreTopics:parsed.tags.slice(5).map(s=>'#'+s).join(' ')};
  topicKeys.forEach((key,i) => { fields[key] = parsed.tags[i] || ''; });
  return fields;
}

function rankFields(value, markers, hint) {
  const medal = markers.map(s => s.match(/^(?:TOP\s*|第\s*|rank[-_]?)([123])\s*名?$/i)?.[1]).find(Boolean);
  const match = value.match(/^(?:TOP\s*|第\s*)?(\d+)(?:\s*名)?(?=\s|$|新上榜|[↑↓+\-])/i);
  const rank = medal || match?.[1] || '';
  let change = match && (!medal || medal === match[1]) ? value.slice(match[0].length).trim() : value;
  const notes = [];
  if (/^\d+$/.test(change)) {
    const up = markers.some(s => /上升|上涨|↑|(?:^|[-_])up(?:$|[-_])/i.test(s));
    const down = markers.some(s => /下降|下跌|↓|(?:^|[-_])down(?:$|[-_])/i.test(s));
    const direction = hint || (up !== down ? (up ? 'up' : 'down') : '');
    if (direction === 'up' || direction === 'down') change = (direction === 'up' ? '↑' : '↓') + change;
    else if (Number(change)) notes.push('升降方向未知');
  }
  return {rank, change, notes};
}

function ranksOf(table) {
  const {rank, rows, page, size} = table;
  if (rank < 0) return rows.map(() => ({rank:'',change:'',notes:[]}));
  const ranks = rows.map(r => rankFields(r.values[rank],r.markers,r.trend));
  // 首屏前三的奖牌可能只有背景图；要求首屏、容量及后续连续序号均能佐证。
  const firstPage = page === 1 && rows.length >= 5 && (!size || size === rows.length) &&
    ranks.slice(3).every((r,i) => r.rank === String(i+4));
  ranks.forEach((item,i) => {
    if (firstPage && i < 3 && item.rank !== String(i+1)) {
      // 奖牌没有文字时，复制结果可能只剩一个升降数字，不能把它当作名次。
      if (item.rank) {
        item.change = rows[i].values[rank];
        item.notes.push('排名变化待核对');
      }
      item.rank = String(i+1);
      item.notes.push('名次按首屏顺序补录');
    }
    if (!item.rank) item.notes.push('名次未识别');
  });
  return ranks;
}

const linkReasons = {
  noControl:'未识别到 ID 按钮', ambiguous:'无法确定哪个是 ID 按钮', conflict:'检测到多个作品 ID',
  quickOnly:'仅快速读取，未悬停', budget:'本页悬停时间已用完', noPopup:'悬停后未检测到提示框',
  unreadable:'提示框中未识别到作品 ID', stale:'提示框未更新或 ID 重复', unbound:'无法确认提示框属于本行',
};

export function parseRanking(snapshot) {
  const {diagnostics, table} = snapshot;
  const reject = code => ({ok:false, version:1, code, diagnostics});
  if (!snapshot.ok) return reject(snapshot.code);
  const {title,page,headers,rows,info,rank} = table;
  if (!rows.length) return reject('EMPTY');
  if (rows.some(r => r.values.length !== headers.length)) return reject('UNSUPPORTED_LAYOUT');
  const ranks = ranksOf(table);
  const linkStats = info >= 0 && table.links ? {direct:0,hover:0,missing:0} : null;
  const product = headers.findIndex(h => /^关联商品(?:信息)?$/.test(h.leaf.replace(/\s/g,'')));
  const records = rows.map((r,i) => {
    const {rank:position,change,notes} = ranks[i];
    const amount = change.match(/[\d,]+/)?.[0]?.replace(/,/g,'') || '';
    const trend = /新上榜|新入榜/.test(change) ? '新上榜' : /上升|上涨|[↑▲+]/.test(change) ? '上升'
      : /下降|下跌|[↓▼−-]\s*\d/.test(change) ? '下降' : change === '0' || /持平/.test(change) ? '持平'
      : amount ? '未知' : change;
    const fields = {rank:position, trend, amount};
    if (info >= 0) Object.assign(fields,contentFields(r.values[info], r.content, notes));
    if (linkStats) {
      const valid = typeof r.workId === 'string' && /^[1-9]\d{15,19}$/.test(r.workId);
      fields.workLink = valid ? `https://www.douyin.com/video/${r.workId}` : '';
      if (!valid) notes.push('未获取作品链接' + (Object.hasOwn(linkReasons,r.linkState) ? '：'+linkReasons[r.linkState] : ''));
      linkStats[!valid ? 'missing' : r.hovered ? 'hover' : 'direct']++;
    }
    r.values.forEach((s,j) => { fields['field_'+j] = range(s); });
    fields.product = r.values[product] || '';
    fields.note = [...new Set(notes)].join(' · ');
    return fields;
  });
  const columns = [];
  if (rank >= 0) columns.push(column('rank','排名'));
  if (linkStats) columns.push(column('workLink','作品链接'));
  if (info >= 0) {
    columns.push(column('copy','纯文案'), ...topicKeys.map((k,i)=>column(k,'话题'+(i+1))));
    if (records.some(r=>r.moreTopics)) columns.push(column('moreTopics','其他话题'));
    columns.push(column('author','作者昵称'),column('account','作者账号'),column('published','发布时间'));
  }
  headers.forEach(({label},i) => {
    if (linkStats && i === table.idColumn) return;
    if (i !== info && i !== rank && (info < 0 || i !== product)) columns.push(column('field_'+i,label));
  });
  if (rank >= 0 && (info >= 0 || records.some(r=>r.trend))) columns.push(column('trend','排名趋势'),column('amount','变化名次'));
  if (info >= 0 && product >= 0) columns.push(column('product',headers[product].label));
  if (info >= 0) columns.push(column('raw',headers[info].label+'（原始文案）'));
  if (info >= 0 || records.some(r=>r.note)) columns.push(column('note','核对备注'));
  if (columns.length > 256 || columns.some(c => c.label.length > 32767)) return reject('TOO_LARGE');
  let length = 0;
  const result = records.map(fields => columns.map(c => fields[c.key]));
  for (const row of result) for (const value of row) {
    length += value.length;
    if (value.length > 32767 || length > 8000000) return reject('TOO_LARGE');
  }
  return {ok:true,version:1,title,page,columns,rows:result,diagnostics,linkStats};
}
