// 商品体检：所有合并、默认选择及最终交接都以同批次的完整名单为依据。
import { detectHeader, pickColumns } from './diagnose.js';

export const GROUPS = { bothLow: '双低', lowOrders: '低转化', lowClicks: '低点击', bothHigh: '双高' };
export const INITIAL = { age: 7, period: 30, clicks: 10, orders: 1 };
export const JOB = 'diagnoseBatchV2', PREF = 'diagnoseRulesV2';
export const DATE_BASIS = 'all.created';
export const needsDateRescan = j => !!j && j.status!=='sent' && j.dateBasis!==DATE_BASIS;
export const chunk = (job, source, page) => 'diagnosePage.' + job.id + '.' + source + '.' + page;
export async function scanRows(job, source, local = chrome.storage.local) {
  const keys = Array.from({length:job[source].page}, (_,i)=>chunk(job,source,i+1));
  const data = await local.get(keys);
  return keys.flatMap(k=>{if (!Array.isArray(data[k])) throw Error('本批已保存的页面不完整，请重新体检'); return data[k];});
}
export const validId = id => typeof id === 'string' && /^\d{15,20}$/.test(id);
export const shopKey = s => String(s || '').trim().replace(/\s+/g, '').toLowerCase();
export function sameShop(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id) return a.id === b.id;
  return !!shopKey(a.name) && shopKey(a.name) === shopKey(b.name);
}
export function rules(input = {}) {
  const out = {};
  for (const key of Object.keys(INITIAL)) {
    const n = Number(input[key] ?? INITIAL[key]);
    if ((input[key] != null && !['string','number'].includes(typeof input[key])) ||
        String(input[key] ?? INITIAL[key]).trim() === '' || !Number.isSafeInteger(n) || n < 0 ||
        (key === 'age' && (n < 1 || n > 3650)) || (key === 'period' && ![7, 30].includes(n))) throw Error('上架天数须为 1–3650 的整数，周期须为 7 或 30 天，门槛须为非负整数');
    out[key] = n;
  }
  return out;
}
export function day(value) {
  const s = String(value ?? '').trim();
  const m = /^(\d{4})(?:[-/.年](\d{1,2})[-/.月](\d{1,2})日?|(\d{2})(\d{2}))(?=$|[ T])/.exec(s);
  if (!m) return '';
  const iso = [m[1], (m[2] || m[4]).padStart(2,'0'), (m[3] || m[5]).padStart(2,'0')].join('-');
  const d = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(+d) && d.toISOString().slice(0,10) === iso ? iso : '';
}
export const todayCN = (now = Date.now()) => new Date(now + 8 * 3600000).toISOString().slice(0,10);
export const days = (start, end) => (Date.parse(end) - Date.parse(start)) / 86400000;
export function count(value) {
  const text = String(value ?? '').trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(text)) return null;
  const n = Number(text.replace(/,/g, ''));
  return Number.isSafeInteger(n) ? n : null;
}
export function dateRange(text) {
  const dates = String(text || '').match(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\b\d{8}\b/g) || [];
  return dates.length === 2 && dates.every(s => day(s)) ? dates.map(s => day(s)).join('/') : '';
}
export function validRange(range, period) {
  const parts = String(range || '').split('/');
  return parts.length === 2 && parts.every(s => !!s && day(s) === s) &&
    [7,30].includes(period) && days(parts[0],parts[1]) + 1 === period;
}
export function emptyScan() { return { page: 0, count: 0, total: null, pageSize: null, done: false, scope: 'all' }; }
// Fixed field order: storage round-trips need not preserve object key order.
export const rowSignature = r => JSON.stringify([r.name || '',r.state,r.date,r.clicks,r.orders,r.exposure,
  r.buyers,r.amount,r.ctr,r.clickPayRate,r.shopId]);

