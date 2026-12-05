import { JOB, PREF, DATE_BASIS, needsDateRescan, chunk, rules, emptyScan, acceptPage, evaluate, resultFor, picked,
  scanRows, validId, rowSignature, day, todayCN, workbookRows } from './health.js';
import { compassDateParams, fetchRosterPageInPage, fetchCompassPageInPage } from './health-api.js';
import { ensureScript } from '../../core/page-bridge.js';
import { MSG, toTab } from '../../core/message-bus.js';
import { DEFAULT_COLUMNS } from './compass-export.js';

const routes = { roster:'https://fxg.jinritemai.com/ffa/g/list', compass:'https://compass.jinritemai.com/shop/commodity/product-list' };
const ALARM = 'diagnose-wakeup', TAB = 'healthOwned.', FILE_CHUNK_SIZE = 20;
const SHOP_ERROR = '商品管理与电商罗盘当前登录的不是同一家店铺，请切回同店后重试';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const value = async key => (await chrome.storage.local.get(key))[key];
const live = j => j && (j.status === 'running' || j.status === 'checking' || (j.status === 'file' && !j.roster.done));
const sourceOf = j => j.recheck ? 'recheck' : !j.roster.done ? 'roster' : 'compass';
const seenCache = new Map();

function batch(id, config, windowId, hint, batchDay=todayCN()) {
  return { id, dateBasis:DATE_BASIS, status:'running', day:batchDay, range:compassDateParams(config.period,batchDay).range,
    rules:config, windowId, hint:String(hint || '').trim().slice(0,64), shop:{id:'',name:''}, metricShop:{id:'',name:''},
    roster:emptyScan(), compass:emptyScan(), overrides:{}, retries:{}, origin:'api', note:'', fetchedAt:null };
}
async function save(j, extra = {}) {
  j.updated = Date.now();
  await chrome.storage.local.set({...extra,[JOB]:j});
}
async function clearPages(prefix = 'diagnosePage.') {
  const local = chrome.storage.local;
  const keys = (local.getKeys ? await local.getKeys() : Object.keys(await local.get(null))).filter(k => k.startsWith(prefix));
  if (keys.length) await local.remove(keys);
}
const urlOf = t => { try { return new URL(t?.pendingUrl || t?.url); } catch { return null; } };
const sameOrigin = (t,kind) => urlOf(t)?.origin === new URL(routes[kind]).origin;
const productList = t => sameOrigin(t,'compass') && /\/(?:commodity(?:\/list)?|product[-_/]list)\/?$/i.test(urlOf(t).pathname);

// Only tabs created here are entered in session storage. A reused tab is never navigated or closed by collection.
async function tabFor(j, kind, preferList = false) {
  const key = TAB+j.id+'.'+kind;
  const fits = t => t && t.windowId === j.windowId && sameOrigin(t,kind);
  const owned = (await chrome.storage.session.get(key))[key];
  if (owned != null) {
    const t = await chrome.tabs.get(owned).catch(()=>null);
    if (fits(t) && (!preferList || productList(t))) return owned;
  }
  const matches = (await chrome.tabs.query({windowId:j.windowId})).filter(fits);
  const existing = (preferList && matches.find(productList)) || matches.find(t=>t.active) || matches[0];
  if (existing) return existing.id;
  const t = await chrome.tabs.create({url:routes[kind],active:false,windowId:j.windowId});
  await chrome.storage.session.set({[key]:t.id});
  return t.id;
}
async function closeOwned(j) {
  for (const kind of ['roster','compass']) {
    const key = TAB+j.id+'.'+kind, id = (await chrome.storage.session.get(key))[key];
    if (id == null) continue;
    await chrome.tabs.remove(id).catch(()=>{});
    await chrome.storage.session.remove(key);
  }
}
async function tabReady(id,kind) {
  for (let i=0;i<50;i++) {
    const t = await chrome.tabs.get(id);
    if (t?.status === 'complete' && !t.pendingUrl) {
      if (sameOrigin(t,kind)) return;
      throw Object.assign(Error('工作页离开了店铺域名，请登录同一家店铺后继续'),{authError:true});
    }
    await sleep(250);
  }
  throw Error('店铺页面未加载完成，请检查登录状态后继续');
}

