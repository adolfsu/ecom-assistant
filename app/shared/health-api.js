import { day } from './health.js';

export function compassDateParams(period, todayStr) {
  if (![7, 30].includes(period) || !day(todayStr) || day(todayStr) !== todayStr) throw Error('无效的罗盘周期或批次日期');
  const shiftDay = n => new Date(Date.parse(todayStr) + n * 86400000).toISOString().slice(0, 10);
  const begin = shiftDay(-period), end = shiftDay(-1);
  const stamp = d => d.replaceAll('-', '/') + ' 00:00:00';
  return { dateType: period === 7 ? '21' : '23', beginDate: stamp(begin), endDate: stamp(end), range: begin + '/' + end };
}

// Chrome serializes each of these two functions independently into its site's MAIN world.
export async function fetchRosterPageInPage({ page, pageSize = 20 }) {
  const query = new URLSearchParams({
    page, pageSize, tab: 'all', check_status: '', group_id: '', sku_type: '', business_type: '4',
    is_online: '1', not_for_sale_search_type: '1', from_mng: '1', supply_status: '',
    need_auto_rectify_info: 'true', need_pay_no_stock_skus: 'false', appid: '1', _bid: 'ffa_goods'
  });
  const origin = 'https://fxg.jinritemai.com';
  if (globalThis.location && location.origin !== origin) return { ok: false, authError: true, error: '请在商品管理页面登录后重试' };
  let xhr;
  try {
    xhr = new XMLHttpRequest();
    xhr.open('GET', origin + '/product/tproduct/list?' + query);
    xhr.withCredentials = true;
    xhr.timeout = 20000;
    xhr.setRequestHeader('Accept', 'application/json, text/plain, */*');
    xhr.setRequestHeader('X-TT-From-Appid', 'ffa-goods');
    xhr.setRequestHeader('X-TT-From-End', 'PC');
    xhr.setRequestHeader('X-TT-From-Page', origin + '/ffa/g/list');
    await new Promise((resolve, reject) => {
      xhr.onload = resolve;
      xhr.onerror = xhr.onabort = () => reject(Error('商品管理请求中断，请检查网络后继续'));
      xhr.ontimeout = () => reject(Error('商品管理接口超时，请稍后继续'));
      xhr.send();
    });
  } catch (e) { return { ok: false, transportError: true, error: e.message }; }

  let res;
  try { res = JSON.parse(xhr.responseText); } catch { /* A login or verification page can return HTTP 200. */ }
  const dest = new URL(xhr.responseURL || origin, origin);
  const hint = String(res?.msg || res?.message || (!res ? xhr.responseText.slice(0, 1000) : ''));
  if (/验证码|滑块|风控|安全验证|完成验证|captcha/i.test(hint + dest.pathname)) return { ok: false, captcha: true, error: '商品管理要求安全验证，请在店铺页面完成验证后继续' };
  if ([401, 403].includes(xhr.status) || /login|passport/i.test(dest.hostname + dest.pathname) || /未登录|请.*登录|登录.*(失效|过期)|not logged/i.test(hint) || (!res && xhr.status === 200))
    return { ok: false, authError: true, error: '商品管理登录失效或未返回 JSON，请在店铺页面检查登录后继续' };
  if (xhr.status !== 200 || !(res?.code === 0 || res?.st === 0)) return { ok: false, error: String(res?.msg || '商品管理接口请求失败（HTTP ' + xhr.status + '）') };
  if (!Array.isArray(res.data) || !Number.isSafeInteger(res.total) || res.total < 0 || res.page !== page ||
      (res.size != null && res.size !== pageSize)) return { ok: false, structureError: true, error: '商品管理接口的列表或分页结构已变化' };

  const shops = new Set(), rows = [];
  if (res.shop_id != null && String(res.shop_id).trim()) shops.add(String(res.shop_id).trim());
  for (const item of res.data) {
    const id = typeof item?.product_id === 'string' ? item.product_id.trim() : '';
    if (!/^\d{15,20}$/.test(id)) return { ok: false, structureError: true, error: '商品管理未返回有效的文本商品 ID' };
    if (item.shop_id != null && String(item.shop_id).trim()) shops.add(String(item.shop_id).trim());
    const state = item.status == null ? 'unknown' : item.status === 0 && item.check_status === 3 ? 'sale' : 'off';
    const parts = /^(\d{4})(?:[-/.年](\d{1,2})[-/.月](\d{1,2})日?|(\d{2})(\d{2}))(?=$|[ T])/.exec(String(item.create_time || '').trim());
    const iso = parts && [parts[1], (parts[2] || parts[4]).padStart(2, '0'), (parts[3] || parts[5]).padStart(2, '0')].join('-');
    const date = iso && Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString().slice(0, 10) === iso ? iso : '';
    rows.push({ id, name: String(item.name || '').slice(0, 160), state, date });
  }
  if (shops.size > 1) return { ok: false, shopMismatch: true, error: '商品管理这一页包含多个店铺，请切回同店后重试' };
  return { ok: true, data: { shopId: [...shops][0] || '', page: page + 1, pageSize, total: res.total, rows,
    first: page === 0, last: (page + 1) * pageSize >= res.total, empty: res.total === 0 } };
}