// A missing button, an unparseable total or an early last page are never an empty shop.
export function acceptPage(scan, p, seen) {
  if (scan.done || p.page !== scan.page + 1) throw Error('页码不连续，不能核对完整名单');
  if (!Array.isArray(p.rows) || typeof p.last !== 'boolean' ||
      (p.total !== null && (!Number.isSafeInteger(p.total) || p.total < 0))) throw Error('无法确认分页边界或总数');
  if ((scan.page && p.total !== scan.total) || (p.page === 1 && !p.first)) throw Error('首页或分页总数变化，请重新采集');
  const size=p.pageSize ?? null;
  if(size!==null && (!Number.isSafeInteger(size) || size<1))throw Error('无法确认每页条数');
  if(scan.page && scan.pageSize!=null && scan.pageSize!==size)throw Error('采集中每页条数发生变化，请重新采集');
  if (!p.rows.length && !(p.page === 1 && p.empty && p.last && (p.total === 0 || p.total === null))) throw Error('列表为空但页面没有确认全店零条');
  const local = new Map(), unique=[];
  for (const row of p.rows) {
    if (!validId(row.id)) throw Error('存在未识别的商品 ID');
    const sig=rowSignature(row), existing=local.get(row.id) ?? seen.get(row.id);
    if (existing!==undefined) {
      if (existing!==sig) throw Error('同一商品出现不同数据，请重读完整汇总');
      continue;
    }
    local.set(row.id,sig);unique.push(row);
  }
  if (p.rows.length && !unique.length) throw Error('本页商品全部重复，未确认实际翻页');
  const n = scan.count + local.size;
  const expected=size!==null && p.total!==null?Math.min(size,p.total-(p.page-1)*size):
    p.last && p.total!==null?p.total-scan.count:!p.last?size:null;
  if(expected!==null && local.size!==expected)
    throw Error('第 '+p.page+' 页新增 '+local.size+' 条，应有 '+expected+' 条'+(p.total==null?'':'（列表共 '+p.total+' 条）')+'，未计入本页');
  if (p.total !== null && (n > p.total || (p.last ? n !== p.total : n >= p.total)))
    throw Error('第 '+p.page+' 页累计 '+n+' 条，列表共 '+p.total+' 条，分页边界与总数不符');
  for (const [id,sig] of local) seen.set(id,sig);
  return {page:p.page,count:n,total:p.total,pageSize:size,done:p.last,rows:unique};
}
export function classify(clicks, orders, r) {
  return clicks < r.clicks ? (orders < r.orders ? 'bothLow' : 'lowClicks') : (orders < r.orders ? 'lowOrders' : 'bothHigh');
}
export function evaluate(job, roster, metrics, saleRows=[]) {
  if (job.dateBasis!==DATE_BASIS || job.roster?.scope!=='all') throw Error('需重新读取商品管理「全部」的创建时间');
  const a=job.shop, b=job.metricShop;
  if (!job.roster?.done || !job.compass?.done || (job.compass.scope && job.compass.scope!=='all') ||
      ((a?.id && b?.id || a?.name && b?.name) && !sameShop(a,b)) ||
      !validRange(job.range, job.rules.period) ||
      roster.length !== job.roster.count || metrics.length !== job.compass.count) throw Error('店铺、周期或两份完整名单尚未核实');
  const report = new Map(metrics.map(r => [r.id,r]));
  const group = Object.fromEntries(Object.keys(GROUPS).map(k=>[k,[]]));
  const issues = [], skipped = { status:0, age:0 };
  if (metrics.some(r=>!validId(r.id)) || roster.some(r=>!validId(r.id))) throw Error('名单含无效的商品 ID');
  if (report.size !== metrics.length || new Set(roster.map(r=>r.id)).size !== roster.length) throw Error('名单含重复商品 ID');
  let sale;
  if(job.sale){
    sale=new Map(saleRows.map(r=>[r.id,r.state]));
    if(!job.sale.done || job.sale.scope!=='sale' || saleRows.length!==job.sale.count || sale.size!==saleRows.length)
      throw Error('售卖中名单尚未完整核对');
  }
  for (const r of roster) {
    const m = report.get(r.id);
    const fail = reason => issues.push({id:r.id, name:r.name, reason});
    const state=sale && r.state!=='off' ? (sale.get(r.id) ?? 'off') : r.state;
    if (state === 'off') { skipped.status++; continue; }
    if (state !== 'sale') { fail('在售状态未确认'); continue; }
    const created=day(r.date);
    if (!created) { fail('商品管理「全部」缺少有效的创建时间'); continue; }
    const age = days(created, job.day);
    if (age < job.rules.age) { skipped.age++; continue; }
    const clicks = m ? count(m.clicks) : 0, orders = m ? count(m.orders) : 0;
    if (clicks === null || orders === null) { fail('点击人数或订单数未读到'); continue; }
    const key = m ? classify(clicks, orders, job.rules) : 'bothLow';
    const exposure = count(m?.exposure) ?? 0, buyers = m ? count(m.buyers) : 0;
    group[key].push({id:r.id, name:r.name || m?.name || '', age, clicks, orders, exposure, buyers,
      amount:m ? decimal(m.amount) : 0, ctr:decimal(m?.ctr) ?? (exposure > 0 ? clicks / exposure : null),
      clickPayRate:clicks > 0 ? decimal(m?.clickPayRate) ?? (buyers ?? orders) / clicks : null, noData:!m});
  }
  group.bothLow.sort((a,b)=>Number(b.noData)-Number(a.noData) || a.clicks-b.clicks || b.age-a.age);
  group.lowOrders.sort((a,b)=>b.clicks-a.clicks || a.orders-b.orders);
  return {group,issues,skipped};
}
export async function resultFor(job,local=chrome.storage.local) {
  const [roster,metrics,sale]=await Promise.all([scanRows(job,'roster',local),scanRows(job,'compass',local),
    job.sale?scanRows(job,'sale',local):[]]);
  return evaluate(job,roster,metrics,sale);
}
export function picked(result, overrides = {}) {
  return Object.entries(result.group).flatMap(([k,rows])=>rows.filter(r=>k !== 'bothHigh' &&
    (overrides[r.id]?.group === k ? overrides[r.id].on : k === 'bothLow')).map(r=>r.id));
}
export function handoffIds(ids, fresh) {
  const map = new Map(fresh.map(r=>[r.id,r.state]));
  return [...new Set(ids)].filter(id => {
    if (map.has(id) && !['sale','off'].includes(map.get(id))) throw Error('所选商品的在售状态仍未确认，请重试');
    return map.get(id) === 'sale';
  });
}