async function requestPage(j,kind,number,id) {
  id ??= await tabFor(j,kind);
  await tabReady(id,kind);
  const dates = compassDateParams(j.rules.period,j.day);
  const roster = kind === 'roster';
  const [r] = await chrome.scripting.executeScript({target:{tabId:id},world:'MAIN',
    func:roster ? fetchRosterPageInPage : fetchCompassPageInPage,
    args:[roster ? {page:number-1} :
      {pageNo:number,period:j.rules.period,beginDate:dates.beginDate,endDate:dates.endDate}]});
  const reply = r?.result;
  if (!reply?.ok || !reply.data) {
    const e = Object.assign(Error(reply?.error || '页面接口没有返回商品列表'),reply);
    if (kind==='compass' && !e.authError && !e.transportError && !e.shopMismatch) e.fileEligible = true;
    throw e;
  }
  return reply.data;
}
function bindShop(j,kind,id) {
  if (!id) return; // An empty list has no product from which to read shop_id.
  id = String(id);
  if ([j.shop?.id,j.metricShop?.id].some(known=>known && known!==id))
    throw Object.assign(Error(SHOP_ERROR),{shopMismatch:true});
  j[kind==='roster'?'shop':'metricShop'] = {id,name:''};
}
async function readPage(j,src) {
  const kind = src==='compass' ? 'compass' : 'roster', scan = j[src], page = scan.page+1;
  const p = await requestPage(j,kind,page);
  bindShop(j,kind,p.shopId);
  if (p.inferredSize && scan.pageSize) {
    // Without page_size a short last page reports its row count, not the capacity of earlier pages.
    p.pageSize=scan.pageSize; p.last=page*p.pageSize>=p.total;
  }
  if (src==='recheck') p.rows=p.rows.map(({id,state})=>({id,state}));
  const key = chunk(j,src,0);
  let seen = seenCache.get(key);
  if (seen?.page !== scan.page) {
    seen = {page:scan.page, ids:new Map((await scanRows(j,src)).map(r=>[r.id,rowSignature(r)]))};
  }
  let accepted;
  try { accepted = acceptPage(scan,p,seen.ids); }
  catch (e) { throw Object.assign(e,{restartSource:src,fileEligible:src==='compass'}); }
  // The checkpoint and its rows are a single storage write, including after an MV3 worker restart.
  const {rows,...next} = accepted;
  j[src] = {...next,scope:'all'};
  delete j.shopConflict;
  if (src==='roster' && j.status==='file' && j.roster.done) enterFile(j,'商品管理底表已读完');
  if (src==='recheck') {
    const wanted = new Set(j.transfer.ids);
    for (const r of rows) if (wanted.has(r.id)) j.transfer.states[r.id] = r.state;
  }
  await save(j,{[chunk(j,src,page)]:rows});
  seenCache.set(key,{page,ids:seen.ids});
}

