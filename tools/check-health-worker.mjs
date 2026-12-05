import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {JOB,PREF,chunk,picked,resultFor,scanRows} from '../app/shared/health.js';
import {fetchRosterPageInPage,fetchCompassPageInPage} from '../app/shared/health-api.js';
import {installHealth} from '../app/shared/health-worker.js';

const id=n=>(8200000000000000000n+BigInt(n)).toString();
const day='2026-12-05', before=n=>new Date(Date.parse(day)-86400000*n).toISOString().slice(0,10);
const rosterRow=n=>({id:id(n),name:'商品 '+n,state:[4,5].includes(n)?'off':n===6?'unknown':'sale',date:before(n===7?1:n===8?7:n===41?14:31)});
const metric=n=>({id:id(n),name:'报表 '+n,shopId:'101',clicks:n===3?3:n===8?9:n===41?10:50,orders:[2,3,4,5].includes(n)?0:1,
  exposure:100,buyers:n===2?0:1,amount:12.34,ctr:.5,clickPayRate:n===2?0:.02});
const seq=n=>Array.from({length:n},(_,i)=>i+1);
const excel=(range,ids)=>[{rows:[['统计周期','商品编码','商品点击人数','成交订单数','成交人数','成交金额'],
  ...ids.map(n=>[range,id(n),'50','2','2','19.99'])]}];
const side={id:'local',url:'chrome-extension://local/app/sidepanel/index.html'};

