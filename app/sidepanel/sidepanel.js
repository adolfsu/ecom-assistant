/*
 * 侧边栏主控：导航、路由、当前页面识别、主题。
 * 视图只负责渲染自己的内容，不直接碰 chrome.* 之外的东西（通过 ctx 拿能力）。
 */

import { h, clear, qs } from '../shared/dom.js';
import { icon } from '../shared/icons.js';
import { KEYS, read, write, getFavorites, toggleFavorite, pushRecent, onChange } from '../shared/storage.js';
import { activeTab, onTabsChanged } from '../../core/message-bus.js';
import { detectPlatform } from '../../core/platform-detector.js';
import { getFeature } from '../../core/feature-registry.js';
import { manifestVersion } from '../../core/version.js';
import '../../platforms/index.js';

import { render as renderHome } from './views/home.js';
import { render as renderFeatures } from './views/features.js';
import { render as renderFeatureDetail } from './views/feature-detail.js';
import { render as renderTasks } from './views/tasks.js';
import { render as renderSettings } from './views/settings.js';

/* ---------------- 导航 ---------------- */

const NAV = [
  { key: 'home', label: '首页', icon: 'home', hash: '#/home' },
  { key: 'features', label: '功能', icon: 'grid', hash: '#/features' },
  { key: 'tasks', label: '任务', icon: 'list', hash: '#/tasks' },
  { key: 'favorites', label: '收藏', icon: 'star', hash: '#/favorites' },
  { key: 'settings', label: '设置', icon: 'settings', hash: '#/settings' },
];

const VIEWS = {
  home: renderHome,
  features: renderFeatures,
  favorites: renderFeatures,
  feature: renderFeatureDetail,
  tasks: renderTasks,
  settings: renderSettings,
  notfound: null,
};

/* ---------------- 应用状态 ---------------- */

const state = {
  favorites: [],
  recent: [],
  runningCount: 0,
  theme: 'system',
};

const target = {
  tab: null,
  platform: null,
  page: null,
  url: '',
};

let currentRoute = { name: 'home', params: {} };

/* ---------------- 主题 ---------------- */

const mql = window.matchMedia('(prefers-color-scheme: dark)');

function resolveTheme(mode) {
  if (mode === 'dark' || mode === 'light') return mode;
  return mql.matches ? 'dark' : 'light';
}

function applyTheme(mode) {
  state.theme = mode || 'system';
  document.documentElement.dataset.theme = resolveTheme(state.theme);
  // 镜像给 theme-boot.js，下次打开首帧就是对的主题
  try { localStorage.setItem('ecom.theme', state.theme); } catch { /* 忽略 */ }
}

mql.addEventListener('change', () => {
  if (state.theme === 'system') applyTheme('system');
});

/* ---------------- 轻提示 ---------------- */