function enterFile(j,reason) {
  j.status = 'file';
  // The existing side panel also displays proof.total when page one could not be read.
  j.proof = {fallback:true,period:j.rules.period,range:j.range,total:j.compass.total ?? '待确认'};
  j.note = reason+'；请导入 '+j.range.replace('/',' 至 ')+' 的罗盘官方全店商品 .xlsx 明细。'+
    (j.roster.done?'商品管理底表已保留。':'后台将继续读取商品管理底表。');
}
async function ready(j,extra={},fileRows) {
  if (fileRows) evaluate(j,await scanRows(j,'roster'),fileRows);
  else await resultFor(j);
  j.status = 'ready'; j.fetchedAt = Date.now(); j.note = '';
  delete j.proof;
  await save(j,extra);
  await closeOwned(j);
}
async function assertIdle() {
  const {similarRun,variantRun} = await chrome.storage.local.get(['similarRun','variantRun']);
  if (similarRun?.running || variantRun?.running) throw Error('已有上新任务在运行，结束后再导入');
}
async function sendIds(j,ids,skipped) {
  await assertIdle(); // Also check immediately before writing, after any asynchronous status recheck.
  j.sent = {count:ids.length,skipped}; j.status = 'sent'; j.note = '';
  delete j.recheck; delete j.transfer;
  await save(j,{similarIds:ids,similarRun:null,similarProgress:null});
  await closeOwned(j);
}
async function clearRecheck(j) {
  seenCache.delete(chunk(j,'recheck',0));
  await clearPages('diagnosePage.'+j.id+'.recheck.');
}
async function finishRecheck(j) {
  const {ids,states} = j.transfer;
  if (Object.values(states).some(s=>s!=='sale' && s!=='off')) throw Error('所选商品的在售状态仍未确认，请稍后复查');
  const kept = ids.filter(id=>states[id]==='sale');
  await sendIds(j,kept,ids.length-kept.length);
  await clearRecheck(j);
}

// Never mix old DOM checkpoints with API page numbers. Completed legacy batches can still be reviewed.
const legacy = j => needsDateRescan(j) || (!j.recheck && !['api','excel'].includes(j.origin) && !['ready','sent'].includes(j.status));
async function restartLegacy(j) {
  await clearPages('diagnosePage.'+j.id+'.');
  seenCache.clear();
  const next = batch(j.id,rules(j.rules),j.windowId,j.hint,day(j.day) || todayCN());
  await save(next);
  return next;
}
async function tick() {
  let j = await value(JOB);
  if (!live(j)) return false;
  if (legacy(j)) j = await restartLegacy(j);
  const src = sourceOf(j);
  try {
    if (j.recheck && (j.recheck.done || Object.keys(j.transfer.states).length===j.transfer.ids.length))
      await finishRecheck(j);
    else if (j.roster.done && j.compass.done && !j.recheck) await ready(j);
    else await readPage(j,src);
  } catch(e) {
    // An unsuccessful page never advances the durable cursor.
    j = await value(JOB);
    if (!live(j)) return false; // Cleanup after a committed ready/sent result cannot undo it.
    seenCache.delete(chunk(j,src,0));
    j.retries[src] = (j.retries[src] || 0)+1;
    if (e.restartSource) j.restartSource = e.restartSource;
    if (e.shopMismatch) j.shopConflict = true;
    if (src==='compass' && e.fileEligible && !e.shopMismatch) enterFile(j,e.message);
    else if (src==='recheck' && !e.shopMismatch && (j.recheck.done || Object.keys(j.transfer.states).length===j.transfer.ids.length)) {
      delete j.recheck; delete j.transfer; j.status='ready'; j.note=e.message;
      await clearRecheck(j);
      await closeOwned(j);
    } else { j.status='paused'; j.note=e.message; }
    await save(j);
  }
  return live(j);
}

async function importFile(j,sheets) {
  const rows = workbookRows(sheets,j.proof);
  const oldPages = j.compass.page, pages = Math.max(1,Math.ceil(rows.length/FILE_CHUNK_SIZE)), extra = {};
  for (let i=1;i<=pages;i++) extra[chunk(j,'compass',i)] = rows.slice((i-1)*FILE_CHUNK_SIZE,i*FILE_CHUNK_SIZE);
  j.compass = {page:pages,count:rows.length,total:rows.length,pageSize:FILE_CHUNK_SIZE,done:true,scope:'all'};
  j.origin = 'excel'; j.status = 'running'; j.note = '';
  delete j.proof;
  if (j.restartSource==='compass') delete j.restartSource;
  seenCache.delete(chunk(j,'compass',0));
  if (j.roster.done) await ready(j,extra,rows);
  else await save(j,extra);
  if (oldPages>pages) await chrome.storage.local.remove(Array.from({length:oldPages-pages},(_,i)=>chunk(j,'compass',pages+1+i)));
}

