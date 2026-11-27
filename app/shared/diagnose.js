/*
 * 商品体检（抖店 · 电商罗盘导出）—— 纯逻辑，不碰 DOM、不碰 chrome。
 *
 * 输入：罗盘「商品」板块导出的行（二维数组，第一行是表头）
 * 输出：带结论、看点、排序的记录，以及可直接导出的矩阵
 *
 * 为什么要这一层：罗盘的指标是**可自定义**的，列数和顺序每次导出都可能不一样，
 * 平台改字段名也会随时发生。所以这里一律按**列名**认列，认不到就降级计算
 * （没有曝光支付率就用 成交人数/曝光人数，没有曝光点击率就用 点击/曝光），
 * 分类需要商品编码、商品点击人数和成交订单数。
 *
 * 罗盘只列有数据的商品，所以还要拿「抖店 › 商品管理」的在售名单对一遍：
 * 名单里有、报表里没有的，才是真正的零曝光；报表里有、名单里没有的，是已删除。
 * 这个比对在 reconcile()，纯函数，页面脚本只负责把名单抓回来。
 */

/* ---------------- 列名 ---------------- */

/**
 * 列名同义词。顺序即优先级：先精确匹配第一个，再往下试。
 * 括号统一成半角、去掉空白后再比，所以「曝光支付率(人数)」和「曝光支付率（人数）」等价。
 */
export const ALIASES = {
  id: ['商品编码', '商品ID', '商品编号', '商品code', 'ID'],
  name: ['商品名称', '商品名', '商品标题'],
  listedAt: ['上架时间', '上架日期', '首次上架时间', '创建时间', '上架'],
  period: ['统计周期', '统计时间', '日期范围'],
  exposure: ['商品曝光人数', '曝光人数', '曝光UV'],
  exposureTimes: ['商品曝光次数', '曝光次数', '曝光PV'],
  clicks: ['商品点击人数', '点击人数', '点击UV'],
  clickTimes: ['商品点击次数', '点击次数', '点击PV'],
  ctr: ['曝光点击率（人数）', '曝光点击率', '点击率'],
  buyers: ['成交人数', '支付人数'],
  orders: ['成交订单数', '订单数', '成交单数', '支付订单数', '成交单量'],
  amount: ['成交金额', '支付金额', '成交额'],
  payRate: ['曝光支付率（人数）', '曝光支付率', '支付率'],
  clickPayRate: ['点击支付率（人数）', '点击支付率', '转化率'],
  adCost: ['投放消耗（推商品）', '投放消耗', '推广消耗', '消耗'],
};

/** 表头归一：去空白、括号统一、大小写不敏感 */
export function normHeader(text) {
  return String(text === null || text === undefined ? '' : text)
    .replace(/\s+/g, '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .toLowerCase();
}

/** 去掉「(人数)」「(次)」这类后缀，用于宽松匹配 */
function normLoose(text) {
  return normHeader(text).replace(/\(.*?\)$/, '');
}

/**
 * 在表头里认出每一列的下标；认不到给 -1。
 * 两轮：先全等，再忽略尾缀括号全等。都不中就当没有这一列。
 */
export function pickColumns(header) {
  const cells = Array.isArray(header) ? header : [];
  const normalized = cells.map(normHeader);
  const loose = cells.map(normLoose);
  const out = {};
  for (const [key, aliases] of Object.entries(ALIASES)) {
    let index = -1;
    for (const alias of aliases) {
      const want = normHeader(alias);
      const hit = normalized.indexOf(want);
      if (hit >= 0) { index = hit; break; }
    }
    if (index < 0) {
      for (const alias of aliases) {
        const want = normLoose(alias);
        const hit = loose.indexOf(want);
        if (hit >= 0) { index = hit; break; }
      }
    }
    out[key] = index;
  }
  return out;
}

/** 表头可能不在第一行（上方有说明行），命中列数最多的前 10 行即表头 */
export function detectHeader(rows) {
  const list = Array.isArray(rows) ? rows : [];
  let best = { index: 0, score: -1 };
  list.slice(0, 10).forEach((row, index) => {
    const columns = pickColumns(row);
    const score = Object.values(columns).filter(value => value >= 0).length;
    if (score > best.score) best = { index, score };
  });
  return best;
}

/* ---------------- 取值 ---------------- */

/**
 * 数字：`-`、空、`—` 都当 0；千分位去掉；
 * 带百分号的按百分比还原成小数（`2.18%` → 0.0218），不带的原样返回。
 * 平台两种写法都出现过，认错一个就是 100 倍误差。
 */
export function parseNumber(value) {
  if (value === null || value === undefined) return 0;
  const text = String(value).trim().replace(/,/g, '');
  if (!text || text === '-' || text === '—' || text === '/' || text === '--') return 0;
  const percent = text.endsWith('%');
  const body = percent ? text.slice(0, -1) : text;
  const number = Number.parseFloat(body);
  if (!Number.isFinite(number)) return 0;
  return percent ? number / 100 : number;
}

function ymd(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * 上架时间：`20250715`、`2025-07-15`、`2025/7/15`、`2025年7月15日`、
 * 带时分秒、Excel 日期序列号（5 位数字）都要认。
 * 认不出返回 null —— 这类行照常出表，只是不参与「上架天数」过滤。
 */
export function parseListedDate(value) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  if (!text) return null;
  if (/^\d{8}$/.test(text)) return ymd(+text.slice(0, 4), +text.slice(4, 6), +text.slice(6, 8));
  const match = text.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  if (match) return ymd(+match[1], +match[2], +match[3]);
  // Excel 把日期存成「1900 起的天数」，直接读 xml 时会拿到 45000 这种
  if (/^\d{5}$/.test(text)) {
    const days = Number(text);
    return new Date(Date.UTC(1899, 11, 30) + days * 86400000);
  }
  return null;
}

/** 只保留年月日，避免时区把天数算偏一天 */
export function toDateOnly(value) {
  if (value instanceof Date) return new Date(Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()));
  if (typeof value === 'string') {
    const parsed = parseListedDate(value);
    if (parsed) return parsed;
  }
  return null;
}