function harness(t,{userTabs=true}={}) {
  const h={store:{},session:{},tabs:new Map(),calls:[],messages:[],writes:[],created:[],removed:[],activated:[],navigated:[],throttles:0,
    now:Date.parse(day+'T23:58:00+08:00'),list:seq(42).map(rosterRow),metrics:seq(51).filter(n=>n!==1 && n!==42).map(metric)};
  const nativeTimeout=globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if(ms===500){h.throttles++;return nativeTimeout(fn,8,...args);} return nativeTimeout(fn,ms,...args);
  });
  t.mock.method(Date,'now',()=>h.now);
  const storage=(obj,local)=>({
    get:async keys=>structuredClone(keys==null?obj:Object.fromEntries([keys].flat().filter(k=>k in obj).map(k=>[k,obj[k]]))),
    getKeys:async()=>Object.keys(obj),
    set:async data=>{Object.assign(obj,structuredClone(data));if(local && data[JOB])h.writes.push(structuredClone(data));},
    remove:async keys=>{for(const k of [keys].flat())delete obj[k];}
  });
  let listen,onAlarm,sequence=100;
  const tab=(n,url,windowId=2,active=false)=>h.tabs.set(n,{id:n,url,windowId,status:'complete',active});
  tab(90,'https://fxg.jinritemai.com/ffa/g/list',1);tab(91,'https://compass.jinritemai.com/shop/commodity/product-list',1);
  if(userTabs){
    tab(10,'https://fxg.jinritemai.com/ffa/g/edit?id=keep',2,true);
    tab(11,'https://compass.jinritemai.com/shop/home?filter=keep');
  }
  globalThis.chrome={
    storage:{local:storage(h.store,true),session:storage(h.session,false)},
    windows:{getLastFocused:async()=>({id:2})},
    alarms:{create:async()=>{},clear:async()=>{},onAlarm:{addListener:f=>{onAlarm=f;}}},
    runtime:{id:'local',getURL:k=>'chrome-extension://local/'+k,getManifest:()=>({version:'2.8.3'}),
      onMessage:{addListener:f=>{listen=f;}},onStartup:{addListener(){}}},
    tabs:{get:async n=>structuredClone(h.tabs.get(n)),
      query:async({windowId})=>[...h.tabs.values()].filter(t=>t.windowId===windowId),
      create:async({url,active,windowId})=>{assert.equal(active,false);tab(++sequence,url,windowId);h.created.push(sequence);return h.tabs.get(sequence);},
      remove:async n=>{h.removed.push(n);h.tabs.delete(n);},
      update:async(n,opts)=>{if(opts.url){h.navigated.push(n);h.tabs.get(n).url=opts.url;}
        else {assert.deepEqual(opts,{active:true});h.activated.push(n);}return h.tabs.get(n);},
      sendMessage:async(n,m)=>{h.messages.push({n,m});return m.type==='COMPASS_PING'?{version:'2.8.3'}:{ok:true};}},
    scripting:{executeScript:async({world,target,func,args})=>{
      assert.equal(world,'MAIN');const kind=func===fetchRosterPageInPage?'roster':func===fetchCompassPageInPage?'compass':null;
      assert.ok(kind,'Unexpected DOM injection in collection');const [a]=args;
      const page=kind==='roster'?a.page+1:a.pageNo;
      const t=h.tabs.get(target.tabId);assert.equal(t.windowId,2);
      assert.equal(new URL(t.url).hostname,(kind==='roster'?'fxg':'compass')+'.jinritemai.com');
      assert.ok(page>=1);const call={kind,page,args:a,tab:t.id,recheck:!!h.job().recheck};
      h.calls.push(call);
      const size=kind==='roster'?20:10;
      if(a.pageSize!==undefined && a.pageSize!==size)return [{result:{ok:false,apiError:true,error:'分页参数错误'}}];
      const fail=h.intercept?.(call);
      if(fail)return [{result:fail}];
      const all=kind==='roster'?h.list:h.metrics;
      return [{result:{ok:true,data:{shopId:all.length?(kind==='compass'?h.metricShopId || '101':'101'):'',
        rows:structuredClone(all.slice((page-1)*size,page*size)),total:all.length,pageSize:size,page,
        first:page===1,last:page*size>=all.length,empty:!all.length}}}];
    }}
  };
  installHealth();
  h.alarm=()=>onAlarm({name:'diagnose-wakeup'});
  h.job=()=>h.store[JOB];
  h.send=(op,data={},sender=side)=>new Promise((resolve,reject)=>listen({type:'PRODUCT_HEALTH',op,id:h.job()?.id,...data},sender,
    res=>res.ok?resolve():reject(Error(res.error))));
  h.until=async predicate=>{const limit=performance.now()+3500;
    while(!predicate() && performance.now()<limit)await delay(2);
    assert.ok(predicate(),JSON.stringify(h.job()));};
  h.status=s=>h.until(()=>h.job()?.status===s);
  h.run=async()=>{await h.send('start');await h.status('ready');};
  t.after(async()=>{if(h.job())h.job().status='paused';await delay(25);delete globalThis.chrome;});
  return h;
}