export async function fetchCompassPageInPage({ pageNo, pageSize = 10, period, beginDate, endDate }) {
  const query = new URLSearchParams({
    page_no: pageNo, page_size: pageSize, sort_field: 'trans_amt', is_asc: 'false',
    date_type: period === 7 ? '21' : '23', begin_date: beginDate, end_date: endDate,
    index_selected: 'trans_amt,pay_cnt,product_show_ucnt,product_click_ucnt,pay_ucnt,product_show_pay_converse_uv_rate,first_onshelf_date,product_show_click_converse_uv_rate',
    product_tab: '0', sale_type: '1', terminal_type: '0', content_type: '1', cate_ids: '', cate_ids_original: '0',
    is_activity: 'false', activity_id: '', key_word: '', only_abnormal: 'false', new_version: 'true'
  });
  const origin = 'https://compass.jinritemai.com';
  if (globalThis.location && location.origin !== origin) return { ok: false, authError: true, error: '请在电商罗盘页面登录后重试' };
  let xhr;
  try {
    xhr = new XMLHttpRequest();
    xhr.open('GET', origin + '/compass_api/shop/product/product/product_list?' + query);
    xhr.withCredentials = true;
    xhr.timeout = 20000;
    xhr.setRequestHeader('Accept', 'application/json, text/plain, */*');
    xhr.setRequestHeader('Agw-Js-Conv', 'str');
    xhr.setRequestHeader('x-e2e-platform', 'compass');
    await new Promise((resolve, reject) => {
      xhr.onload = resolve;
      xhr.onerror = xhr.onabort = () => reject(Error('罗盘请求中断，请检查网络后继续'));
      xhr.ontimeout = () => reject(Error('罗盘接口超时，请稍后继续'));
      xhr.send();
    });
  } catch (e) { return { ok: false, transportError: true, error: e.message }; }

  let res;
  try { res = JSON.parse(xhr.responseText); } catch { /* May be HTML. Do not treat it as an empty list. */ }
  const dest = new URL(xhr.responseURL || origin, origin);
  const hint = String(res?.msg || res?.message || (!res ? xhr.responseText.slice(0, 1000) : ''));
  if (xhr.status === 429 || /风控|滑块|验证|频繁|限流|captcha/i.test(hint + dest.pathname))
    return { ok: false, captcha: true, error: String(res?.msg || '罗盘接口受限或需要安全验证') };
  if (xhr.status === 401 || /login|passport/i.test(dest.hostname + dest.pathname) || /未登录|请.*登录|登录.*(失效|过期)|not logged/i.test(hint))
    return { ok: false, authError: true, error: '罗盘登录已失效，请登录同一家店铺后继续' };
  if (xhr.status !== 200 || (res && res.st !== 0)) return { ok: false, apiError: true, error: String(res?.msg || '罗盘接口返回异常（HTTP ' + xhr.status + '）') };
  const info = res?.page_result;
  if (!Array.isArray(res?.data) || !Number.isSafeInteger(info?.total) || info.total < 0 || info.page_no !== pageNo)
    return { ok: false, structureError: true, error: '罗盘接口的列表或分页结构已变化' };
  const actualSize = info.page_size || res.data.length || pageSize;
  if (!Number.isSafeInteger(actualSize) || actualSize < 1) return { ok: false, structureError: true, error: '罗盘返回了无效的分页容量' };

  const cellVal = (cell, key) => {
    const entry = cell?.[key]?.[key + '_index_values']?.index_values?.value;
    if (entry?.unit === 6 || entry?.value == null || String(entry.value).trim() === '') return null;
    const value = Number(entry.value);
    return Number.isFinite(value) ? value : null;
  };
  const shops = new Set(), rows = [];
  if (res.shop_id != null && String(res.shop_id).trim()) shops.add(String(res.shop_id).trim());
  for (const item of res.data) {
    const cell = item?.cell_info, product = cell?.product_info;
    const rawId = product?.product_id_value?.value?.value_str;
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!/^\d{15,20}$/.test(id)) return { ok: false, structureError: true, error: '罗盘商品结构已变化，未返回有效的文本商品 ID' };
    const shopId = String(product.shop_id_value?.value?.value_str || '').trim();
    if (shopId) shops.add(shopId);
    const exposure = cellVal(cell, 'product_show_ucnt') ?? 0, clicks = cellVal(cell, 'product_click_ucnt') ?? 0;
    const orders = cellVal(cell, 'pay_cnt') ?? 0, buyers = cellVal(cell, 'pay_ucnt');
    const amount = cellVal(cell, 'trans_amt'), unit = cell.trans_amt?.trans_amt_index_values?.index_values?.value?.unit;
    rows.push({ id, name: String(product.product_name_value?.value?.value_str || '').slice(0, 160), shopId,
      exposure, clicks, orders, buyers: buyers ?? 0, amount: unit === 3 && amount !== null ? Math.round(amount) / 100 : amount,
      ctr: cellVal(cell, 'product_show_click_converse_uv_rate') ?? (exposure > 0 ? clicks / exposure : null),
      clickPayRate: clicks > 0 ? (buyers ?? orders) / clicks : null });
  }
  if (shops.size > 1) return { ok: false, shopMismatch: true, error: '罗盘这一页包含多个店铺，请切回同店后重试' };
  return { ok: true, data: { shopId: [...shops][0] || '', page: pageNo, pageSize: actualSize, total: info.total, rows,
    ...(!info.page_size ? {inferredSize:true} : {}),
    first: pageNo === 1, last: pageNo * actualSize >= info.total, empty: info.total === 0 } };
}
