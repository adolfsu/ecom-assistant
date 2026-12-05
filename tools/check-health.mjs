// Run with node tools/check-health.mjs. All shops, numbers and IDs below are fictitious.
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {test} from 'node:test';
import * as H from '../app/shared/health.js';
import {compassDateParams,fetchRosterPageInPage,fetchCompassPageInPage} from '../app/shared/health-api.js';

const id=n=>(8200000000000000000n+BigInt(n)).toString(), shop={id:'101',name:'样例店'},
  today='2026-12-05', range='2026-11-05/2026-12-04', created='2026-11-27';
const r=(n,state='sale',date=created)=>({id:id(n),state,date,name:'样例商品 '+n});
const m=(n,clicks,orders)=>({id:id(n),clicks,orders});
const job=(a,b)=>({id:'sample',dateBasis:H.DATE_BASIS,shop,metricShop:shop,day:today,range,rules:H.rules(),roster:{scope:'all',done:true,count:a},compass:{done:true,count:b}});
const page=(n,total,rows,last=false)=>({page:n,total,rows,first:n===1,last,empty:!rows.length});

test('先筛在售和年龄；门槛等号、部分周期、历史删除、无记录、未知指标',()=>{
  const roster=[r(1),r(2),r(3),r(4),r(5,'off'),r(6,'sale','2026-11-28'),r(7,'sale','2026-11-29'),r(8,'unknown'),r(9,'sale',''),r(10),r(11)];
  const metrics=[m(1,50,0),m(2,4,0),m(3,9,1),m(4,10,1),m(5,0,0),m(99,0,0),{...m(9,0,0),date:created},m(10,'',0),{...m(11,2,0),date:'2026-12-04'}];
  const j=job(roster.length,metrics.length), v=H.evaluate(j,roster,metrics);
  assert.deepEqual(Object.fromEntries(Object.entries(v.group).map(([k,rows])=>[k,rows.map(r=>r.id)])),
    {bothLow:[id(6),id(11),id(2)],lowOrders:[id(1)],lowClicks:[id(3)],bothHigh:[id(4)]});
  assert.deepEqual(v.group.bothLow[0],{id:id(6),name:r(6).name,age:7,clicks:0,orders:0,exposure:0,buyers:0,amount:0,
    ctr:null,clickPayRate:null,noData:true});
  assert.equal(v.group.bothLow[1].noData,false);
  assert.deepEqual(v.issues.map(r=>r.id),[8,9,10].map(id));
  const selected=H.picked(v,{[id(2)]:{group:'bothLow',on:false},[id(1)]:{group:'lowOrders',on:true},[id(3)]:{group:'lowOrders',on:true}});
  assert.deepEqual(selected,[id(6),id(11),id(1)]);
  assert.deepEqual(H.handoffIds([...selected,...selected],[r(1),r(6,'off')]),[id(1)]);
  assert.throws(()=>H.handoffIds(selected,[r(6,'unknown')]));
  assert.throws(()=>H.evaluate({...j,compass:{done:false,count:1}},roster,metrics));
  assert.throws(()=>H.evaluate({...j,metricShop:{...shop,id:'999'}},roster,metrics));
  assert.doesNotThrow(()=>H.evaluate({...j,range:'2026-11-01/2026-11-30'},roster,metrics));
  assert.throws(()=>H.evaluate({...j,range:'2026-11-01/2026-11-29'},roster,metrics));
  const v0=H.evaluate({...j,rules:H.rules({clicks:0,orders:0})},roster,metrics);
  assert.deepEqual(H.picked(v0),[id(6)]);
});
test('只用全部的创建日期；在售名单只核对身份和状态',()=>{
  const rows=[r(1,'unknown','2026-11-05'),r(2,'unknown','2026-12-04'),r(3,'unknown',''),r(4,'unknown'),r(5,'off')];
  const j={...job(5,1),sale:{scope:'sale',done:true,count:5}};
  const membership=[r(1,'sale','2026-12-04'),r(2),r(3),r(5),r(99)];
  const report=[{...m(3,50,0),date:'2026-10-01'}];
  const v=H.evaluate(j,rows,report,membership);
  assert.deepEqual(v.group.bothLow.map(r=>[r.id,r.age]),[[id(1),30]]);
  assert.deepEqual(v.issues.map(r=>r.id),[id(3)]);assert.deepEqual(v.skipped,{status:2,age:1});
  assert.throws(()=>H.evaluate({...j,dateBasis:undefined},rows,report,membership),/创建时间/);
  assert.throws(()=>H.evaluate({...j,roster:{...j.roster,scope:'sale'}},rows,report,membership),/创建时间/);
  assert.throws(()=>H.evaluate(j,rows,report,membership.slice(1)),/完整/);
});
test('漏掉第二页不能把 50 点击 2 单的商品补成双低',()=>{
  let s=H.emptyScan();const seen=new Map(), rows=[r(1),r(2)];
  s=H.acceptPage(s,page(1,2,[m(1,4,0)]),seen); assert.equal(s.done,false);
  assert.throws(()=>H.evaluate({...job(2,1),compass:s},rows,[m(1,4,0)]));
  assert.throws(()=>H.acceptPage(s,page(3,2,[m(2,50,2)],true),seen));
  assert.throws(()=>H.acceptPage(s,page(2,2,[m(1,4,0)],true),seen));
  assert.throws(()=>H.acceptPage(s,page(2,3,[m(2,50,2)],true),seen));
  s=H.acceptPage(s,page(2,2,[m(2,50,2)],true),seen);
  assert.deepEqual(H.evaluate({...job(2,2),compass:s},rows,[m(1,4,0),m(2,50,2)]).group.bothHigh.map(r=>r.id),[id(2)]);
  assert.throws(()=>H.acceptPage(H.emptyScan(),{...page(1,0,[],true),empty:false},new Map()));
  assert.equal(H.acceptPage(H.emptyScan(),page(1,0,[],true),new Map()).done,true);
  const ids=new Map(), first=H.acceptPage(H.emptyScan(),page(1,2,[m(1,4,0)]),ids);
  assert.throws(()=>H.acceptPage(first,page(2,2,[m(1,7,0),m(2,50,2)],true),ids));
  assert.deepEqual(H.acceptPage(first,page(2,2,[m(1,4,0),m(2,50,2)],true),ids).rows.map(r=>r.id),[id(2)]);
});
test('分页器每页 20 条时，页面停在 8 条不能记作已读；42 条应按 20、20、2 核对',()=>{
  const sized=(n,length,last=false,size=20)=>({...page(n,42,Array.from({length},(_,i)=>r((n-1)*20+i+1)),last),pageSize:size});
  const seen=new Map(), start=H.emptyScan();
  assert.throws(()=>H.acceptPage(start,sized(1,8),seen),/第 1 页.*8.*20/);assert.equal(seen.size,0);
  const first=H.acceptPage(start,sized(1,20),seen);assert.equal(first.count,20);
  assert.throws(()=>H.acceptPage(first,sized(2,20,false,100),seen),/每页条数/);
  const second=H.acceptPage(first,sized(2,20),seen);
  assert.throws(()=>H.acceptPage(second,sized(3,1,true),seen),/第 3 页.*1.*2/);
  assert.equal(H.acceptPage(second,sized(3,2,true),seen).count,42);
});
test('Excel 替代完整罗盘，按统计日期和唯一文本 ID 校验，解析可选指标',()=>{
  const meta={period:30,day:today,range,total:2,ids:[id(1)]};
  const header=['商品编码','商品点击人数','成交订单数','统计周期'];
  const a=[id(1),'50','0','2026/11/05-2026/12/04'], b=[id(2),'0','0',a[3]];
  const parse=(rows,proof=meta)=>H.workbookRows([{rows:[header,...rows]}],proof);
  assert.equal(parse([a,b])[0].clicks,50);
  for(const v of [[a],[a,a],[[id(3),...a.slice(1)],b],[[...a.slice(0,3),'2026/11/06-2026/12/05'],b]])assert.throws(()=>parse(v));
  const fallback={fallback:true,range,period:30};
  const hdr=[...header,'商品曝光人数','成交人数','成交金额（元）','曝光点击率（人数）','点击支付率（人数）'];
  const extended=H.workbookRows([{rows:[hdr,[...a,200,'4','￥1,310.20','25%','8%']]}],{...fallback,total:49,ids:[id(10)]})[0];
  assert.deepEqual(extended,{id:id(1),name:'',clicks:50,orders:0,exposure:200,buyers:4,amount:1310.2,ctr:.25,clickPayRate:.08});
  const copy={...extended,clicks:'50',orders:'0',exposure:'200'};
  const row=H.evaluate(job(1,1),[r(1)],[copy]).group.lowOrders[0];
  assert.deepEqual([row.clicks,row.orders,row.exposure,row.buyers,row.amount,row.ctr,row.clickPayRate,row.noData],[50,0,200,4,1310.2,.25,.08,false]);
  for(const key of ['buyers','amount','ctr','clickPayRate'])assert.notEqual(H.rowSignature(copy),H.rowSignature({...copy,[key]:999}));
  for(const bad of [[a,a],[[id(5).slice(0,10),...a.slice(1)]],[[1234567890123456789,...a.slice(1)]],
    [[...a.slice(0,3),'2026/11/06 至 2026/12/05']],[[...a.slice(0,3),'2026/11/06 至 2026/12/04']],[]])
    assert.throws(()=>parse(bad,fallback));
  assert.throws(()=>H.workbookRows([{rows:[['商品编码','成交订单数','统计周期'],[id(2),'2',a[3]]]}],fallback));
  const caption=['统计周期：'+a[3]];
  assert.deepEqual(H.workbookRows([{rows:[caption,header]}],fallback),[]);
  assert.equal(H.workbookRows([{rows:[caption,header.slice(0,3),a.slice(0,3)]}],fallback)[0].id,a[0]);
  assert.equal(parse([a],{fallback:true,period:30})[0].id,id(1));
  assert.equal(H.count('1万'),null);assert.equal(H.count('—'),null);assert.equal(H.day('2026-02-31'),'');
});