test('42 条管理、49 条罗盘：按实际 10 条翻页；跨日调门槛、手选、10 分钟内直接交接',async t=>{
  const h=harness(t);
  await assert.rejects(h.send('start',{}, {...side,url:'chrome-extension://local/other.html'}),/侧栏/);
  await assert.rejects(h.send('start',{}, {...side,id:'other'}),/侧栏/);
  await assert.rejects(h.send('start',{rules:{age:3651}}),/3650/);
  h.store['diagnosePage.previous.roster.1']=['old'];
  await h.send('start');await h.send('wake');h.alarm();await h.status('ready');
  const j=h.job(),result=await resultFor(j);
  assert.equal(j.dateBasis,'all.created');assert.equal(j.origin,'api');assert.equal(j.fetchedAt,h.now);assert.equal(j.updated,h.now);
  assert.deepEqual(j.shop,{id:'101',name:''});assert.deepEqual(j.shop,j.metricShop);assert.deepEqual(j.retries,{});
  assert.equal(j.range,'2026-11-05/2026-12-04');assert.equal(j.day,day);
  assert.deepEqual(j.roster,{page:3,count:42,total:42,pageSize:20,done:true,scope:'all'});
  assert.deepEqual(j.compass,{page:5,count:49,total:49,pageSize:10,done:true,scope:'all'});
  assert.deepEqual(h.calls.filter(c=>c.kind==='roster').map(c=>c.args.page),[0,1,2]);
  const compass=h.calls.filter(c=>c.kind==='compass');
  assert.deepEqual(compass.map(c=>c.args.pageNo),[1,2,3,4,5]);
  assert.ok(compass.every(c=>c.args.beginDate==='2026/11/05 00:00:00' && c.args.endDate==='2026/12/04 00:00:00'));
  assert.ok(h.throttles>=7);assert.ok(!('diagnosePage.previous.roster.1' in h.store));
  assert.ok(h.writes.every(w=>!Object.keys(w).some(k=>k.includes('.anchors.'))));
  for(const [s,sizes] of [['roster',[20,20,2]],['compass',[10,10,10,10,9]]]){
    sizes.forEach((size,i)=>{const k=chunk(j,s,i+1);assert.equal(h.store[k].length,size);
      assert.equal(h.writes.find(w=>k in w)[JOB][s].page,i+1);});
  }
  assert.deepEqual(result.skipped,{status:2,age:1});assert.deepEqual(result.issues.map(r=>r.id),[id(6)]);
  assert.deepEqual(result.group.bothLow.map(r=>[r.id,r.noData]),[[id(1),true],[id(42),true],[id(3),false]]);
  assert.deepEqual(result.group.lowOrders.map(r=>r.id),[id(2)]);assert.deepEqual(result.group.lowClicks.map(r=>r.id),[id(8)]);
  const presented=Object.values(result.group).flat().map(r=>r.id);assert.equal(presented.length,38);
  for(const n of [4,5,6,7,43,51])assert.ok(!presented.includes(id(n)));
  h.now+=600000; // Exactly ten minutes and already the next Shanghai day.
  await h.send('select',{group:'lowOrders',ids:[id(2),id(999)],on:true});
  await h.send('select',{group:'lowClicks',ids:[id(8)],on:true});
  await assert.rejects(h.send('select',{group:'bothHigh',ids:[id(41)],on:true}),/选择/);
  await assert.rejects(h.send('rules',{rules:{period:7}}),/新一批/);
  await h.send('rules',{rules:{age:14,clicks:11}});
  assert.deepEqual(h.job().overrides,{[id(2)]:{group:'lowOrders',on:true}});
  assert.deepEqual((await resultFor(h.job())).group.lowClicks.map(r=>r.id),[id(41)]);
  assert.deepEqual(h.job().rules,{age:14,clicks:11,orders:1,period:30});assert.equal(h.store[PREF].age,14);
  await assert.rejects(h.send('select',{id:'replaced'}),/变化/);
  for(const task of ['similarRun','variantRun']){
    h.store[task]={running:true};h.store.similarIds=['existing'];await assert.rejects(h.send('handoff'),/运行/);
    assert.deepEqual(h.store.similarIds,['existing']);assert.equal(h.job().status,'ready');h.store[task]=null;
  }
  await h.send('handoff');assert.equal(h.job().status,'sent');
  assert.deepEqual(h.store.similarIds,[1,42,3,2].map(id));assert.deepEqual(h.job().sent,{count:4,skipped:0});
  assert.equal(h.store.similarRun,null);assert.equal(h.store.similarProgress,null);assert.equal(h.calls.length,8);
  assert.deepEqual([h.created,h.removed,h.activated,h.navigated],[[],[],[],[]]);assert.ok(h.tabs.get(10).url.includes('id=keep'));
});

