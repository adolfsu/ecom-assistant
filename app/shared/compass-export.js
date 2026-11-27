/*
 * 罗盘一键导出 · 预设与列匹配（纯逻辑，不碰 DOM、不碰 chrome）。
 *
 * 侧边栏用它在界面上算「这一版会勾哪几列、哪几列页面上没有」；
 * compass.js 注入到罗盘页面后，用同一套规则对真实复选框做勾/取消。
 * 两边的归一化与匹配规则必须一模一样，否则界面说"会勾 10 列"、页面只勾上 7 列。
 * 一致性由 tests/check-compass.js 用同一组用例分别跑两份实现来钉住。
 *
 * 为什么按「列名」而不是下标：罗盘的指标是可自定义的，列的顺序和数量每次都能变，
 * 只有列名相对稳定（而且 alias 能兜住改名）。
 */

/** 分析必需列：用户没勾也补上，否则导出的表在「商品体检」里跑不动 */
export const ESSENTIAL = [
  { key: 'id', label: '商品编码', names: ['商品编码', '商品ID', '商品编号'] },
  { key: 'name', label: '商品名称', names: ['商品名称', '商品名'] },
  { key: 'listedAt', label: '上架时间', names: ['上架时间', '首次上架时间', '创建时间'] },
  { key: 'exposure', label: '商品曝光人数', names: ['商品曝光人数', '曝光人数'] },
  { key: 'clicks', label: '商品点击人数', names: ['商品点击人数', '点击人数', '点击UV'] },
  { key: 'orders', label: '成交订单数', names: ['成交订单数', '订单数', '成交单数'] },
  { key: 'amount', label: '成交金额', names: ['成交金额', '支付金额', '成交额'] },
];

/** 首次使用没有读过页面时的推荐清单（按名字对，对不上自动忽略） */
export const DEFAULT_COLUMNS = [
  '商品编码',
  '商品名称',
  '上架时间',
  '商品曝光人数',
  '商品点击人数',
  '成交人数',
  '成交订单数',
  '成交金额',
  '曝光点击率（人数）',
  '曝光支付率（人数）',
];

export const PERIODS = [
  { value: '', label: '保持页面当前设置' },
  { value: '近1天', label: '近 1 天' },
  { value: '近7天', label: '近 7 天' },
  { value: '近14天', label: '近 14 天' },
  { value: '近30天', label: '近 30 天' },
  { value: '近90天', label: '近 90 天' },
];

/** 已知的商品列表列清单，首次使用即可选列。手动探测后使用罗盘返回的清单。 */
export const DEFAULT_AVAILABLE = [
  ...DEFAULT_COLUMNS, '载体', '终端类型', '品类', '自营/合作', '结算金额', '退款后用户支付金额（支付时间）',
  '商品曝光次数', '商品点击次数', '用户支付金额', '投放消耗（店铺被投）', '投放费比（剔除退款、店铺被投）',
  '投放消耗（推商品）', '退款金额（支付时间）', '净成交金额', '点击支付率（人数）',
];

export const DEFAULT_PRESET = {
  columns: DEFAULT_COLUMNS.slice(),
  period: '',
  // true = 严格按清单：清单外的列一律取消。false = 只补不减
  strict: true,
  // 上次从页面读到的列清单，重开面板不用再读一遍
  available: [],
  periods: [],
  checkedAt: 0,
};

/* ---------------- 归一化 ---------------- */