async function compassAction(j,lookupId) {
  const lookup = lookupId !== undefined, sameDay = todayCN()===j.day;
  const id = await tabFor(j,'compass',true);
  await tabReady(id,'compass');
  // Navigation is only for an explicitly requested page action. Collection never touches the visible route.
  // For a historical export keep the dates the operator selected on the product list.
  const tab = await chrome.tabs.get(id);
  if (!productList(tab) || (!lookup && sameDay)) {
    // An existing list can have a product search even with no query string. Start an explicit export from the full list.
    await chrome.tabs.update(id,{url:routes.compass});
    await tabReady(id,'compass');
  }
  try { bindShop(j,'compass',(await requestPage(j,'compass',1,id)).shopId); }
  catch(e) {
    if (!lookup && e.shopMismatch) {
      j.shopConflict=true; j.status='paused'; j.note=SHOP_ERROR; await save(j);
    }
    if (e.shopMismatch || e.authError || (lookup && (j.origin!=='excel' || !e.fileEligible))) throw e;
  }
  await ensureScript(id,{ping:MSG.COMPASS_PING,file:'compass.js'});
  const msg = lookup ? {type:MSG.COMPASS_SEARCH_PRODUCT,id:lookupId}
    : {type:MSG.COMPASS_EXPORT,preset:{period:sameDay?'近'+j.rules.period+'天':'',columns:DEFAULT_COLUMNS,strict:false},checkPage:true};
  const r = await toTab(id,msg,lookup?7000:135000);
  if (!r?.ok) throw Error(r?.error || (lookup?'无法定位罗盘商品':'请在罗盘商品页导出本批统计日期的全店明细'));
  if (lookup) await chrome.tabs.update(id,{active:true});
}

