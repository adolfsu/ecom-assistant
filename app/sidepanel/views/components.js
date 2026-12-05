/* 视图公用片段：功能卡片、状态徽标等。集中一处，避免首页/功能中心各写一份。 */

import { h } from '../../shared/dom.js';
import { icon } from '../../shared/icons.js';
import { getPlatform } from '../../../core/platform-registry.js';

const STATUS_TEXT = {
  available: '可用',
  beta: '测试中',
  migrating: '迁移中',
  planned: '规划中',
};

const STATUS_CLASS = {
  available: 'badge-success',
  beta: 'badge-primary',
  migrating: 'badge-warn',
  planned: '',
};

/* 任务状态：首页「最近任务」和任务中心共用，保证同一状态同一颜色 */
export const TASK_STATUS = {
  pending: { text: '等待中', cls: '' },
  running: { text: '执行中', cls: 'badge-primary' },
  paused: { text: '已暂停', cls: 'badge-warn' },
  completed: { text: '已完成', cls: 'badge-success' },
  completed_with_errors: { text: '部分失败', cls: 'badge-warn' },
  failed: { text: '失败', cls: 'badge-error' },
  cancelled: { text: '已取消', cls: '' },
  interrupted: { text: '已中断', cls: 'badge-error' },
};

export function taskStatusBadge(status) {
  const meta = TASK_STATUS[status] || { text: status, cls: '' };
  return h('span', { class: `badge ${meta.cls}`.trim(), text: meta.text });
}

/**
 * 让一个非 button 元素可以像按钮一样用：鼠标点击 + 键盘 Enter / 空格。
 * 用法：h('div', { class: 'list-item is-clickable', ...activateProps(() => ...) }, ...)
 */
export function activateProps(handler) {
  return {
    role: 'button',
    tabindex: '0',
    onclick: handler,
    onkeydown: event => {
      if (event.target !== event.currentTarget) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        handler(event);
      }
    },
  };
}

/** 只有任务行内的细进度条：执行中且知道总数时才显示 */
export function inlineProgress(done, total, running) {
  if (!running || !total) return null;
  const fill = h('div', { class: 'progress-fill' });
  fill.style.width = `${Math.min(100, Math.round(done / total * 100))}%`;
  return h('div', { class: 'progress-bar is-active' }, [fill]);
}

/**
 * 收藏按钮：点击后原地更新自己的样式，不触发整页重绘。
 * onChange(favorite) 给需要联动的页面（例如「只看收藏」列表）做局部刷新；
 * 不传时退回整页刷新，首页的收藏区块就靠它更新。
 */
export function favoriteButton(feature, ctx, onChange) {
  const button = h('button', { type: 'button' });
  button.innerHTML = icon('star');
  const paint = favorite => {
    button.className = `fav-btn ${favorite ? 'is-on' : ''}`.trim();
    button.title = favorite ? '取消收藏' : '收藏';
    button.setAttribute('aria-label', favorite ? '取消收藏' : '收藏');
    button.setAttribute('aria-pressed', String(favorite));
  };
  paint(ctx.state.favorites.includes(feature.featureId));
  button.addEventListener('click', async event => {
    event.stopPropagation();
    const favorite = await ctx.toggleFavorite(feature.featureId, { silent: true });
    paint(favorite);
    ctx.toast(favorite ? `已收藏「${feature.name}」` : '已取消收藏');
    if (typeof onChange === 'function') onChange(favorite);
    else ctx.refresh();
  });
  return button;
}

export function platformName(platformId) {
  const platform = getPlatform(platformId);
  return platform ? platform.name : (platformId === 'common' ? '通用' : platformId);
}

export function statusBadge(status) {
  return h('span', {
    class: `badge ${STATUS_CLASS[status] || ''}`.trim(),
    text: STATUS_TEXT[status] || status,
  });
}

export function sectionHead(title, desc, action) {
  return h('div', { class: 'section-head' }, [
    h('div', {}, [
      h('h2', { class: 'section-title', text: title }),
      desc ? h('p', { class: 'section-desc', text: desc }) : null,
    ]),
    action || null,
  ]);
}

/**
 * 功能卡片：整块可点，右上角是收藏按钮。
 * 卡片内容严格来自注册表，没有任何硬编码的功能名。
 */
export function featureCard(feature, ctx, { onFavoriteChange } = {}) {
  const favBtn = favoriteButton(feature, ctx, onFavoriteChange);

  const card = h('div', {
    class: 'feature-card',
    ...activateProps(() => ctx.navigate(`#/feature/${encodeURIComponent(feature.featureId)}`)),
  }, [
    h('div', { class: 'feature-card-top' }, [
      h('span', { class: 'feature-icon', html: icon(feature.icon) }),
      h('span', { class: 'feature-name truncate', text: feature.name }),
      favBtn,
    ]),
    h('p', { class: 'feature-desc', text: feature.description }),
    h('div', { class: 'feature-meta' }, [
      h('span', { class: 'badge', text: platformName(feature.platformId) }),
      h('span', { class: 'badge', text: feature.categoryLabel }),
      statusBadge(feature.status),
    ]),
  ]);
  return card;
}

export function emptyState(iconName, title, desc) {
  return h('div', { class: 'empty' }, [
    h('span', { html: icon(iconName, 'i') }),
    h('div', { class: 'empty-title', text: title }),
    desc ? h('p', { text: desc }) : null,
  ]);
}