test('罗盘首页分页参数报错的旧批次，继续采集只补读罗盘，不用 Excel',async t=>{
  const h=harness(t);
  h.intercept=c=>c.kind==='compass'?{ok:false,apiError:true,error:'分页参数错误'}:null;
  await h.send('start');await h.status('file');
  const j=h.job(), roster=await scanRows(j,'roster'), callCount=h.calls.length;
  assert.equal(j.roster.done,true);assert.equal(j.compass.page,0);assert.match(j.note,/分页参数错误/);
  h.intercept=null;await h.send('resume');await h.status('ready');
  assert.equal(h.job().id,j.id);assert.equal(h.job().range,j.range);assert.equal(h.job().origin,'api');
  assert.deepEqual(await scanRows(h.job(),'roster'),roster);
  assert.deepEqual(h.calls.slice(callCount).map(c=>[c.kind,c.page]),[1,2,3,4,5].map(n=>['compass',n]));
  assert.deepEqual([h.job().compass.pageSize,h.job().compass.count],[10,49]);
});

test('跨店立即暂停，不采用不同店铺的页或以 Excel 绕过；切回后从断点恢复',async t=>{
  const h=harness(t);h.metricShopId='999';await h.send('start');await h.status('paused');
  assert.match(h.job().note,/不是同一家店铺/);assert.equal(h.job().roster.count,42);assert.equal(h.job().compass.page,0);
  await assert.rejects(h.send('fallbackFile'),/同一家店铺/);assert.equal(h.store.similarIds,undefined);
  h.metricShopId='101';await h.send('resume');await h.status('ready');
  assert.deepEqual(h.calls.filter(c=>c.kind==='roster').map(c=>c.page),[1,2,3]);
  assert.deepEqual(h.calls.filter(c=>c.kind==='compass').map(c=>c.page),[1,1,2,3,4,5]);
});

test('罗盘第 3 页遇验证，官方导出后直接用 Excel 替换两页半成品；关闭自建标签，保留用户标签',async t=>{
  const h=harness(t);h.intercept=c=>c.kind==='compass' && c.page===3?{ok:false,captcha:true,error:'请完成滑块验证'}:null;
  await h.send('start');await h.status('file');const j=h.job();
  assert.ok(j.roster.done && !j.compass.done);assert.equal(j.proof.total,49);assert.equal(j.compass.page,2);assert.match(j.note,/xlsx/);
  await h.send('export');assert.ok(h.messages.some(x=>x.m.type==='COMPASS_EXPORT' && x.m.preset.period==='近30天'));
  await assert.rejects(h.send('file',{sheets:excel(j.range,[2,2])}),/重复/);
  await assert.rejects(h.send('file',{sheets:excel('2026-11-06/2026-12-05',[2])}),/统计日期/);
  const calls=h.calls.length;
  await h.send('file',{sheets:excel(j.range,[2,4,51])});
  assert.equal(h.job().status,'ready');assert.equal(h.job().origin,'excel');assert.equal(h.job().fetchedAt,h.now);
  assert.equal(h.writes.find(w=>w[JOB].origin==='excel' && chunk(j,'compass',1) in w)[JOB].status,'ready');
  assert.equal(h.calls.length,calls);assert.ok(!(chunk(j,'compass',2) in h.store));assert.equal(h.job().roster.page,3);
  assert.deepEqual((await scanRows(h.job(),'compass')).map(r=>r.id),[2,4,51].map(id));
  const result=await resultFor(h.job());assert.deepEqual(result.group.bothHigh.map(r=>r.id),[id(2)]);
  assert.ok(result.group.bothLow.find(r=>r.id===id(3)).noData);assert.ok(!picked(result).includes(id(4)));
  assert.ok([10,11,90,91].every(n=>h.tabs.has(n)));assert.deepEqual(h.removed,h.created);
  await h.send('lookup',{product:id(2)});assert.equal(h.activated.length,1);
  assert.ok(h.messages.some(x=>x.m.type==='COMPASS_SEARCH_PRODUCT' && x.m.id===id(2)));
  await h.send('handoff');assert.deepEqual(h.removed,h.created);
});