let toastTimer = 0;
/** tone: '' | 'ok' | 'error'。错误提示停留更久，方便看清 */
function toast(text, tone = '') {
  let node = qs('#toast');
  if (!node) {
    node = h('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite' });
    document.body.append(node);
  }
  node.textContent = text;
  node.className = `toast ${tone ? `is-${tone}` : ''}`.trim();
  // 先让浏览器拿到「隐藏」状态再加 is-show，进场动画才会生效
  requestAnimationFrame(() => node.classList.add('is-show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('is-show'), tone === 'error' ? 3600 : 1800);
}

/* ---------------- 目标页面识别 ---------------- */

async function refreshTarget() {
  const tab = await activeTab();
  target.tab = tab;
  target.url = tab && tab.url ? tab.url : '';
  const detected = detectPlatform(target.url);
  target.platform = detected.platform;
  target.page = detected.page;
  drawTopbar();
}

function drawTopbar() {
  const box = qs('#topbarTarget');
  if (!box) return;
  clear(box);
  const label = target.platform
    ? `${target.platform.name}${target.page ? ` · ${target.page.name}` : ''}`
    : (target.url ? '未识别平台' : '没有活动标签页');
  box.append(
    h('span', { class: `dot ${target.platform ? 'dot-success' : ''}`.trim() }),
    h('span', { class: 'truncate', text: label }),
    target.tab && target.tab.title
      ? h('span', { class: 'truncate muted', text: `· ${target.tab.title}` })
      : null
  );
  box.title = target.url || '没有活动标签页';
}

/* ---------------- 渲染 ---------------- */

/** 当前该高亮哪一项：功能详情归到「功能」，设置页的版本区归到「关于」 */
function activeNavKey() {
  if (currentRoute.name === 'feature') return 'features';
  if (currentRoute.name === 'settings' && currentRoute.params.section === 'about') return 'about';
  return currentRoute.name;
}

function railButton(item, activeKey) {
  const active = activeKey === item.key;
  return h('button', {
    class: `rail-item ${active ? 'is-active' : ''}`.trim(),
    onclick: () => navigate(item.hash),
    title: item.title || item.label,
    'aria-current': active ? 'page' : null,
  }, [
    h('span', { html: icon(item.icon) }),
    h('span', { text: item.label }),
  ]);
}

function buildRail() {
  const rail = qs('#rail');
  clear(rail);
  const activeKey = activeNavKey();
  rail.append(h('div', { class: 'rail-logo', text: 'EC', 'aria-hidden': 'true' }));
  for (const item of NAV) rail.append(railButton(item, activeKey));
  rail.append(h('div', { class: 'rail-foot' }, [
    railButton({
      key: 'about',
      label: '关于',
      icon: 'info',
      hash: '#/settings/about',
      title: `版本 v${manifestVersion()}`,
    }, activeKey),
  ]));
}

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  if (!raw) return { name: 'start', params: {} };
  const [head, ...rest] = raw.split('/');
  if (head === 'feature') return { name: 'feature', params: { featureId: rest[0] || '' } };
  if (VIEWS[head]) return { name: head, params: { section: rest[0] || '' } };
  return { name: 'notfound', params: {} };
}

/* 详情页的「返回」回到进来之前的列表页，而不是固定回功能中心 */
let backHash = '';

const ctx = {
  get route() { return currentRoute; },
  get target() { return target; },
  state,
  navigate,
  refresh: () => draw(),
  applyTheme,
  toast,
  goBack(fallback = '#/features') {
    navigate(backHash || fallback);
  },
  /**
   * 切换收藏。silent: true 时只更新数据，由调用方自己局部刷新，
   * 避免整页重绘把搜索框焦点、滚动位置冲掉。返回切换后是否已收藏。
   */
  async toggleFavorite(featureId, { silent = false } = {}) {
    state.favorites = await toggleFavorite(featureId);
    if (!silent) draw();
    return state.favorites.includes(featureId);
  },
  openLegacyPanel() {
    chrome.windows.create({
      url: chrome.runtime.getURL('popup.html'),
      type: 'popup',
      width: 430,
      height: 700,
    }).catch(error => toast(`打不开旧版面板：${error.message}`, 'error'));
  },
};

// 切标签页与路由跳转可能同时触发重绘。视图会登记自己的刷新回调，需按顺序挂载。
let renderQueue = Promise.resolve();
let renderRequest = 0;
let renderedHash = '';

function draw() {
  const request = ++renderRequest;
  const next = () => request === renderRequest && renderRoute(request);
  renderQueue = renderQueue.then(next, next);
  return renderQueue;
}

async function renderRoute(request) {
  const view = qs('#view');
  if (!view) return;
  const hash = location.hash;

  // 默认启动页
  if (currentRoute.name === 'start') {
    const start = await read(KEYS.startPage, '#/home');
    if (request === renderRequest) location.hash = start || '#/home';
    return;
  }

  const renderer = VIEWS[currentRoute.name];
  buildRail();
  if (!renderer) {
    view.replaceChildren(h('div', { class: 'empty' }, [
      h('span', { html: icon('alert') }),
      h('div', { class: 'empty-title', text: '页面不存在' }),
      h('p', { text: location.hash }),
      h('button', {
        class: 'btn btn-sm',
        style: 'margin-top:4px',
        onclick: () => navigate('#/home'),
      }, [h('span', { html: icon('home') }), '返回首页']),
    ]));
    renderedHash = hash;
    return;
  }

  try {
    const node = await renderer(ctx);
    if (request !== renderRequest) return;
    const scroll = renderedHash === hash ? view.scrollTop : 0;
    view.replaceChildren(node);
    renderedHash = hash;
    view.scrollTop = scroll;
  } catch (error) {
    if (request !== renderRequest) return;
    view.replaceChildren(h('div', { class: 'notice notice-error' }, [
      h('span', { html: icon('alert') }),
      h('div', { class: 'grow' }, [
        h('div', { style: 'font-weight:600', text: '页面渲染失败' }),
        h('div', { style: 'margin-top:2px;opacity:.85', text: error.message }),
        h('div', { class: 'row notice-actions' }, [
          h('button', { class: 'btn btn-sm', onclick: () => draw() }, [h('span', { html: icon('refresh') }), '重试']),
          h('button', { class: 'btn btn-sm btn-ghost', onclick: () => navigate('#/home') }, '返回首页'),
        ]),
      ]),
    ]));
  }
}