function decimal(value, rate=false) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  const text = String(value ?? '').trim().replace(/,/g,'');
  const m = /^(?:[¥￥]\s*)?(\d+(?:\.\d+)?|\.\d+)\s*(%|％|元)?$/.exec(text);
  if (!m || (m[2] && m[2] !== '元' && !rate)) return null;
  const n=Number(m[1]);
  return Number.isFinite(n) ? (rate && /[%％]/.test(m[2]) ? n/100 : n) : null;
}

// In fallback the official workbook is the whole Compass source; partial API pages are not its index.
export function workbookRows(sheets, proof) {
  if (!proof || ![7,30].includes(proof.period) || (proof.range && !validRange(proof.range,proof.period)) ||
      (!proof.fallback && (!proof.range || !Number.isSafeInteger(proof.total) || proof.total < 1)))
    throw Error('请先确认本批罗盘的统计周期');
  const tables = [];
  for (const sheet of sheets || []) {
    const rows = sheet.rows || [], { index } = detectHeader(rows), header = rows[index] || [], c = pickColumns(header);
    if ([c.id,c.clicks,c.orders].some(n=>n < 0)) continue;
    // An empty export can still prove its dates with the statistics caption above the header.
    const caption = rows.slice(0,index).map(r=>r.join(' ')).filter(t=>/统计周期|统计时间|日期范围/.test(t)).map(dateRange).find(Boolean);
    let fileRange = '';
    const checkRange = period => {
      if (!validRange(period,proof.period) || (proof.range && period!==proof.range) || (fileRange && period!==fileRange))
        throw Error('明细统计日期与本批罗盘不一致');
      fileRange = period;
    };
    if (caption) checkRange(caption);
    const out = [], ids = new Set();
    const dimensions=header.flatMap((v,i)=>['载体','终端类型','品类','自营/合作','渠道','流量来源'].includes(String(v).trim())?[i]:[]);
    for (const row of rows.slice(index + 1)) {
      if (!row.some(v=>String(v ?? '').trim())) continue;
      const id = typeof row[c.id] === 'string' ? row[c.id].trim() : '';
      if (!validId(id) || ids.has(id)) throw Error('明细含无效或重复的商品 ID，请使用按商品汇总的原表');
      checkRange(String(row[c.period] ?? '').trim() ? dateRange(row[c.period]) : caption);
      if (!proof.fallback && dimensions.some(i=>!/^(全部|全店|合计|所有)$/.test(String(row[i]||'').trim()))) throw Error('明细含渠道或品类筛选，请导出全店商品汇总');
      const clicks=count(row[c.clicks]), orders=count(row[c.orders]), exposure=count(row[c.exposure]), buyers=count(row[c.buyers]);
      ids.add(id); out.push({id,name:String(row[c.name] || '').slice(0,160),clicks,orders,exposure,buyers,amount:decimal(row[c.amount]),
        ctr:decimal(row[c.ctr],true) ?? (exposure > 0 && clicks!==null ? clicks/exposure : null),
        clickPayRate:clicks > 0 ? decimal(row[c.clickPayRate],true) ?? (buyers ?? orders ?? 0)/clicks : null});
    }
    if (!fileRange) throw Error('明细缺少可核对的统计周期');
    if (!proof.fallback && (out.length !== proof.total || !proof.ids?.length || proof.ids.some(id=>!ids.has(id))))
      throw Error('明细商品与本次罗盘页面不一致');
    tables.push(out);
  }
  if (tables.length !== 1) throw Error('请选择只包含一张商品汇总明细、含统计周期和必要指标的官方原表');
  return tables[0];
}
