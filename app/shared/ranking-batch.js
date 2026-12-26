// 每次只处理一页。会话存储在侧栏关闭和 MV3 worker 休眠期间保留，退出浏览器后释放。
import {parseRanking} from './ranking-parser.js';
import {readRankingPage} from './ranking-page.js';

const KEY = 'ranking.currentBatch';
const ALARM = 'ranking.continue';
const fail = code => { throw Object.assign(new Error(code), {code}); };
const load = async () => (await chrome.storage.session.get(KEY))[KEY];
const save = job => chrome.storage.session.set({[KEY]:job});
const reply = job => {
  if (!job) return {ok:true,job:null};
  const {id,status,title,total,size,from,to,next,first,last,count,topics,review,linkStats,error,retries,diagnostics} = job;
  return {ok:true,job:{id,status,title,total,size,from,to,next,first,last,count,topics,review,linkStats,error,retries,diagnostics}};
};

function route(url) {
  const u = new URL(url);
  for (const key of [...u.searchParams.keys()]) if (/^(page|pageNo|currentPage|pageNum|pageIndex)$/i.test(key)) u.searchParams.delete(key);
  return u.pathname + u.search + u.hash.replace(/([?&](?:page|pageNo|currentPage|pageNum|pageIndex)=)\d+/gi,'$1');
}

async function collect(job) {
  const tab = await chrome.tabs.get(job.tabId);
  if (!tab.active || !tab.url?.startsWith('https://compass.jinritemai.com/') || route(tab.url) !== job.route) fail('PAGE_CHANGED');
  if (tab.status === 'loading') fail('NOT_READY');
  const options = {identity:job.identity, source:job.source, target:job.next, size:job.size,
    from:job.from, to:job.to || job.limit || Number.MAX_SAFE_INTEGER};
  const [frame] = await chrome.scripting.executeScript({target:{tabId:job.tabId},world:'ISOLATED',func:readRankingPage,args:[tab.url,options,job.linkMode || 'off']});
  const result = frame?.result;
  if (!result) fail('READ_FAILED');
  job.diagnostics = result.diagnostics || job.diagnostics;
  if (!result.ok) throw Object.assign(new Error(result.code), {code:result.code,diagnostics:result.diagnostics});
  if (result.turning) return;
  const current = await chrome.tabs.get(job.tabId);
  if (!current.active || current.url !== tab.url) fail('PAGE_CHANGED');
  const {table} = result;
  if (job.identity && (table.page !== job.next || table.identity !== job.identity)) fail('FILTER_CHANGED');
  if (job.size && table.size && table.size !== job.size) fail('FILTER_CHANGED');
  return table;
}