function navigate(hash) {
  if (!hash) return;
  if (location.hash === hash) {
    draw();
    return;
  }
  location.hash = hash;
}

/* ---------------- 启动 ---------------- */

async function bootstrap() {
  applyTheme(await read(KEYS.theme, 'system'));
  state.favorites = await getFavorites();
  state.recent = await read(KEYS.recent, []);

  const refreshBtn = qs('#refreshTarget');
  if (refreshBtn) refreshBtn.innerHTML = icon('refresh');

  await refreshTarget();

  // 从 Popup 跳过来时，直接落到它指定的页面/功能。
  // Popup 在 pointerdown 时写入、click 时打开面板，两者几乎同时发生，
  // 所以这里补一次短暂重试，避免面板启动比写入更快而读不到。
  let requested = await read(KEYS.panelState, '');
  if (!requested) {
    await new Promise(resolve => setTimeout(resolve, 120));
    requested = await read(KEYS.panelState, '');
  }
  if (requested) {
    await write(KEYS.panelState, '');
    location.hash = requested;
  }

  const pending = await read(KEYS.pendingFeature, '');
  if (pending) {
    await write(KEYS.pendingFeature, '');
    const feature = getFeature(pending);
    if (feature) {
      await pushRecent(pending);
      location.hash = `#/feature/${encodeURIComponent(pending)}`;
    }
  }

  currentRoute = location.hash ? parseRoute() : { name: 'start', params: {} };
  if (!location.hash) {
    location.hash = await read(KEYS.startPage, '#/home');
    return;
  }
  await draw();
}

window.addEventListener('hashchange', async event => {
  const previous = currentRoute.name;
  // 记住最近一个「列表类」页面，详情页返回时回到那里
  let oldHash = '';
  try { oldHash = new URL(event.oldURL).hash; } catch { /* 忽略 */ }
  if (oldHash && !oldHash.startsWith('#/feature/')) backHash = oldHash;
  currentRoute = parseRoute();
  // 打开功能详情时记一笔「最近使用」
  if (currentRoute.name === 'feature' && previous !== 'feature') {
    const id = decodeURIComponent(currentRoute.params.featureId || '');
    if (getFeature(id)) {
      state.recent = await pushRecent(id);
    }
  }
  draw();
});

qs('#refreshTarget')?.addEventListener('click', async () => {
  await refreshTarget();
  toast('已刷新当前页面信息');
});

// 文件没拖准、落在拖放区外面时，浏览器默认会在侧边栏里打开这个文件，向导状态就丢了。
// 只拦「带文件」的拖拽，不影响输入框里拖动文字。
const draggingFiles = event => Array.from(event.dataTransfer?.types || []).includes('Files');
window.addEventListener('dragover', event => {
  if (!draggingFiles(event)) return;
  event.preventDefault();
  // 拖放区之外显示「不可放下」的光标
  if (!event.target.closest?.('.dropzone')) event.dataTransfer.dropEffect = 'none';
});
window.addEventListener('drop', event => {
  if (draggingFiles(event)) event.preventDefault();
});

onTabsChanged(async () => {
  await refreshTarget();
  // 体检有自己的批次订阅，榜单在点击读取时获取活动页。标签更新不应打断核对。
  const keepView = ['douyin.product-diagnose', 'douyin.ranking'].includes(currentRoute.params.featureId);
  if (currentRoute.name === 'home' || (currentRoute.name === 'feature' && !keepView)) draw();
});

// 收藏/任务数变化时同步界面
onChange(changes => {
  if (changes[KEYS.favorites]) state.favorites = changes[KEYS.favorites].newValue || [];
});

bootstrap().catch(error => {
  const view = qs('#view');
  if (view) {
    view.textContent = `启动失败：${error.message}。请在 edge://extensions 重新加载扩展。`;
  }
});