export function dayDiff(from, to) {
  if (!from || !to) return null;
  return Math.round((to.getTime() - from.getTime()) / 86400000);
}

export function formatDate(date) {
  if (!date) return '';
  const pad = number => String(number).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/* ---------------- 解析成记录 ---------------- */

const FIELDS = ['exposure', 'exposureTimes', 'clicks', 'clickTimes', 'buyers', 'orders', 'amount', 'adCost'];
const RATES = ['ctr', 'payRate', 'clickPayRate'];

function cell(row, columns, key) {
  const index = columns[key];
  return index >= 0 && index < row.length ? row[index] : '';
}

/**
 * 行 → 记录。数值列统一转数字，比率列先认平台给的、给不了再自己算，
 * 这样即使你这次导出没勾「曝光支付率」，结论也照样成立。
 */
export function buildRecords(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const headerIndex = Number.isInteger(options.headerIndex) ? options.headerIndex : detectHeader(list).index;
  const header = list[headerIndex] || [];
  const columns = options.columns || pickColumns(header);
  if (columns.id < 0) {
    throw new Error('这份表里找不到「商品编码」，确认导出的是电商罗盘 › 商品 的明细表');
  }
  const missingMetrics = ['clicks', 'orders'].filter(key => !(columns[key] >= 0)).map(key => ALIASES[key][0]);
  if (missingMetrics.length) throw new Error(`这份表缺少分类所需的「${missingMetrics.join('、')}」，请按预设重新导出商品明细`);

  const records = [];
  for (let index = headerIndex + 1; index < list.length; index++) {
    const row = list[index];
    if (!Array.isArray(row) || !row.length) continue;
    const id = String(cell(row, columns, 'id') || '').trim();
    if (!id || /^商品编码$/i.test(id)) continue;

    const record = { id, name: String(cell(row, columns, 'name') || '').trim() };
    const listed = parseListedDate(cell(row, columns, 'listedAt'));
    record.listedAt = listed ? formatDate(listed) : '';
    record.listedDate = listed;

    for (const field of FIELDS) record[field] = parseNumber(cell(row, columns, field));
    for (const rate of RATES) {
      record[rate + 'Raw'] = cell(row, columns, rate);
      record[rate] = parseNumber(cell(row, columns, rate));
    }
    records.push(record);
  }

  const missing = Object.keys(columns).filter(key => columns[key] < 0 && key !== 'period');
  return { records, columns, missing, headerIndex, header, rows: list };
}

/** 补算派生指标：平台给了就用平台的（口径一致），没给才自己算 */
export function withDerived(record, today) {
  const out = { ...record };
  if (!out.ctr && out.exposure > 0) out.ctr = out.clicks / out.exposure;
  // 曝光支付率的分子是「成交人数」，没有就退回订单数（略高估，但不至于全 0）
  if (!out.payRate && out.exposure > 0) out.payRate = (out.buyers || out.orders) / out.exposure;
  if (!out.clickPayRate && out.clicks > 0) out.clickPayRate = (out.buyers || out.orders) / out.clicks;
  out.age = out.listedDate ? dayDiff(out.listedDate, today) : null;
  out.aov = out.orders > 0 ? out.amount / out.orders : 0;
  return out;
}

/**
 * 罗盘结果 vs 商品管理名单。只按商品 ID 对齐，名称仅用于展示。
 *
 *   deleted  罗盘里有、名单里没有 → 已删除（或已下架）
 *   absent   名单里有、罗盘报表里完全没有 → 没数据，再按上架时间分三种：
 *              noData   上架已满 minAgeDays，确实没数据
 *              tooNew   上架不满门槛，本来就被筛选条件排除，不算异常
 *              unknown  名单上没读到上架时间，只能人工确认
 *
 * 比对基准是 **未筛选的报表行**（rawRecords），不是筛选后的结果：
 * 一条上架不满 7 天的商品本来就不该出现在结果里，不能因此算「报表里没有数据」。
 */
export function reconcile({ records = [], rawRecords = [], roster = [], settings, today } = {}) {
  const config = normalizePreset(settings);
  const day = toDateOnly(today) || toDateOnly(new Date());
  const rows = new Map();
  for (const item of Array.isArray(roster) ? roster : []) {
    const id = String(item && item.id ? item.id : '').trim();
    if (!id || rows.has(id)) continue;
    rows.set(id, {
      id,
      name: String(item.name || '').trim(),
      listedAt: String(item.listedAt || '').trim(),
    });
  }

  const rawIds = new Set((Array.isArray(rawRecords) ? rawRecords : [])
    .map(item => String(item && item.id ? item.id : '').trim()).filter(Boolean));

  const deleted = [];
  for (const item of records || []) {
    if (!item || !item.id || rows.has(item.id)) continue;
    deleted.push({ id: item.id, name: item.name || '', verdict: item.verdict || '' });
  }

  const absent = [];
  const summary = { roster: rows.size, matched: 0, deleted: deleted.length, noData: 0, tooNew: 0, unknown: 0, skippedWord: 0 };
  for (const item of rows.values()) {
    if (rawIds.has(item.id)) { summary.matched++; continue; }
    if (config.excludeWords.some(word => item.name.includes(word))) { summary.skippedWord++; continue; }
    const listed = parseListedDate(item.listedAt);
    const age = listed ? dayDiff(listed, day) : null;
    let reason = 'noData';
    if (age === null) reason = 'unknown';
    else if (config.minAgeDays > 0 && age < config.minAgeDays) reason = 'tooNew';
    summary[reason] += 1;
    absent.push({ ...item, age, reason });
  }

  return {
    rosterCount: rows.size,
    deleted,
    absent,
    summary,
    settings: config,
  };
}

/**
 * 把「名单里有、报表里没有、上架已达标」的链接补进结果，落在「无数据链接」。
 * 上架时间未知的不补 —— 分不清是被筛掉还是真没数据，留在核对面板里给人工看。
 * 返回补入条数。
 */
export function mergeAbsent(result, absent, today) {
  if (!result || !result.groups || !Array.isArray(absent)) return 0;
  const day = toDateOnly(today) || toDateOnly(new Date());
  const known = new Set((result.records || []).map(item => item.id));
  let added = 0;
  for (const item of absent) {
    if (!item || !item.id || item.reason !== 'noData' || known.has(item.id)) continue;
    const listed = parseListedDate(item.listedAt);
    const record = withDerived({
      id: item.id,
      name: item.name || '',
      listedAt: listed ? formatDate(listed) : '',
      listedDate: listed,
      exposure: 0, exposureTimes: 0, clicks: 0, clickTimes: 0,
      buyers: 0, orders: 0, amount: 0, adCost: 0,
      ctr: 0, payRate: 0, clickPayRate: 0,
      from: 'roster',
    }, day);
    record.group = 'noData';
    record.verdict = GROUP_LABELS.noData;
    record.watch = `商品管理里有、罗盘报表里没有；上架 ${record.age} 天已达标`;
    result.groups.noData.push(record);
    known.add(item.id);
    added += 1;
  }
  if (added) {
    result.records = Object.values(result.groups).flat();
    result.summary.total = result.records.length;
    result.summary.absent = added;
  }
  return added;
}

/** 从结果里摘掉指定 ID（用于「一键剔除」名单里已经没有的链接），返回摘掉的条数 */
export function dropIds(result, ids) {
  if (!result || !result.groups) return 0;
  const set = ids instanceof Set ? ids : new Set(ids || []);
  if (!set.size) return 0;
  let removed = 0;
  for (const key of Object.keys(result.groups)) {
    const keep = [];
    for (const item of result.groups[key]) {
      if (set.has(item.id)) removed += 1;
      else keep.push(item);
    }
    result.groups[key] = keep;
  }
  result.records = (result.records || []).filter(item => !set.has(item.id));
  result.summary.total = result.records.length;
  result.summary.removed = (result.summary.removed || 0) + removed;
  return removed;
}

/* ---------------- 预设 ---------------- */

export const DEFAULT_PRESET = {
  minAgeDays: 7,        // 只看上架满 N 天的；0 = 不限
  minClicks: 10,        // 周期内商品点击人数
  minOrders: 1,         // 周期内成交订单数
  template: 'slim',     // slim | full
  prefix: '商品体检',    // 导出文件名前缀
  excludeWords: '',     // 逗号分隔，名称里含这些词就不看
};

function sanitize(text) {
  return String(text || '').replace(/[\\/:*?"<>|\s]+/g, '').slice(0, 20);
}

function threshold(value, fallback) {
  if (value == null || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

export function normalizePreset(preset) {
  const merged = { ...DEFAULT_PRESET, ...(preset || {}) };
  const minAge = Number(merged.minAgeDays);
  return {
    minAgeDays: Number.isFinite(minAge) && minAge > 0 ? Math.round(minAge) : 0,
    minClicks: threshold(merged.minClicks, DEFAULT_PRESET.minClicks),
    minOrders: threshold(merged.minOrders, DEFAULT_PRESET.minOrders),
    template: merged.template === 'full' ? 'full' : 'slim',
    // 前缀会进文件名，斜杠、冒号这类字符直接洗掉，免得下载时被浏览器改名
    prefix: sanitize(String(merged.prefix || DEFAULT_PRESET.prefix).trim()) || DEFAULT_PRESET.prefix,
    excludeWords: String(merged.excludeWords || '').split(/[,，\s]+/).map(word => word.trim()).filter(Boolean),
  };
}

/* ---------------- 判定 ---------------- */

/**
 * 四类的顺序就是结果页的分组顺序，也是最该看的顺序：
 * 没数据 → 没流量 → 没成交 → 正常。按成交漏斗走，不留「均低于标准」这种含糊说法。
 *
 * 「没数据」= 周期内点击和成交都是 0，不看曝光多少：曝光 300 却一个点击都没有，
 * 和曝光 1 个的链接一样该换新。曝光不为零但有点击才算「没流量」那一档。
 */
export const GROUP_LABELS = {
  noData: '无数据链接',
  noTraffic: '无流量链接',
  noOrder: '无成交链接',
  normal: '正常链接',
};

export const GROUP_HINTS = {
  noData: '周期内点击和成交都是 0（曝光再少也算没动静）',
  noTraffic: '有点击，但点击低于门槛',
  noOrder: '点击够了，成交低于门槛',
  normal: '成交达到门槛',
};

/**
 * 分类只回答「这条链接卡在哪一步」：
 *   曝光 0 且点击 0 且成交 0 → 无数据（名单里补进来的也归这里）
 *   成交达标                  → 正常（点击少但能出单的不算问题）
 *   点击达标、成交没达标      → 无成交
 *   点击也没达标              → 无流量
 */
export function diagnose(rawRecords, preset, today) {
  const settings = normalizePreset(preset);
  const day = toDateOnly(today) || toDateOnly(new Date());
  const groups = Object.fromEntries(Object.keys(GROUP_LABELS).map(key => [key, []]));
  const summary = { total: 0, skippedAge: 0, skippedWord: 0, skippedNoDate: 0 };
  for (const raw of rawRecords) {
    const record = withDerived(raw, day);
    if (settings.minAgeDays > 0) {
      if (record.age === null) summary.skippedNoDate++;
      else if (record.age < settings.minAgeDays) { summary.skippedAge++; continue; }
    }
    if (settings.excludeWords.some(word => record.name.includes(word))) { summary.skippedWord++; continue; }

    const lowClicks = record.clicks < settings.minClicks;
    const lowOrders = record.orders < settings.minOrders;
    // 「没数据」按动静判，不按曝光判：没人点、也没人买，这条链接就是没跑起来。
    // 罗盘只列有曝光的商品，所以曝光 1 和 300 在这里是同一件事 ——
    // 曝光多一点但一个点击都没有，说明给了量也没人理，处理方式同样是换新链接。
    const silent = record.clicks === 0 && record.orders === 0;
    let key;
    if (silent) key = 'noData';
    else if (!lowOrders) key = 'normal';
    else if (!lowClicks) key = 'noOrder';
    else key = 'noTraffic';

    const basis = `点击 ${record.clicks} ${lowClicks ? '<' : '≥'} ${settings.minClicks}，成交 ${record.orders} ${lowOrders ? '<' : '≥'} ${settings.minOrders}`;
    record.group = key;
    record.verdict = GROUP_LABELS[key];
    record.watch = silent ? `点击 0、成交 0（曝光 ${record.exposure} 人）；${basis}` : basis;
    groups[key].push(record);
    summary.total++;
  }
  summary.counts = Object.fromEntries(Object.entries(groups).map(([key, items]) => [key, items.length]));
  return { records: Object.values(groups).flat(), groups, summary, settings };
}

/* ---------------- 导出 ---------------- */

export const TEMPLATES = {
  slim: {
    label: '精简 · 9 列',
    columns: [
      { key: 'id', label: '商品ID' },
      { key: 'name', label: '商品名称' },
      { key: 'listedAt', label: '上架时间' },
      { key: 'exposure', label: '曝光人数' },
      { key: 'clicks', label: '点击人数' },
      { key: 'orders', label: '成交订单' },
      { key: 'amount', label: '成交金额' },
      { key: 'verdict', label: '分类' },
      { key: 'watch', label: '分类依据' },
    ],
  },
  full: {
    label: '完整 · 17 列',
    columns: [
      { key: 'verdict', label: '分类' },
      { key: 'buyers', label: '成交人数' },
      { key: 'id', label: '商品ID' },
      { key: 'name', label: '商品名称' },
      { key: 'listedAt', label: '上架时间' },
      { key: 'age', label: '上架天数' },
      { key: 'exposure', label: '曝光人数' },
      { key: 'exposureTimes', label: '曝光次数' },
      { key: 'clicks', label: '点击人数' },
      { key: 'ctr', label: '曝光点击率', percent: true },
      { key: 'orders', label: '成交订单' },
      { key: 'amount', label: '成交金额' },
      { key: 'payRate', label: '曝光支付率', percent: true },
      { key: 'clickPayRate', label: '点击支付率', percent: true },
      { key: 'aov', label: '客单价' },
      { key: 'adCost', label: '广告消耗' },
      { key: 'watch', label: '分类依据' },
    ],
  },
};

function cellText(record, column) {
  const value = record[column.key];
  if (column.percent) return (Number(value || 0) * 100).toFixed(2) + '%';
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toFixed(2);
  return String(value);
}

/** 记录 → 二维矩阵（含表头），模板固定，不需要每次在 Excel 里挑列 */
export function toMatrix(records, template) {
  const picked = TEMPLATES[template] || TEMPLATES.slim;
  const head = picked.columns.map(column => column.label);
  const rows = records.map(record => picked.columns.map(column => cellText(record, column)));
  return [head, ...rows];
}

function csvCell(text) {
  const value = String(text === null || text === undefined ? '' : text);
  return /[",\n\r]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}

export function toCsv(matrix) {
  return matrix.map(row => row.map(csvCell).join(',')).join('\r\n');
}

/** 复制用 TSV：直接把制表/换行洗掉，粘进表格就不会错位 */
export function toTsv(matrix) {
  return matrix
    .map(row => row.map(text => String(text === null || text === undefined ? '' : text).replace(/[\t\r\n]+/g, ' ')).join('\t'))
    .join('\n');
}


/**
 * 文件名固定成「日期_前缀_条数」，扫一眼就知道是哪天、筛出多少：
 *   20261127_商品体检_91在售_19待处理.csv
 */
export function suggestFileName(settings, counts, today) {
  const day = toDateOnly(today) || toDateOnly(new Date());
  const pad = number => String(number).padStart(2, '0');
  const stamp = '' + day.getUTCFullYear() + pad(day.getUTCMonth() + 1) + pad(day.getUTCDate());
  const total = Number(counts && counts.total) || 0;
  const picked = Number(counts && counts.picked);
  const prefix = sanitize(settings && settings.prefix) || DEFAULT_PRESET.prefix;
  return `${stamp}_${prefix}_${total}在售_${Number.isFinite(picked) ? picked : 0}待处理.csv`;
}

/** 调用方传入已勾选的记录，交接的商品 ID 去重保序。 */
export function idsForHandoff(records) {
  const seen = new Set();
  const ids = [];
  for (const record of records || []) {
    if (!record) continue;
    const id = String(record.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}