// 不用某页的可选列位置去索引其他页：第六个话题、备注等可能仅在个别页出现。
function merge(job, result, picked) {
  const columns = [...job.columns];
  for (const c of result.columns) {
    const previous = columns.find(item=>item.key===c.key);
    if (previous && previous.label !== c.label) fail('FILTER_CHANGED');
    if (!previous) columns.push(c);
  }
  if (columns.length > 256) fail('TOO_LARGE');
  const increment = picked.reduce((n,row)=>n+row.reduce((sum,value)=>sum+value.length,0),0);
  if (job.length+increment > 8000000) fail('TOO_LARGE');
  const index = new Map(result.columns.map((c,i)=>[c.key,i]));
  const extra = columns.length-job.columns.length;
  if (extra) for (const row of job.rows) row.push(...Array(extra).fill(''));
  for (const row of picked) {
    job.rows.push(columns.map(c=>row[index.get(c.key)] ?? ''));
    if (row[index.get('note')]) job.review++;
    for (let n=1;n<=5;n++) if (row[index.get('topic'+n)]) job.topics++;
    job.topics += row[index.get('moreTopics')]?.match(/#/g)?.length || 0;
  }
  job.columns=columns;
  job.length+=increment;
  job.count=job.rows.length;
}

export function acceptPage(job, table) {
  const offset = (table.page-1)*job.size;
  const expected = Math.min(job.size,job.total-offset);
  if (table.page !== job.next || table.rows.length !== expected) fail('STALE_ROWS');
  const parsed = parseRanking({ok:true,table,diagnostics:job.diagnostics});
  if (!parsed.ok) fail(parsed.code);
  const rank = parsed.columns.findIndex(c=>c.key==='rank');
  if (rank < 0 || !parsed.rows.every((row,i)=>row[rank]===String(offset+i+1))) fail('STALE_ROWS');
  // 某些列表先重绘排名，稍后才替换文案和指标。
  const signature = JSON.stringify(table.rows.map(r=>r.values.filter((_,i)=>i!==table.rank)));
  if (signature === job.previous) fail('STALE_ROWS');
  const picked = parsed.rows.filter(row=>Number(row[rank])>=job.from && Number(row[rank])<=job.to);
  if (!picked.length || Number(picked[0][rank]) !== job.from+job.count) fail('STALE_ROWS');
  if (table.page===job.last && job.count+picked.length !== job.to-job.from+1) fail('STALE_ROWS');
  merge(job,parsed,picked);
  if (parsed.linkStats) {
    job.linkStats ||= {direct:0,hover:0,missing:0};
    job.linkChecks ||= [];
    job.linkChecks.push(...(job.diagnostics?.linkChecks || []));
    const link = parsed.columns.findIndex(c=>c.key==='workLink');
    for (const row of picked) {
      const source = table.rows[Number(row[rank])-offset-1];
      job.linkStats[!row[link] ? 'missing' : source.hovered ? 'hover' : 'direct']++;
    }
  }
  job.previous=signature;
  job.source=job.next++;
  job.retries=0;
  job.error='';
  if (job.next>job.last) job.status='done';
}

function initialize(job,table) {
  const {total,page,size,maxVisible,rows} = table;
  if (!Number.isSafeInteger(total) || total<1 || !page || table.rank<0) fail('NO_PAGER');
  const capacity=size || rows.length;
  if (!capacity || Math.ceil(total/capacity)<maxVisible || total<rows.length) fail('NO_PAGER');
  const {from,limit}=job;
  const to=Math.min(limit || total,total);
  if (from>to) fail('BAD_RANGE');
  if (to-from+1>1000) fail('TOO_LARGE');
  Object.assign(job,{total,size:capacity,to,first:Math.ceil(from/capacity),last:Math.ceil(to/capacity)});
}

// 命令与单次翻页串行，暂停/停止只等待当前一次短读取，不会发生旧异步结果覆盖新批次。
export function createRankingBatch() {
  let chain=Promise.resolve(), timer;
  const serial=fn=>{const next=chain.then(fn,fn); chain=next.catch(()=>{}); return next;};
  function schedule(delay=0) {
    clearTimeout(timer);
    timer=setTimeout(()=>serial(tick),delay);
  }
  async function arm() {
    await chrome.alarms.create(ALARM,{periodInMinutes:1});
    schedule();
  }
  async function tick() {
    const job=await load();
    if (job?.status!=='running') { await chrome.alarms.clear(ALARM); return; }
    let delay=350;
    try {
      const table=await collect(job);
      if (!table) {
        // 已点击。下一次只允许读目标页，避免延迟响应导致连续点击两次。
        job.source=null;
        delay=650;
      } else if (!job.size) {
        if (table.page!==1) fail('NO_PAGER');
        initialize(job,table);
        job.next=1;
        job.source=1;
        if (job.first===1) acceptPage(job,table);
        else job.next=2;
      } else if (table.page<job.first) {
        job.source=job.next++;
        job.retries=0;
      } else acceptPage(job,table);
    } catch (e) {
      job.error=typeof e.code==='string' ? e.code : 'READ_FAILED';
      if (['NOT_READY','STALE_ROWS','EMPTY','UNSUPPORTED_LAYOUT','READ_FAILED','PAGE_CHANGED'].includes(job.error) && job.retries<3) {
        job.retries++;
        delay=job.retries*800;
        // 如上一次点击未生效，只能从上一个已核对页重新点击目标页。
        if (!job.source) job.source=job.next===1 ? job.initialPage : job.next-1;
      } else job.status='paused';
    }
    try { await save(job); }
    catch {
      const previous=await load();
      if (previous) await save({...previous,status:'paused',error:'TOO_LARGE'});
      return;
    }
    if (job.status==='running') schedule(delay);
    else await chrome.alarms.clear(ALARM);
  }

  async function command(m) {
    let j=await load();
    if (m.op==='status') return reply(j);
    if (m.op==='start') {
      if (j && ['running','paused'].includes(j.status)) return reply(j);
      const {tabId,from=1,limit=null}=m;
      if (!Number.isSafeInteger(tabId) || tabId<=0) fail('WRONG_PAGE');
      if (!Number.isSafeInteger(from) || from<1 || (limit!==null && (!Number.isSafeInteger(limit)||limit<from))) fail('BAD_RANGE');
      const tab=await chrome.tabs.get(tabId);
      if (!tab.active || !tab.url?.startsWith('https://compass.jinritemai.com/')) fail('WRONG_PAGE');
      j={id:crypto.randomUUID(),status:'running',route:route(tab.url),tabId,from,limit,next:null,source:null,
        linkMode:['direct','off'].includes(m.linkMode) ? m.linkMode : 'auto',
        count:0,topics:0,review:0,retries:0,rows:[],columns:[],length:0};
      const table=await collect(j);
      Object.assign(j,{identity:table.identity,title:table.title,total:table.total,source:table.page,initialPage:table.page,next:1});
      if (Math.min(limit || j.total,j.total)-from+1 > 1000) fail('TOO_LARGE');
      if (from>j.total) fail('BAD_RANGE');
      if (table.page===1) {
        initialize(j,table);
        if (j.first===1) acceptPage(j,table);
        else j.next=2;
      }
      await save(j);
      if (j.status==='running') await arm();
      return reply(j);
    }
    if (!j || j.id!==m.id) fail('PAGE_CHANGED');
    if (m.op==='result') {
      if (!j.count) fail('EMPTY');
      return {ok:true,version:1,title:j.title,page:null,columns:j.columns,rows:j.rows,diagnostics:{...j.diagnostics,linkChecks:j.linkChecks},linkStats:j.linkStats,
        batch:{from:j.from,to:j.to,total:j.total,partial:j.status!=='done'}};
    }
    if (m.op==='resume' && j.status==='paused') {
      j.status='running';j.retries=0;j.error='';
      if (j.source==null) j.source=j.next===1 ? j.initialPage : j.next-1;
      await save(j);await arm();
    } else if ((m.op==='pause' && j.status==='running') || (m.op==='stop' && ['running','paused'].includes(j.status))) {
      j.status=m.op==='pause'?'paused':'stopped';
      clearTimeout(timer);await save(j);await chrome.alarms.clear(ALARM);
    }
    return reply(j);
  }
  return {
    run: m => serial(()=>command(m)),
    onAlarm: alarm=>{ if (alarm.name===ALARM) schedule(); },
  };
}