test('在罗盘第二页暂停，跨午夜仍按原日期断点读完；未声明容量的短末页不能丢',async t=>{
  const h=harness(t);
  h.intercept=c=>{
    if(c.kind==='roster')return;
    const rows=h.metrics.slice((c.page-1)*10,c.page*10);
    return {ok:true,data:{page:c.page,pageSize:rows.length,inferredSize:true,shopId:'101',rows,total:49,
      first:c.page===1,last:c.page*rows.length>=49,empty:false}};
  };
  await h.send('start');await h.until(()=>h.job().compass.page===2);await h.send('stop');
  assert.equal(h.job().status,'paused');assert.equal(h.job().compass.count,20);h.now+=86400000;
  await h.send('resume');await h.status('ready');
  assert.equal(h.job().compass.count,49);assert.equal(h.job().compass.pageSize,10);
  const calls=h.calls.filter(c=>c.kind==='compass');
  assert.deepEqual(calls.map(c=>c.page),[1,2,3,4,5]);assert.ok(calls.every(c=>c.args.endDate==='2026/12/04 00:00:00'));
});

test('可在管理底表未完成时切 Excel；后台补读失败也不出结果，恢复后无需罗盘接口',async t=>{
  const h=harness(t,{userTabs:false});
  h.intercept=c=>c.kind==='roster' && c.page===2?{ok:false,authError:true,error:'请重新登录商品管理'}:null;
  await h.send('start');await h.until(()=>h.job().roster.page===1);
  await h.send('stop');assert.equal(h.job().status,'paused');await h.send('fallbackFile');
  assert.equal(h.job().status,'file');assert.equal(h.job().proof.total,'待确认');
  await h.send('file',{sheets:excel(h.job().range,[1,42])});
  assert.ok(!h.job().roster.done);assert.equal(h.job().origin,'excel');assert.equal(h.job().fetchedAt,null);
  await h.status('paused');await assert.rejects(h.send('handoff'),/尚不能/);
  h.now+=86400000;h.intercept=null;await h.send('resume');await h.status('ready');
  assert.deepEqual(h.calls.map(c=>[c.kind,c.page]),[1,2,2,3].map(n=>['roster',n]));
  assert.equal(h.job().day,day);assert.equal(h.job().range,'2026-11-05/2026-12-04');
  assert.deepEqual((await resultFor(h.job())).group.bothHigh.map(r=>r.id),[id(1),id(42)]);
  assert.equal(h.job().fetchedAt,h.now);assert.deepEqual(h.created,h.removed);
});

test('主动 running → file，空店与空罗盘都是合法空页；新 start 清除旧块和自建标签',async t=>{
  const h=harness(t,{userTabs:false});await h.send('start');await h.until(()=>h.job().roster.page===1);
  await h.send('fallbackFile');await h.until(()=>h.job().status==='file' && h.job().roster.done);
  assert.deepEqual(h.calls.map(c=>c.kind),['roster','roster','roster']);
  const old=h.job(),owned=h.created.slice();
  h.list=[];h.metrics=[];await h.run();
  assert.ok(owned.every(n=>h.removed.includes(n)));assert.ok(!Object.keys(h.store).some(k=>k.startsWith('diagnosePage.'+old.id+'.')));
  for(const s of ['roster','compass'])assert.deepEqual([h.job()[s].page,h.job()[s].count,h.job()[s].done],[1,0,true]);
  assert.deepEqual(picked(await resultFor(h.job())),[]);await assert.rejects(h.send('handoff'),/还没有/);
  h.list=[rosterRow(2)];await h.run();const [missing]=(await resultFor(h.job())).group.bothLow;
  assert.ok(missing.noData);assert.equal(missing.clicks,0);assert.equal(h.job().metricShop.id,'');assert.deepEqual(h.created,h.removed);
  assert.deepEqual([...h.tabs.keys()],[90,91]);
});