test('自定义年龄含边界；近 7 / 30 天按上海批次日向前算，跨月/跨年/闰日',()=>{
  for(const age of [1,14,3650])assert.equal(H.rules({age}).age,age);
  for(const bad of [{age:0},{age:3651},{age:1.1},{clicks:' '},{orders:-1},{period:14}])assert.throws(()=>H.rules(bad));
  assert.deepEqual(compassDateParams(7,today),{dateType:'21',beginDate:'2026/11/28 00:00:00',endDate:'2026/12/04 00:00:00',range:'2026-11-28/2026-12-04'});
  assert.deepEqual(compassDateParams(30,today),{dateType:'23',beginDate:'2026/11/05 00:00:00',endDate:'2026/12/04 00:00:00',range});
  assert.equal(compassDateParams(30,'2026-01-01').range,'2025-12-02/2025-12-31');
  assert.equal(compassDateParams(7,'2024-03-01').range,'2024-02-23/2024-02-29');
  assert.equal(H.todayCN(Date.parse('2026-12-04T16:01:00Z')),today);
  assert.throws(()=>compassDateParams(7,'2026-02-30'));
});

// Run the serialized function with just browser primitives; an accidental module closure fails here.
async function xhrCall(func,args,body,{status=200,url,raw}={}) {
  let req;
  class XHR {
    constructor(){req=this;this.headers={};this.status=status;}
    open(method,target){this.method=method;this.url=new URL(target);this.responseURL=url || target;}
    setRequestHeader(k,v){this.headers[k]=v;}
    send(){this.responseText=raw ?? JSON.stringify(body);this.onload();}
  }
  const result=await runInNewContext('('+func.toString()+')(args)',{args,URL,URLSearchParams,XMLHttpRequest:XHR});
  assert.equal(req.method,'GET');assert.equal(req.withCredentials,true);assert.equal(req.timeout,20000);
  return {req,result:structuredClone(result)};
}
test('管理 XHR：全部、0-based、只读创建日期，状态缺失进 issues，保留相邻长 ID',async()=>{
  const raw=(n,extra)=>({product_id:id(n),shop_id:101,name:'样例',status:0,check_status:3,
    create_time:'2026-11-5 13:30:00',update_time:'2026-12-04 08:00:00',...extra});
  const body={st:0,page:0,size:20,total:21,data:[raw(0),raw(1,{status:1}),raw(2,{status:2}),raw(3,{check_status:1}),
    raw(4,{status:null,operations:[{key:'offline',status:'enable'}]}),raw(5,{create_time:undefined})]};
  const {req,result}=await xhrCall(fetchRosterPageInPage,{page:0},body);
  assert.equal(req.url.origin+req.url.pathname,'https://fxg.jinritemai.com/product/tproduct/list');
  assert.deepEqual(Object.fromEntries(req.url.searchParams),{page:'0',pageSize:'20',tab:'all',check_status:'',group_id:'',sku_type:'',
    business_type:'4',is_online:'1',not_for_sale_search_type:'1',from_mng:'1',supply_status:'',need_auto_rectify_info:'true',
    need_pay_no_stock_skus:'false',appid:'1',_bid:'ffa_goods'});
  assert.deepEqual(req.headers,{Accept:'application/json, text/plain, */*','X-TT-From-Appid':'ffa-goods','X-TT-From-End':'PC',
    'X-TT-From-Page':'https://fxg.jinritemai.com/ffa/g/list'});
  const p=result.data;assert.ok(result.ok && p.first && !p.last);assert.equal(p.page,1);assert.equal(p.shopId,'101');
  assert.deepEqual(p.rows.map(r=>r.id),[0,1,2,3,4,5].map(id));
  assert.deepEqual(p.rows.map(r=>r.state),['sale','off','off','off','unknown','sale']);
  assert.equal(p.rows[0].date,'2026-11-05');assert.equal(p.rows[5].date,'');
  assert.deepEqual(H.evaluate(job(6,0),p.rows,[]).issues.map(r=>r.id),[id(4),id(5)]);
  assert.ok((await xhrCall(fetchRosterPageInPage,{page:1},{...body,page:1})).result.data.last);
  assert.ok((await xhrCall(fetchRosterPageInPage,{page:0},{...body,data:[raw(0),raw(1,{shop_id:222})]})).result.shopMismatch);
  assert.ok((await xhrCall(fetchRosterPageInPage,{page:0},{...body,data:[raw(0,{product_id:8200000000000000000})]})).result.structureError);
});
test('罗盘 XHR：固定全店参数、实际分页容量及单位；缺失和真正的零分别处理',async()=>{
  const args={pageNo:5,period:30,...compassDateParams(30,today)};
  const field=(k,value,unit=5)=>({[k]:{[k+'_index_values']:{index_values:{value:{unit,value}}}}});
  const row=(n,fields)=>({cell_info:{product_info:{product_id_value:{value:{value_str:id(n)}},product_name_value:{value:{value_str:'样例'}},
    shop_id_value:{value:{value_str:'101'}}},...fields}});
  const body={st:0,page_result:{page_no:5,page_size:10,total:49},data:[
    row(1,{...field('product_show_ucnt',7736),...field('product_click_ucnt',632),...field('pay_cnt',246),...field('pay_ucnt',244),
      ...field('trans_amt',348320,3),...field('product_show_click_converse_uv_rate',.0816959669,4),...field('product_show_pay_converse_uv_rate',.03,4)}),
    row(2,{...field('product_click_ucnt',10),...field('product_show_ucnt',100),...field('pay_cnt',2),...field('pay_ucnt',0,6),...field('trans_amt',23.45,1)}),
    row(3,{...field('product_click_ucnt',5),...field('pay_cnt',2),...field('pay_ucnt',0),...field('product_show_click_converse_uv_rate',0,4)}),
    row(4,{...field('product_click_ucnt',123,6),...field('trans_amt',1,6)})]};
  const {req,result}=await xhrCall(fetchCompassPageInPage,args,body);
  assert.equal(req.url.origin+req.url.pathname,'https://compass.jinritemai.com/compass_api/shop/product/product/product_list');
  assert.deepEqual(Object.fromEntries(req.url.searchParams),{page_no:'5',page_size:'10',sort_field:'trans_amt',is_asc:'false',
    date_type:'23',begin_date:'2026/11/05 00:00:00',end_date:'2026/12/04 00:00:00',
    index_selected:'trans_amt,pay_cnt,product_show_ucnt,product_click_ucnt,pay_ucnt,product_show_pay_converse_uv_rate,first_onshelf_date,product_show_click_converse_uv_rate',
    product_tab:'0',sale_type:'1',terminal_type:'0',content_type:'1',cate_ids:'',cate_ids_original:'0',is_activity:'false',activity_id:'',
    key_word:'',only_abnormal:'false',new_version:'true'});
  assert.deepEqual(req.headers,{Accept:'application/json, text/plain, */*','Agw-Js-Conv':'str','x-e2e-platform':'compass'});
  const p=result.data;assert.ok(result.ok && p.last && !p.first);assert.equal(p.pageSize,10);
  assert.deepEqual(p.rows[0],{id:id(1),name:'样例',shopId:'101',exposure:7736,clicks:632,orders:246,buyers:244,amount:3483.2,ctr:.0816959669,clickPayRate:244/632});
  assert.deepEqual([p.rows[1].amount,p.rows[1].ctr,p.rows[1].buyers,p.rows[1].clickPayRate],[23.45,.1,0,.2]);
  assert.deepEqual([p.rows[2].ctr,p.rows[2].clickPayRate],[0,0]);
  assert.deepEqual([p.rows[3].exposure,p.rows[3].clicks,p.rows[3].orders,p.rows[3].amount,p.rows[3].ctr,p.rows[3].clickPayRate],[0,0,0,null,null,null]);
  const first={pageNo:1,period:7,...compassDateParams(7,today)};
  const empty=await xhrCall(fetchCompassPageInPage,first,{st:0,page_result:{total:0,page_no:1},data:[]});
  assert.equal(empty.req.url.searchParams.get('date_type'),'21');assert.ok(empty.result.data.empty && empty.result.data.last);
  const inferred=await xhrCall(fetchCompassPageInPage,first,{...body,page_result:{page_no:1,total:49}});
  assert.equal(inferred.result.data.pageSize,4);assert.equal(inferred.result.data.last,false);
});
test('登录、验证码、结构变化及伪空列表不当成成功',async()=>{
  for(const [fn,args] of [[fetchRosterPageInPage,{page:0}],[fetchCompassPageInPage,{pageNo:1,period:30,...compassDateParams(30,today)}]]){
    for(const [body,transport,flag] of [[{}, {status:401},'authError'],[null,{url:'https://example.test/login',raw:'<html>登录</html>'},'authError'],
      [{st:1,code:1,msg:'请完成滑块验证'}, {},'captcha']]){
      const {result}=await xhrCall(fn,args,body,transport);assert.equal(result.ok,false);assert.equal(result[flag],true);
    }
    assert.equal((await xhrCall(fn,args,{st:0,data:[]})).result.structureError,true);
  }
  assert.equal((await xhrCall(fetchRosterPageInPage,{page:0},null,{raw:'<html/>'})).result.authError,true);
  assert.equal((await xhrCall(fetchCompassPageInPage,{pageNo:1},null,{raw:'<html/>'})).result.structureError,true);
});
