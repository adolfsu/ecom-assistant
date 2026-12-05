// Serialized by chrome.scripting.executeScript. All helpers must live inside this function.
export async function healthPage({source, action = 'read', shopHint = '', period = 30, onlySale = false, offset = null}) {
  const txt = n => (n?.innerText ?? n?.textContent ?? '').replace(/\u00a0/g,' ').trim();
  const compact = t => String(t || '').replace(/\s+/g,'');
  const all = (s,r=document) => Array.from(r.querySelectorAll(s));
  const visible = n => !!n && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden';
  const shown = (s,r) => all(s,r).filter(visible);
  const leaves = root => [root,...all('*',root)].filter(n=>visible(n) && !n.children.length && txt(n));
  const exact = (root, values) => all('span,div,label,li,button,a,[role="tab"]',root)
    .filter(n=>!n.closest('table,[role="dialog"]') && visible(n) && values.includes(compact(txt(n))))
    .sort((a,b)=>a.childElementCount-b.childElementCount);
  const selected = n => !!n && (n.matches(':checked,[aria-selected="true"],[aria-checked="true"],[aria-current="page"]') ||
    /(?:^|[\s_-])(?:active|selected|current|checked)(?:$|[\s_-])/i.test(n.className || '') || !!n.querySelector('input:checked'));
  const active = n => [n,n?.parentElement,n?.parentElement?.parentElement,n?.closest('[role="tab"],label,li')].some(selected);
  const disabled = n => !!n?.closest(':disabled,[aria-disabled="true"],[class*="disabled" i]') || !!n?.querySelector(':disabled');
  const fail = s=>{throw Error(s);};
  const sleep = ms=>new Promise(r=>setTimeout(r,ms));
  const tableInfo = (generic=false) => {
    let productHeader=false;
    for (const table of shown('table')) {
      const head = all('thead tr',table).at(-1);
      const names = head && [...head.cells].map(c=>[...new Set([compact(txt(c)),...leaves(c).map(n=>compact(txt(n)))])]);
      if (!names) continue;
      const find = (...labels)=>names.findIndex(arr=>labels.some(v=>arr.includes(v)));
      const info=find('商品信息','商品名称','商品ID','商品编码');
      if(info<0)continue;
      productHeader=true;
      // A sort indicator changes the caption, not the business meaning of the column.
      const captions=[...head.cells].map(c=>compact(txt(c)).replace(/[▲▼▴▾↑↓]$/,'').replace(/(?:升序|降序|[（(](?:升序|降序)[）)])$/,''));
      const created=captions.indexOf('创建时间'), listed=captions.indexOf('上架时间'), state=find('状态','销售状态','商品状态');
      if(!generic && source==='roster' && !onlySale && created<0)continue;
      if(!generic && source==='roster' && onlySale && listed<0 && state<0 && find('操作')<0)continue;
      if(!generic && source==='compass' && find('成交订单数','商品点击人数','成交金额','商品曝光人数')<0)continue;
      // Some component libraries render the header and the body in sibling tables.
      const wrap = table.closest('[class*="table-wrapper" i],[class*="table-container" i]') || table.parentElement;
      const body = table.tBodies.length ? table : shown('table',wrap).find(t=>t.tBodies.length);
      if (body) return {table:body,info,created,state:state>=0?state:(onlySale?listed:created),clicks:find('商品点击人数','点击人数'),orders:find('成交订单数','支付订单数'),exposure:find('商品曝光人数','曝光人数')};
    }
    if(generic)return null;
    if(source==='roster' && productHeader)fail(onlySale?'「售卖中」的商品表尚未就绪，请在商品管理页面加载后继续采集':'商品管理「全部」未显示「创建时间」列，请确认该列可见后继续采集');
    fail('未找到商品明细表头，请确认页面已加载');
  };
  const identity = () => {
    const elems = shown('[data-shop-name],[data-shop-id],[class*="shopName" i],[class*="shop-name" i],[class*="shop_name" i],[class*="store-name" i],[aria-label^="当前店铺"],[aria-label^="店铺名称"]')
      .filter(n=>!n.closest('table,form,[role="listbox"],[role="dialog"],[role="option"]'));
    const names = new Set(), ids = new Set();
    const add = s=>{ const v=String(s || '').trim().replace(/^(?:当前店铺|店铺名称)\s*[:：]\s*/,'');
      if (v.length>=2 && v.length<=64 && !/[\r\n]|^(店铺|店铺名称|当前店铺|切换店铺|店铺管理|全部店铺)$/.test(v)) names.add(v); };
    for (const el of elems) {
      const id = el.dataset.shopId; if (/^\d+$/.test(id || '')) ids.add(id);
      add(el.dataset.shopName || el.getAttribute('aria-label') || el.title || txt(el));
    }
    const hint = shopHint.trim();
    if (hint && !/^(?:店铺|店铺名称|当前店铺|切换店铺|全部|商品|首页|商品管理|商品列表)$/.test(hint) && hint.length >= 2 && ids.size<=1 &&
      shown('span,div,a,b,strong',document).some(n=>!n.closest('table,form,[role="listbox"],[role="dialog"],[role="option"]') &&
        n.closest('[data-shop-name],[data-shop-id],[class*="shop" i],[class*="store" i],[class*="merchant" i],[aria-label*="店铺"]') &&
        !n.childElementCount && txt(n) === hint) && (!names.size || names.has(hint))) return {name:hint,id:ids.size===1?[...ids][0]:''};
    if (ids.size>1 || names.size>1 || (!ids.size && !names.size)) fail('无法唯一识别店铺。请在侧栏填写两个页面都显示的完整店名并重试');
    return {id:[...ids][0] || '',name:[...names][0] || ''};
  };
  const tabScope = () => {
    const full = exact(document,['全部','全部商品']);
    if (source === 'roster') {
      const sales = exact(document,['售卖中','在售','出售中']);
      for (const sale of sales) for (let parent=sale.parentElement,k=0;parent && k<7;parent=parent.parentElement,k++) {
        if(parent.querySelector('table,form') || parent===document.body)break;
        const n=full.find(v=>parent.contains(v));
        if (n && /已下架|审核中|封禁/.test(txt(parent)) && txt(parent).length<500) return {all:n,sale,strip:parent};
      }
      fail('无法确认商品管理的「全部 / 售卖中」状态页签');
    }
    // A selected "全部" in a radio filter cannot prove the product tab is selected.
    const tabs=full.filter(n=>!n.closest('label,form,[role="radiogroup"],[role="listbox"]'));
    return {all:tabs.find(active) || tabs.find(n=>n.closest('[role="tablist"]'))};
  };
  const rosterActive = (n,strip)=>{
    for(;n && n!==strip;n=n.parentElement)if(selected(n))return true;
    return false;
  };
  const inRosterScope = s=>rosterActive(onlySale?s.sale:s.all,s.strip) && !rosterActive(onlySale?s.all:s.sale,s.strip);
  const rosterScope = ()=>{
    const s=tabScope();
    if(!inRosterScope(s))fail(onlySale?'尚未切到商品管理「售卖中」，无法核对在售状态':'尚未切到商品管理「全部」，无法读取创建时间');
    return s;
  };
  const panelFor=(table,strip)=>{
    for(let panel=table.parentElement;panel;panel=panel.parentElement)if(panel.contains(strip))return panel;
  };
  const tableRows=table=>table?[...table.tBodies].flatMap(b=>[...b.rows]).filter(r=>visible(r) && txt(r)):[];
  async function prepareRoster() {
    const until=Date.now()+10000;
    const wait=async check=>{
      for(;;){
        try{return check();}catch(e){if(Date.now()>=until)throw e;}
        await sleep(200);
      }
    };
    const s=await wait(tabScope);
    // Keep the pre-click rows in this tab's extension world. A retry must not accept the
    // same stale rows merely because the new tab and its header are already highlighted.
    const key='__ecHealthRosterTransition';
    if(!inRosterScope(s)){
      const before=tableRows(tableInfo(true)?.table);
      globalThis[key]={onlySale,rows:new Map(before.map(tr=>[tr,txt(tr)]))};
      (onlySale?s.sale:s.all).click();
    }
    return wait(()=>{
      const selected=rosterScope();loadCheck();
      const current=tableInfo().table, pending=globalThis[key];
      if(pending?.onlySale===onlySale && pending.rows.size){
        const rows=tableRows(current);
        if(!rows.length || (rows.length===pending.rows.size && rows.every(tr=>pending.rows.get(tr)===txt(tr))))
          fail('页签已切换，商品行尚未刷新。请在商品管理工作页刷新后继续采集');
      }
      delete globalThis[key];
      return panelFor(current,selected.strip);
    });
  }
  const range = () => {
    const dates = t=>(String(t).match(/20\d\d[-/.年]\d{1,2}[-/.月]\d{1,2}日?/g)||[]).map(s=>{
      const [y,m,d]=s.match(/\d+/g); return y+'-'+m.padStart(2,'0')+'-'+d.padStart(2,'0');
    });
    const wanted = exact(document,['近'+period+'天']).find(active);
    if (!wanted) fail('未确认罗盘已选中近'+period+'天');
    const candidates = new Set();
    const consider = n=>{
      if (!n || n.querySelector('tbody') || txt(n).length > 650) return;
      const ds=dates([txt(n),...shown('input',n).map(i=>i.value)].join(' '));
      const distinct=[...new Set(ds)];
      if (distinct.length===2) candidates.add(distinct.join('/'));
    };
    for (let n=wanted,k=0;n && k<10;n=n.parentElement,k++) consider(n);
    for (const n of shown('[class*="date" i],[class*="picker" i],[class*="range" i],[aria-label*="日期"]')) {
      if (!n.closest('table, [role="dialog"]')) consider(n);
    }
    if (candidates.size!==1) fail('无法唯一确认罗盘实际起止日期');
    return [...candidates][0];
  };
  const pager = (table,limit) => {
    let controls;
    for (let area=table.parentElement;area;area=area.parentElement) {
      const roots = shown('ul[class*="pagination" i],nav[aria-label*="分页"],[role="navigation"][aria-label*="分页"],[class*="pagination" i]',area)
        .filter(n=>!n.matches('li,button,a,input') && !n.closest('li') && (n.querySelector('li') || n.querySelector('[aria-current="page"]')));
      if (roots.length) {
        const inner=roots.filter(n=>!roots.some(r=>r!==n && n.contains(r)));
        if (inner.length!==1) fail('商品表对应多个分页栏');
        controls=inner[0];break;
      }
      if(area===limit)break;
    }
    if (!controls) return null;
    const buttons=shown('button,li,a,[role="button"]',controls);
    const arrow=(label,cls)=>buttons.find(n=>{
      // A long list also has a pagination-jump-next item before the adjacent-page arrow.
      const jump=n.closest('[class*="jump" i],[class*="ellipsis" i]');
      if(jump && jump!==controls && controls.contains(jump))return false;
      return [...n.classList].some(c=>cls.test(c)) ||
        [n.title,n.getAttribute('aria-label'),txt(n)].some(v=>label.test(compact(v)));
    });
    const prev=arrow(/^(?:上一页|prev(?:ious)?(?:page)?|‹)$/i,/(?:^|[-_])(?:page|pager|pagination)(?:[-_]item)?[-_]prev$|^prev$/i);
    const next=arrow(/^(?:下一页|next(?:page)?|›)$/i,/(?:^|[-_])(?:page|pager|pagination)(?:[-_]item)?[-_]next$|^next$/i);
    const current=shown('[aria-current="page"],li,button',controls).find(n=>selected(n) && /^\d+$/.test(txt(n)));
    const m=txt(controls).match(/共\s*([\d,]+)\s*(?:条|件|个)/);
    const one=shown('li,button,a',controls).find(n=>txt(n)==='1' && !disabled(n));
    const sizes=new Set();
    for(const n of [controls,...shown('select,span,li,div,button,[role="combobox"]',controls)]){
      if(n.closest('[role="listbox"],[role="option"]'))continue;
      const option=n.matches('select')?n.selectedOptions[0]:n;
      const hit=compact(txt(option)).match(/^(?:每页(\d+)(?:条|件|个)|(\d+)(?:条|件|个)[/／每]?页)$/);
      if(hit)sizes.add(Number(hit[1]||hit[2]));
    }
    if(sizes.size>1)fail('分页栏的每页条数不一致，请收起分页选项后继续');
    return {controls,prev,next,one,page:current?Number(txt(current)):null,total:m?Number(m[1].replace(/,/g,'')):null,pageSize:[...sizes][0] || null};
  };
  const rosterTotal = (table,strip,pagerTotal) => {
    const totals=new Set(pagerTotal==null?[]:[pagerTotal]);
    const panel=panelFor(table,strip);
    // The "全部" toolbar can show 渠道品管理 instead of the batch action buttons.
    const actions=['批量下架','批量上架','批量修改','渠道品管理'];
    for(const btn of panel?exact(panel,actions):[]) {
      if(btn.closest('table,aside,form,[role="dialog"]') || !(strip.compareDocumentPosition(btn)&Node.DOCUMENT_POSITION_FOLLOWING) ||
        !(btn.compareDocumentPosition(table)&Node.DOCUMENT_POSITION_FOLLOWING))continue;
      for(let bar=btn.parentElement;bar && bar!==panel && !bar.querySelector('table,form') && !bar.contains(strip);bar=bar.parentElement) {
        const labels=[...shown('span,div,p,b,strong,em,small',bar).map(txt),
          ...[...bar.childNodes].filter(n=>n.nodeType===Node.TEXT_NODE).map(n=>n.textContent)];
        const matches=labels.map(t=>compact(t).match(/^共(\d{1,3}(?:,\d{3})+|\d+)(?:条|件|个)$/)).filter(Boolean);
        if(matches.length){for(const m of matches)totals.add(Number(m[1].replace(/,/g,'')));break;}
      }
    }
    if(totals.size>1)fail('商品列表显示的总数不一致，请等列表刷新后继续采集');
    return [...totals][0] ?? null;
  };
  const filtersClear = () => {
    const priceName=/^(?:(?:商品|销售)?(?:售价|价格)(?:范围|上限|下限)?|(?:最低|最高)(?:售价|价格|价))[:：]?/;
    const priceLabel=s=>{
      const v=compact(s);
      return priceName.test(v) && /^[¥￥\d.,元~～至–—-]*$/.test(v.replace(priceName,''));
    };
    const emptyPriceUnit=(n,text)=>{
      if(source!=='roster' || !/^[¥￥](?:[~～至–—-][¥￥])?$/.test(compact(text).replace(priceName,'')))return false;
      // A literal ¥ in a product search is still a filter. Only ignore the mask in a price field.
      const labels=[...(n.labels || []),...(n.getAttribute('aria-labelledby') || '').split(/\s+/).map(id=>id && document.getElementById(id)).filter(Boolean)];
      if(labels.some(l=>priceLabel(txt(l))) || priceLabel(n.getAttribute('placeholder')))return true;
      for(let field=n;field && !field.matches('form,main,body,[role="search"]');field=field.parentElement){
        if(field.querySelector('table'))break;
        if(priceLabel(field.getAttribute('aria-label')) || priceLabel(txt(field)))return true;
      }
      return false;
    };
    const areas = shown('form,[role="search"],[class*="filter" i],[class*="search-form" i]');
    // Compass also renders some filter forms as unlabelled divs around "查询".
    for(const q of shown('button').filter(n=>compact(txt(n))==='查询')) {
      for(let a=q.parentElement,k=0;a && k<9;a=a.parentElement,k++){
        if(a.querySelector('table'))break;
        if(a.querySelector('input,select,[role="combobox"],label'))areas.push(a);
      }
    }
    const filterControls = new Set(areas.flatMap(a=>shown('input,select,[role="combobox"],[role="spinbutton"],[class*="selection-item"],label:has(input:checked),[role="radio"][aria-checked="true"]',a)));
    for (const n of shown('input[placeholder*="商品"],input[placeholder*="搜索"]')) filterControls.add(n);
    for (const n of filterControls) {
      if (n.closest('table,[class*="pagination" i],[role="tablist"]') || n.matches('input[type="hidden"]')) continue;
      if (source==='compass' && n.closest('[class*="picker" i]') && compact(n.value || '') && /20\d\d[-/.]/.test(n.value)) continue;
      if (n.matches('input[type="radio"],input[type="checkbox"]') && !n.checked) continue;
      const number=n.matches('[role="spinbutton"]') && n.getAttribute('aria-valuenow')?.trim();
      const text = number || (n.matches('input[type="radio"],input[type="checkbox"]') ? txt(n.closest('label')) :
        n.matches('input') ? n.value : n.matches('select') ? txt(n.selectedOptions[0]) : txt(n));
      if(emptyPriceUnit(n,text))continue;
      if (text?.trim() && !/^(全部(?:商品|类目|渠道|品牌|分类)?|不限|全店|请选择.*|所有商品|创建时间|商品ID|商品名称|商品编号)$/.test(compact(text))) fail('列表仍有额外筛选：'+text.trim().slice(0,30)+'。请清除后重试');
    }
  };
  const loadCheck = () => {
    if (shown('table[aria-busy="true"],[role="table"][aria-busy="true"],.auxo-spin-spinning,.ant-spin-spinning,[class*="table-loading" i]').length) fail('商品列表正在加载');
  };
  function pageContext(){
    loadCheck();
    const roster=source==='roster', scope=roster?rosterScope():tabScope(), sale=roster && onlySale;
    if (!roster && !active(scope.all)) fail('无法确认罗盘已选中「全部」商品');
    const fi=tableInfo(), root=fi.table;
    if (source==='compass' && /(?:仅|只|最多)(?:展示|显示|支持查看)(?:数据)?前?\s*[\d,]+\s*(?:条|件|个商品)/.test(txt(document.body))) fail('罗盘当前列表有展示上限，不能确认全店范围');
    filtersClear();
    const shop=identity(), actual=source==='compass'?range():'', pg=pager(root,roster?panelFor(root,scope.strip):null);
    const total=roster?rosterTotal(root,scope.strip,pg?.total):pg?.total;
    return {fi,root,sale,shop,actual,pg,total};
  }
  function rowsAt({fi,root,sale}) {
    const rows=[], emptyText=/^(?:暂无数据|暂无商品|暂无相关商品|没有符合条件的商品)$/;
    const col=(row,i)=>i>=0?row.cells[i]:null;
    const metric = el=>{
      if (!el) return null;
      // Keep each candidate separate. Never parse a concatenated "50 20%".
      const textNodes=[];
      const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
      while(walker.nextNode()) {const node=walker.currentNode,s=node.nodeValue.trim();
        if (s && visible(node.parentElement)) textNodes.push({s,el:node.parentElement});}
      const values=textNodes.filter(o=>/^[+-]?[\d,.]+(?:%|万|亿)?$|^[-—/]+$/.test(o.s));
      if (values.length===1 && (textNodes.length===1 || (textNodes[0]===values[0] && textNodes.some(n=>/较上期|对比|环比|同比/.test(n.s))))) return values[0].s;
      if (values.length===2) {
        const path=n=>{const v=[];for(;n && n!==el;n=n.parentElement)v.unshift(n.tagName+':'+[...n.parentElement.children].indexOf(n));return v.join('/');};
        const sig=values.map(v=>path(v.el)).join('|');
        if (sig && values[0].el!==values[1].el) return {values:values.map(o=>o.s),sig};
      }
      return null;
    };
    for (const body of root.tBodies) for (const tr of body.rows) {
      if (!visible(tr)) continue;
      const info=col(tr,fi.info), raw=txt(info), rowText=txt(tr);
      if (!rowText || (['商品信息','商品名称','商品ID','商品编码'].includes(compact(raw)) && /操作|成交订单数|创建时间/.test(rowText)) ||
        emptyText.test(compact(rowText))) continue;
      const id = raw.match(/(?:商品\s*)?(?:ID|编码|编号)\s*[:：]?\s*(\d{15,20})(?!\d)/i)?.[1] ||
        (/^\d{15,20}$/.test(raw)?raw:null);
      if (!id) fail('发现无法识别商品 ID 的数据行，停止本页核对');
      const name=(leaves(info).map(txt).find(s=>!/^(\d|ID\s*[:：]?\s*$|复制链接)/i.test(s) && !s.includes(id)) || '').slice(0,160);
      if (source==='roster') {
        const cell=col(tr,fi.state);
        const status=(cell?leaves(cell):[]).filter(n=>!n.closest('button,a,[role="button"]')).map(n=>compact(txt(n)));
        const on=status.some(s=>/^(售卖中|在售中?|出售中|销售中|已上架)$/.test(s));
        const off=status.some(s=>/^(已下架|下架中|已封禁|已删除|封禁中|平台封禁|禁售|违规下架|审核中|草稿)$/.test(s));
        const state=off && !on?'off':!off && (on || sale)?'sale':'unknown';
        if(sale)rows.push({id,state});
        else rows.push({id,name,state,date:txt(col(tr,fi.created)).match(/20\d\d[-/.年]\d{1,2}[-/.月]\d{1,2}日?/)?.[0] || ''});
      } else rows.push({id,name,clicks:metric(col(tr,fi.clicks)),orders:metric(col(tr,fi.orders)),exposure:metric(col(tr,fi.exposure))});
    }
    const emptyArea=root.closest('[class*="table-wrapper" i],[class*="table-container" i]') || root;
    const isEmpty=!rows.length && shown('td,[class*="empty" i]',emptyArea).some(n=>emptyText.test(compact(txt(n))));
    return {rows,isEmpty};
  }
  function snapshot(ctx,{rows,isEmpty}) {
    const {fi,sale,shop,actual,pg,total}=ctx;
    if (!pg && (!isEmpty || (total!=null && total!==0))) fail('无法确认商品总数和分页边界');
    if (pg && (!pg.page || !pg.prev || !pg.next) && !(isEmpty && total===0)) fail('无法确认当前页或上一页、下一页状态');
    return {shop,range:actual,scope:sale?'sale':'all',rows,empty:isEmpty,page:pg?.page || 1,total:total ?? (isEmpty?0:null),pageSize:pg?.pageSize || null,
      first:pg?.prev?disabled(pg.prev):isEmpty,last:pg?.next?disabled(pg.next):isEmpty,
      columns:source==='compass'?fi.clicks>=0 && fi.orders>=0:true};
  }
  async function readPage() {
    let ctx=pageContext();const p=snapshot(ctx,rowsAt(ctx));
    if(!ctx.pg || p.empty)return p;
    const prior=p.page===1?0:offset?.page===p.page?offset.count:null;
    const expected=p.pageSize==null ? (p.last && p.total!=null && prior!=null?p.total-prior:null) :
      p.total!=null?Math.min(p.pageSize,p.total-(p.page-1)*p.pageSize):p.last?null:p.pageSize;
    const count=rows=>new Set(rows.map(r=>r.id)).size;
    if(expected!=null && count(p.rows)===expected)return p;
    const short=n=>{
      const error=Error((source==='compass'?'电商罗盘':onlySale?'商品管理「售卖中」':'商品管理「全部」')+
        '第 '+p.page+' 页读到 '+n+' 条，应有 '+expected+' 条'+(p.total==null?'':'（列表共 '+p.total+' 条）')+'，未计入本页');
      error.pageIncomplete=true;throw error;
    };
    if(expected!=null && (expected<0 || count(p.rows)>expected))short(count(p.rows));

    // Virtual tables recycle rows while scrolling, even when the page number does not change.
    const doc=document.scrollingElement;
    let viewport=ctx.root.parentElement;
    while(viewport && viewport!==doc && !(viewport.clientHeight && viewport.scrollHeight>viewport.clientHeight+1 &&
      /auto|scroll|overlay/.test(getComputedStyle(viewport).overflowY)))viewport=viewport.parentElement;
    viewport ||= doc;
    const height=()=>viewport.clientHeight;
    const max=()=>Math.max(0,viewport.scrollHeight-height());
    const clamp=y=>Math.max(0,Math.min(max(),y));
    const scroll=y=>viewport.scrollTo({top:clamp(y),behavior:'instant'});
    const saved=viewport.scrollTop, seen=new Map(), until=Date.now()+75000;
    const key=c=>JSON.stringify([c.pg?.page,c.pg?.pageSize,c.total,c.sale,c.shop.id,c.shop.name,c.actual,
      disabled(c.pg?.prev),disabled(c.pg?.next),c.fi.info,c.fi.created,c.fi.state,c.fi.clicks,c.fi.orders,c.fi.exposure]);
    const initialKey=key(ctx);
    function collect(rows){
      for(const r of rows){
        if(seen.has(r.id) && JSON.stringify(seen.get(r.id))!==JSON.stringify(r))fail('同一页中商品数据发生变化，请重读本页');
        seen.set(r.id,r);
      }
      if(expected!=null && seen.size>expected)short(seen.size);
    }
    const verify=()=>{const current=pageContext();
      if(key(current)!==initialKey)fail('滚动期间页码、范围或列表总数发生变化，请重读本页');
      return current;
    };
    const result=()=>{verify();return {...p,rows:[...seen.values()]};};
    const readWindow=()=>{
      loadCheck();
      if(!ctx.root.isConnected)ctx=verify();
      if(!viewport.contains(ctx.root))fail('滚动期间商品表容器已变更，请重读本页');
      return rowsAt(ctx).rows;
    };
    try{
      // The first mounted row can itself be translated far down the virtual spacer.
      // Always traverse from the scroll owner's beginning, even when resuming near its bottom.
      if(saved>1){scroll(0);await sleep(100);}
      for(let steps=0;steps<400 && Date.now()<until;steps++){
        collect(readWindow());
        if(expected!=null && seen.size===expected)return result();
        // A virtual table can position a short table in a taller spacer. Use the scroll
        // owner's extent too; stopping at the bottom of the currently mounted rows loses IDs.
        const pos=viewport.scrollTop;
        if(pos>=max()-1){
          // Give lazy rows / a growing spacer a chance to arrive at the last position.
          await sleep(250);collect(readWindow());
          if(expected!=null && seen.size===expected)return result();
          if(viewport.scrollTop>=max()-1){
            if(expected!=null)short(seen.size);
            return result();
          }
        }
        scroll(viewport.scrollTop+Math.max(1,Math.floor(height()*0.65)));
        await sleep(100);
      }
      if(expected!=null)short(seen.size);
      fail('第 '+p.page+' 页尚未滚动到列表底部，未计入本页');
    }finally{if(viewport.isConnected && viewport.scrollTop!==saved)scroll(saved);}
  }
  try {
    if (action==='identity') return {ok:true,data:identity()};
    if (action==='prepare') {
      let area=document;
      if(source==='roster')area=await prepareRoster();else tableInfo();
      const reset=exact(area,['重置','清空筛选']).find(n=>n.closest('button,[role="button"]'));
      if (reset) { reset.click(); await sleep(350); }
      if(source==='roster')rosterScope();
      else {
        const target=tabScope().all;
        if (!target) fail('未找到全店商品页签');
        if (!active(target)) {target.click();await sleep(350);}
      }
      const q=shown('button',area).find(n=>!n.closest('table,[role="dialog"]') && compact(txt(n))==='查询');
      if(q && !disabled(q)){q.click();await sleep(350);}
      return {ok:true};
    }
    if (action==='first' || action==='next') {
      const scope=source==='roster'?rosterScope():null, table=tableInfo().table;
      const pg=pager(table,scope?panelFor(table,scope.strip):null);
      if (action==='first' && (!pg || pg.page===1)) return {ok:true};
      const button=action==='first'?pg?.one:pg?.next;
      if (!button || disabled(button)) fail('找不到指定的可用分页按钮');
      const target=button.matches('li')?shown('button,a,[role="button"]',button)[0] || button:button;
      target.click();return {ok:true};
    }
    return {ok:true,data:await readPage()};
  } catch(e) {return {ok:false,error:e.message,...(e.pageIncomplete?{pageIncomplete:true}:{})};}
}
