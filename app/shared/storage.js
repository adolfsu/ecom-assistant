/*
 * 存储封装。
 * 只做三件事：统一前缀、默认值、批量读。任务数据（tasks）留到阶段二接入，
 * 这里先给好读写口子，避免以后各处直接裸调 chrome.storage。
 */

export const KEYS = {
  theme: 'ui.theme',
  startPage: 'ui.startPage',
  favorites: 'ui.favorites',
  recent: 'ui.recent',
  pendingFeature: 'ui.pendingFeature',
  panelState: 'ui.panelState',
  probeResult: 'ui.probeResult',
  tasks: 'tasks',

  // 批量填充 SKU：沿用旧面板的键名，两个入口看到的是同一份数据
  skuWorkbook: 'doudianBatchWorkbook',
  skuWorkbookName: 'doudianBatchWorkbookName',
  skuState: 'doudianBatchState',
  skuRun: 'skuFillRun',

  // 旧链上新：键名由 similar.js / background.js 写入，这里只读
  similarIds: 'similarIds',
  similarRun: 'similarRun',
  similarProgress: 'similarProgress',
  similarDebug: 'similarDebug',
  similarListTabId: 'similarListTabId',

  // 裂变链接：源商品、标题与图片名由侧边栏写，运行快照由 similar.js 写
  variantSource: 'variantSource',
  variantTitles: 'variantTitles',
  variantImages: 'variantNames',
  variantState: 'variantState',
  variantRun: 'variantRun',
  variantProgress: 'variantProgress',
  variantDebug: 'variantDebug',
  variantPending: 'variantPending',

  // 商品体检：预设长期保存，最近一次导入的表留在本机，重开面板不用再拖
  diagnosePreset: 'diagnosePreset',
  diagnoseTable: 'diagnoseTable',
  // 罗盘一键导出：要勾哪些列、统计周期，长期保存
  compassPreset: 'compassExportPreset',
  // 罗盘导出的多套命名预设：{ id, name, columns, period, strict, savedAt }
  compassPresets: 'compassExportPresets',
  // 商品管理名单：抓回来的 ID/名称/上架时间，以及核对状态、已剔除的 ID
  diagnoseRoster: 'diagnoseRoster',
};

/** 清理数据时只动这些前缀，绝不 unshift 整个 storage.local */
export const OWNED_PREFIXES = ['ui.', 'doudianBatch', 'similar', 'skuFillRun', 'variant', 'diagnose', 'compass', 'tasks'];

const local = () => chrome.storage.local;

export async function read(key, fallback = null) {
  const data = await local().get(key);
  return data && data[key] !== undefined ? data[key] : fallback;
}

export async function write(key, value) {
  await local().set({ [key]: value });
}

export async function readMany(keys) {
  return local().get(keys);
}

/** 一次写多个键（表格 + 映射这种成组数据，少一次往返） */
export async function writeMany(values) {
  await local().set(values || {});
}

export async function removeMany(keys) {
  await local().remove(keys);
}

/** 列出本扩展自有的存储键（设置页「数据清理」要显示清什么） */
export async function ownedKeys() {
  const all = await local().get(null);
  return Object.keys(all || {}).filter(key =>
    OWNED_PREFIXES.some(prefix => key.startsWith(prefix))
  );
}

/** 只清理自有键，返回清掉的个数 */
export async function clearOwnedData() {
  const keys = await ownedKeys();
  if (keys.length) await removeMany(keys);
  return keys.length;
}

/** 订阅存储变化，返回取消函数 */
export function onChange(callback) {
  const listener = (changes, area) => {
    if (area !== 'local') return;
    callback(changes);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

/* ---------- 收藏 / 最近使用 ---------- */

export async function getFavorites() {
  const list = await read(KEYS.favorites, []);
  return Array.isArray(list) ? list : [];
}

export async function toggleFavorite(featureId) {
  const list = await getFavorites();
  const next = list.includes(featureId)
    ? list.filter(id => id !== featureId)
    : [featureId, ...list];
  await write(KEYS.favorites, next);
  return next;
}

export async function pushRecent(featureId, limit = 6) {
  const list = await read(KEYS.recent, []);
  const next = [featureId, ...(Array.isArray(list) ? list : []).filter(id => id !== featureId)]
    .slice(0, limit);
  await write(KEYS.recent, next);
  return next;
}