test('罗盘结构变化在第一页切文件；不需要总数、浏览器下载回执或活动罗盘页面',async t=>{
  const h=harness(t);h.intercept=c=>c.kind==='compass'?{ok:false,structureError:true,error:'罗盘分页结构已变化'}:null;
  await h.send('start');await h.status('file');assert.equal(h.job().proof.total,'待确认');
  h.tabs.delete(11);const count=h.calls.length;
  await h.send('file',{sheets:excel(h.job().range,[2])});assert.equal(h.job().origin,'excel');assert.equal(h.job().status,'ready');
  assert.equal(h.calls.length,count);assert.equal(h.created.length,0);
});

test('旧的 DOM 批次保留原批次日，不把旧页码或售卖中日期拼进新接口名单',async t=>{
  const h=harness(t), legacy={id:'old',status:'paused',windowId:2,day,rules:{age:7,period:30,clicks:10,orders:1},
    roster:{page:1,count:1,total:1,scope:'sale',done:true},compass:{page:0,count:0,done:false},overrides:{}};
  h.store[JOB]=legacy;h.store[chunk(legacy,'roster',1)]=[{...rosterRow(1),date:day}];
  h.store[chunk(legacy,'anchors',1)]=[];h.now+=86400000;
  await h.send('resume');await h.status('ready');
  assert.equal(h.job().id,'old');assert.equal(h.job().day,day);assert.equal(h.job().fetchedAt,h.now);
  assert.equal(h.job().range,'2026-11-05/2026-12-04');assert.equal(h.job().roster.count,42);
  assert.ok(!(chunk(legacy,'anchors',1) in h.store));assert.deepEqual(h.calls.filter(c=>c.kind==='roster').map(c=>c.args.page),[0,1,2]);
});

test('超过十分钟按已选 ID 复查：剔除下架和删除，跳过检查时不再请求',async t=>{
  const h=harness(t);await h.run();const before=h.calls.length;h.now+=600001;
  h.list=h.list.filter(r=>r.id!==id(42)).map(r=>r.id===id(3)?{...r,state:'off'}:r);
  await h.send('handoff');await h.status('sent');
  assert.deepEqual(h.store.similarIds,[id(1)]);assert.deepEqual(h.job().sent,{count:1,skipped:2});
  assert.deepEqual(h.calls.slice(before).map(c=>[c.kind,c.page,c.recheck]),[1,2,3].map(n=>['roster',n,true]));
  h.list=seq(42).map(rosterRow);await h.run();const expected=picked(await resultFor(h.job()));h.now+=86400000;
  h.intercept=()=>{throw Error('skipFreshCheck 不应请求网络');};
  const calls=h.calls.length;await h.send('handoff',{skipFreshCheck:true});
  assert.deepEqual(h.store.similarIds,expected);assert.equal(h.calls.length,calls);
});

test('过期复查找到所有目标即停；若复查时上新开始，写入前再次拒绝覆盖',async t=>{
  const h=harness(t);h.list=seq(125).map(rosterRow);h.metrics=seq(125).filter(n=>n!==1).map(n=>({...metric(n),clicks:100,orders:5}));
  await h.run();assert.equal(h.job().roster.page,7);assert.equal(h.job().compass.page,13);
  assert.deepEqual(picked(await resultFor(h.job())),[id(1)]);h.now+=600001;h.store.similarIds=['existing'];
  h.intercept=c=>{if(c.recheck)h.store.variantRun={running:true};};
  await h.send('handoff');await h.until(()=>h.job().status==='ready' && h.job().note.includes('运行'));
  assert.deepEqual(h.store.similarIds,['existing']);assert.equal(h.calls.filter(c=>c.recheck).length,1);
  h.store.variantRun=null;h.intercept=null;await h.send('handoff');await h.status('sent');
  assert.equal(h.calls.filter(c=>c.recheck).length,2);assert.deepEqual(h.store.similarIds,[id(1)]);
});