async function command(m,arm,senderWindowId) {
  let j = await value(JOB);
  if (m.op==='wake') { if (live(j)) await arm(); return; }
  if (m.op==='start') {
    if (j?.status==='running' || j?.status==='checking') throw Error('已有一批体检在运行');
    const config = rules(m.rules);
    const windowId = Number.isInteger(senderWindowId) && senderWindowId>=0 ? senderWindowId :
      (await chrome.windows.getLastFocused({windowTypes:['normal']}))?.id;
    if (!Number.isInteger(windowId)) throw Error('请在含店铺页面的 Edge 窗口打开侧栏');
    if (j) await closeOwned(j);
    const next=batch(crypto.randomUUID(),config,windowId,m.hint);
    await save(next,{[PREF]:{...config,hint:next.hint}});
    seenCache.clear(); await clearPages(); await arm(); return;
  }
  if (!j || m.id!==j.id) throw Error('这批体检已经变化，请重新打开结果');
  if (m.op==='stop' && live(j)) {
    j.status='paused'; j.note='已暂停，已确认的页面保存在本机'; await save(j); return;
  }
  if (m.op==='resume' && (['file','paused'].includes(j.status) || needsDateRescan(j))) {
    if (legacy(j)) await restartLegacy(j);
    else {
      if (j.restartSource) {
        const s = j.restartSource;
        j[s] = emptyScan(); seenCache.delete(chunk(j,s,0)); delete j.restartSource;
        if (s==='recheck') j.transfer.states = {};
      }
      if (j.status==='file' && j.roster.done) delete j.proof;
      j.status = j.proof?.fallback && !j.roster.done ? 'file' : 'running';
      j.note = ''; await save(j);
    }
    await arm(); return;
  }
  if (needsDateRescan(j)) throw Error('请先继续采集，核对商品管理「全部」的创建时间');
  if (m.op==='fallbackFile' && ['paused','running'].includes(j.status) && !j.recheck) {
    if (j.shopConflict) throw Error(SHOP_ERROR);
    if (legacy(j)) j = await restartLegacy(j);
    if (j.origin==='excel') throw Error('已导入官方明细，请继续采集商品管理底表');
    if (j.restartSource==='roster') {
      j.roster=emptyScan(); seenCache.delete(chunk(j,'roster',0)); delete j.restartSource;
    }
    enterFile(j,'已切换为官方明细'); await save(j); if (!j.roster.done) await arm(); return;
  }
  if (j.status==='file' && ['export','file'].includes(m.op)) {
    if (legacy(j)) {
      j=await restartLegacy(j); enterFile(j,'正在为旧批次重新读取商品管理底表'); await save(j); await arm();
    }
    if (m.op==='export') await compassAction(j);
    else { await importFile(j,m.sheets); if (!j.roster.done) await arm(); }
    return;
  }
  if (j.status!=='ready') throw Error('本批尚不能修改或交接');
  if (m.op==='lookup') {
    if (!validId(m.product)) throw Error('无效商品 ID');
    await compassAction(j,m.product); return;
  }
  if (m.op==='select') {
    const {group} = await resultFor(j);
    if (!Object.hasOwn(group,m.group) || m.group==='bothHigh' || !Array.isArray(m.ids)) throw Error('无法选择这组商品');
    const allowed = new Set(group[m.group].map(r=>r.id));
    for (const id of m.ids) if (allowed.has(id)) j.overrides[id] = {group:m.group,on:!!m.on};
    await save(j); return;
  }
  if (m.op==='rules') {
    const r = rules({...j.rules,...m.rules});
    if (r.period!==j.rules.period) throw Error('统计周期已改变，请开始新一批');
    j.rules = r;
    const {group} = await resultFor(j);
    const groups = new Map(Object.entries(group).flatMap(([k,rows])=>rows.map(r=>[r.id,k])));
    for (const [id,v] of Object.entries(j.overrides)) if (groups.get(id)!==v.group) delete j.overrides[id];
    await save(j,{[PREF]:{...r,hint:j.hint}}); return;
  }
  if (m.op==='handoff') {
    await assertIdle();
    const ids = [...new Set(picked(await resultFor(j),j.overrides))];
    if (!ids.length) throw Error('还没有选中商品');
    if (m.skipFreshCheck===true || (Number.isFinite(j.fetchedAt) && Date.now()-j.fetchedAt<=600000)) {
      await sendIds(j,ids,0); return;
    }
    j.recheck=emptyScan(); j.transfer={ids,states:{}}; j.status='running'; j.note='正在复查所选商品的在售状态';
    seenCache.delete(chunk(j,'recheck',0)); await save(j); await arm(); return;
  }
  throw Error('无法执行这个体检操作');
}

export function installHealth() {
  let chain=Promise.resolve(), pumping=false;
  const serial=fn=>{const p=chain.then(fn); chain=p.catch(()=>{}); return p;};
  async function pump() {
    if (pumping) return;
    pumping=true;
    try { while (await serial(tick)) await sleep(500); }
    catch(e) { console.error(e); }
    finally {
      pumping=false;
      await serial(async()=>{if (live(await value(JOB))) setTimeout(pump,0); else await chrome.alarms.clear(ALARM);});
    }
  }
  async function arm() { await chrome.alarms.create(ALARM,{periodInMinutes:1}); setTimeout(pump,0); }
  chrome.runtime.onMessage.addListener((m,s,reply)=>{
    if (m?.type!=='PRODUCT_HEALTH') return;
    if (s.id!==chrome.runtime.id || !String(s.url || '').startsWith(chrome.runtime.getURL('app/sidepanel/'))) {
      reply({ok:false,error:'请从扩展侧栏操作'}); return;
    }
    serial(()=>command(m,arm,s.tab?.windowId)).then(()=>reply({ok:true}),e=>reply({ok:false,error:e.message})); return true;
  });
  chrome.alarms.onAlarm.addListener(a=>{if (a.name===ALARM) void pump();});
  chrome.runtime.onStartup.addListener(()=>{value(JOB).then(j=>{if (live(j)) return arm();}).catch(console.error);});
}
