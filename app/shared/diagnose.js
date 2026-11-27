/*
 * 商品体检（抖店 · 电商罗盘导出）—— 纯逻辑，不碰 DOM、不碰 chrome。
 *
 * 输入：罗盘「商品」板块导出的行（二维数组，第一行是表头）
 * 输出：带结论、看点、排序的记录，以及可直接导出的矩阵
 *
 * 为什么要这一层：罗盘的指标是**可自定义**的，列数和顺序每次导出都可能不一样，
 * 平台改字段名也会随时发生。所以这里一律按**列名**认列，认不到就降级计算
 * （没有曝光支付率就用 成交人数/曝光人数，没有曝光点击率就用 点击/曝光），
 * 只要「商品编码 + 曝光 + 成交」在，这个功能就能出结果。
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
  orders: ['成交订单数', '订单数', '支付订单数', '成交单量'],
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
    void columns;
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
 * 用「商品列表」的在售名单补齐罗盘里没有的商品（罗盘只列有数据的，零曝光的压根不出现）。
 * 补进来的记录曝光、成交全 0，会被判成「30 天零曝光」。
 */
export function mergeRoster(records, roster, today) {
  const known = new Set(records.map(item => item.id));
  const added = [];
  for (const item of Array.isArray(roster) ? roster : []) {
    const id = String(item && item.id ? item.id : '').trim();
    if (!id || known.has(id)) continue;
    known.add(id);
    const listed = parseListedDate(item.listedAt);
    const record = {
      id,
      name: String(item.name || '').trim(),
      listedAt: listed ? formatDate(listed) : '',
      listedDate: listed,
      exposure: 0, exposureTimes: 0, clicks: 0, clickTimes: 0,
      buyers: 0, orders: 0, amount: 0, adCost: 0,
      ctr: 0, payRate: 0, clickPayRate: 0,
      from: 'roster',
    };
    added.push(withDerived(record, today));
  }
  return { records: records.concat(added), added };
}

/* ---------------- 预设 ---------------- */

export const DEFAULT_PRESET = {
  minAgeDays: 7,        // 只看上架满 N 天的；0 = 不限
  lowExposure: 20,      // 30 天曝光低于这个数，视为「没被推过」
  template: 'slim',     // slim | full
  prefix: '商品体检',    // 导出文件名前缀
  excludeWords: '',     // 逗号分隔，名称里含这些词就不看
};