export function normText(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normLabel(value) {
  return normText(value).toLowerCase().replace(/（/g, '(').replace(/）/g, ')');
}

export function looseOf(value) {
  return normLabel(value).replace(/\(.*?\)$/, '');
}

export function isAllLabel(value) {
  return /^(全选|全不选|全部|全选本页)$/.test(normText(value).replace(/\s+/g, ''));
}

export function normalizePreset(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const labels = list => [...new Set((Array.isArray(list) ? list : [])
    .map(normText).filter(item => item && !isAllLabel(item)))];
  const columns = labels(source.columns);
  const available = labels(source.available);
  return {
    columns: columns.length ? columns : DEFAULT_COLUMNS.slice(),
    period: typeof source.period === 'string' ? source.period : '',
    strict: source.strict !== false,
    available,
    periods: labels(source.periods),
    checkedAt: Number(source.checkedAt || 0),
  };
}

/* ---------------- 匹配 ---------------- */

/** 同一指标的不同叫法：罗盘改过名，用户预设里也可能还留着旧叫法 */
export const ALIAS_GROUPS = [
  ['商品编码', '商品ID', '商品编号'],
  ['商品名称', '商品名', '商品标题'],
  ['上架时间', '上架日期', '首次上架时间', '创建时间'],
  ['商品曝光人数', '曝光人数', '曝光UV'],
  ['商品点击人数', '点击人数', '点击UV'],
  ['成交人数', '支付人数'],
  ['成交订单数', '成交单数', '订单数', '支付订单数', '成交单量'],
  ['成交金额', '支付金额', '成交额'],
  ['曝光支付率（人数）', '曝光支付率', '支付率'],
  ['曝光点击率（人数）', '曝光点击率', '点击率'],
  ['点击支付率（人数）', '点击支付率', '转化率'],
];

/** 先按字面匹配：精确 → 去尾缀括号 → 互相包含 */
export function pickDirect(want, pool) {
  const target = normLabel(want);
  const loose = looseOf(want);
  let hit = pool.find(item => normLabel(item) === target);
  if (hit) return hit;
  hit = pool.find(item => looseOf(item) === loose);
  if (hit) return hit;
  const candidates = pool.filter(item => {
    const value = looseOf(item);
    if (!value || value.length < 4 || loose.length < 4) return false;
    return value.includes(loose) || loose.includes(value);
  });
  if (!candidates.length) return null;
  candidates.sort((a, b) =>
    Math.abs(looseOf(a).length - loose.length) - Math.abs(looseOf(b).length - loose.length));
  return candidates[0];
}

/** 把这个想要的列名对到页面上真实存在的列名；字面对不上再换同义词试一次 */
export function pickMatch(want, pool) {
  const direct = pickDirect(want, pool);
  if (direct) return direct;
  const key = looseOf(want);
  const group = ALIAS_GROUPS.find(list => list.some(name => looseOf(name) === key));
  if (!group) return null;
  for (const name of group) {
    if (looseOf(name) === key) continue;
    const hit = pickDirect(name, pool);
    if (hit) return hit;
  }
  return null;
}

/** 补齐分析必需列，缺的放最前面（导出表里也排在前面，看着顺） */
export function ensureEssential(columns) {
  const list = Array.isArray(columns) ? columns.map(item => normText(item)).filter(Boolean) : [];
  return [...missingEssential(list), ...list];
}

/** 用户清单里没有、但会被自动补上的必需列 */
export function missingEssential(columns) {
  const list = Array.isArray(columns) ? columns : [];
  return ESSENTIAL.filter(essential => {
    const aliases = ALIAS_GROUPS.find(group => group.includes(essential.label)) || essential.names;
    return !list.some(item => aliases.some(alias => normLabel(alias) === normLabel(item)));
  }).map(item => item.label);
}

/**
 * 算勾选方案。
 * @param {{label:string, checked:boolean}[]} items 页面上读到的列（可带 checkbox 引用，这里只读 label/checked）
 * @param {{columns:string[], strict:boolean}} preset
 * @returns {{on:string[], off:string[], missing:string[]}}
 */
export function planColumns(items, preset) {
  const rows = (Array.isArray(items) ? items : []).filter(item => item && item.label && !isAllLabel(item.label));
  const pool = rows.map(item => item.label);
  const wanted = ensureEssential(preset && preset.columns);
  const on = [];
  const missing = [];
  const rest = pool.slice();
  for (const want of wanted) {
    if (on.includes(pickMatch(want, pool))) continue;
    const hit = pickMatch(want, rest);
    if (hit) {
      if (!on.includes(hit)) on.push(hit);
      rest.splice(rest.indexOf(hit), 1);
    } else {
      missing.push(want);
    }
  }
  for (const row of rows) {
    if (row.checked && (row.disabled || preset?.strict === false) && !on.includes(row.label)) on.push(row.label);
  }
  const off = pool.filter(label => !on.includes(label));
  return { on, off, missing };
}

/** 界面上的一句话摘要 */
export function planSummary(plan, availableCount) {
  if (!plan) return '';
  const parts = [`将勾 ${plan.on.length} 列`];
  if (plan.off.length) parts.push(`取消 ${plan.off.length} 列`);
  if (plan.missing.length) parts.push(`${plan.missing.length} 列页面上没有`);
  if (availableCount) parts.push(`可选共 ${availableCount} 列`);
  return parts.join(' · ');
}