function sanitize(text) {
  return String(text || '').replace(/[\\/:*?"<>|\s]+/g, '').slice(0, 20);
}

export function normalizePreset(preset) {
  const merged = { ...DEFAULT_PRESET, ...(preset || {}) };
  const minAge = Number(merged.minAgeDays);
  const lowExposure = Number(merged.lowExposure);
  return {
    minAgeDays: Number.isFinite(minAge) && minAge > 0 ? Math.round(minAge) : 0,
    lowExposure: Number.isFinite(lowExposure) && lowExposure > 0 ? lowExposure : DEFAULT_PRESET.lowExposure,
    template: merged.template === 'full' ? 'full' : 'slim',
    // 前缀会进文件名，斜杠、冒号这类字符直接洗掉，免得下载时被浏览器改名
    prefix: sanitize(String(merged.prefix || DEFAULT_PRESET.prefix).trim()) || DEFAULT_PRESET.prefix,
    excludeWords: String(merged.excludeWords || '').split(/[,，\s]+/).map(word => word.trim()).filter(Boolean),
  };
}

/* ---------------- 判定 ---------------- */

export function median(values) {
  const list = (Array.isArray(values) ? values : []).filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if (!list.length) return 0;
  const middle = Math.floor(list.length / 2);
  return list.length % 2 ? list[middle] : (list[middle - 1] + list[middle]) / 2;
}

/**
 * 分两档，不给「该怎么改」的建议：
 *   确定处理 —— 脚本能替你下的结论：没曝光、或者曝光极低又零成交
 *   待判断   —— 只给数字和「该看什么」，改不改、要不要加量由人定
 *   正常     —— 折叠隐藏
 */
function judge(record, basis) {
  const zero = record.exposure <= 0;
  const dead = record.exposure < basis.lowExposure && record.orders === 0;
  const big = record.exposure >= basis.medExposure;
  const lowPay = basis.medPayRate > 0 && record.payRate < basis.lowPayRate;

  if (zero && record.orders === 0) {
    return { verdict: '确定处理', tag: '30天零曝光', watch: '确认还在售、类目对不对；多半只能换新链接' };
  }
  if (dead) {
    return { verdict: '确定处理', tag: '曝光极低·零成交', watch: '30 天只有 ' + Math.round(record.exposure) + ' 次曝光，没人看到也就没人买' };
  }
  if (record.orders === 0 && big) {
    return { verdict: '待判断', tag: '有量零成交', watch: '看主图、价格、详情，再看评价' };
  }
  if (record.orders === 0) {
    return { verdict: '待判断', tag: '缺量零成交', watch: '看标题、类目，判断值不值得留' };
  }
  if (lowPay) {
    return { verdict: '待判断', tag: '低效出单', watch: '成交效率 ' + (record.payRate * 100).toFixed(2) + '%（中位 ' + (basis.medPayRate * 100).toFixed(2) + '%），看价格、详情' };
  }
  if (!big) {
    return { verdict: '待判断', tag: '小曝光能出单', watch: '曝光少但能出单，判断值不值得加量' };
  }
  return { verdict: '正常', tag: '正常', watch: '保持，留意退款率和广告费比' };
}

const VERDICT_ORDER = { 确定处理: 1, 待判断: 2, 正常: 3 };

/**
 * 主入口。返回 { records, summary, thresholds, skipped }。
 * 排序：确定处理在前，组内「确定处理」按曝光从低到高（最死的先处理），
 * 「待判断」按曝光从高到低（花了最多曝光的先看）。
 */
export function diagnose(rawRecords, preset, today) {
  const settings = normalizePreset(preset);
  const day = toDateOnly(today) || toDateOnly(new Date());

  let skippedAge = 0;
  let skippedWord = 0;
  let skippedNoDate = 0;
  const kept = [];

  for (const raw of rawRecords) {
    const record = withDerived(raw, day);
    if (settings.minAgeDays > 0) {
      if (record.age === null) skippedNoDate++;
      else if (record.age < settings.minAgeDays) { skippedAge++; continue; }
    }
    if (settings.excludeWords.some(word => record.name.includes(word))) { skippedWord++; continue; }
    kept.push(record);
  }

  const exposures = kept.map(item => item.exposure);
  const medExposure = median(exposures);
  let paySamples = kept.filter(item => item.orders > 0 && item.exposure >= medExposure).map(item => item.payRate);
  if (!paySamples.length) paySamples = kept.filter(item => item.orders > 0).map(item => item.payRate);
  const medPayRate = median(paySamples);

  const basis = {
    medExposure,
    medPayRate,
    lowPayRate: medPayRate / 2,
    lowExposure: settings.lowExposure,
  };

  const records = kept.map(record => {
    const verdict = judge(record, basis);
    return { ...record, ...verdict };
  });

  records.sort((left, right) => {
    const order = VERDICT_ORDER[left.verdict] - VERDICT_ORDER[right.verdict];
    if (order) return order;
    if (left.verdict === '确定处理') return left.exposure - right.exposure;
    if (left.verdict === '待判断') return right.exposure - left.exposure;
    return right.amount - left.amount;
  });

  const exposureTotal = records.reduce((sum, item) => sum + item.exposure, 0);
  const dealItems = records.filter(item => item.verdict === '确定处理');
  const dealExposure = dealItems.reduce((sum, item) => sum + item.exposure, 0);
  const summary = {
    total: records.length,
    deal: dealItems.length,
    judge: records.filter(item => item.verdict === '待判断').length,
    normal: records.filter(item => item.verdict === '正常').length,
    zero: records.filter(item => item.exposure <= 0).length,
    exposureTotal,
    dealExposure,
    dealExposureShare: exposureTotal > 0 ? dealExposure / exposureTotal : 0,
    amountTotal: records.reduce((sum, item) => sum + item.amount, 0),
    skippedAge,
    skippedWord,
    skippedNoDate,
  };

  return { records, summary, thresholds: basis, settings };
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
      { key: 'verdict', label: '结论' },
      { key: 'watch', label: '看点' },
    ],
  },
  full: {
    label: '完整 · 17 列',
    columns: [
      { key: 'verdict', label: '结论' },
      { key: 'tag', label: '状态' },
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
      { key: 'watch', label: '看点' },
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

/** 交接给旧链上新：只取「确定处理」的 ID，去重保序 */
export function idsForHandoff(records) {
  const seen = new Set();
  const ids = [];
  for (const record of records || []) {
    if (record.verdict !== '确定处理') continue;
    const id = String(record.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}
