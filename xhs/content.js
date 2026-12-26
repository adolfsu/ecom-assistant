// 独立的 MV3 隔离世界脚本。仅在点击时读取详情，不执行页面脚本。
(() => {
  const S = {
    detail: '#noteContainer, .note-detail-mask .note-container, .note-container',
    title: '#detail-title, .note-content .title', body: '#detail-desc, .note-content .desc',
    author: '.author-wrapper a[href*="/user/profile/"], .author-container a[href*="/user/profile/"]',
    name: '.author-wrapper .username, .author-container .username',
    likes: '.engage-bar-container .like-wrapper .count, .engage-bar .like-wrapper .count, .interact-container .like-wrapper .count, .buttons .like-wrapper .count',
    favorites: '.engage-bar-container .collect-wrapper .count, .engage-bar .collect-wrapper .count, .interact-container .collect-wrapper .count, .collect-wrapper .count',
    comments: '.engage-bar-container .chat-wrapper .count, .engage-bar .chat-wrapper .count, .interact-container .chat-wrapper .count, .chat-wrapper .count',
    searchInput: '#search-input, input.search-input',
    date: '.note-content .date, .bottom-container .date, .date', cover: '.swiper-slide img, .media-container img',
    tags: 'a.tag, a[href*="/search_result"], #hash-tag',
  };
  const local = chrome.storage.local;
  const prefix = 'xhs_notes_v1:';
  const shortcutKey = 'xhs_shortcut_v1';
  const defaultShortcut = { ctrl: false, alt: true, shift: false, meta: false, code: 'KeyS', label: 'Alt + S' };
  let shortcut = defaultShortcut;
  const normalizeShortcut = v => (v && v.disabled) ? { disabled: true, label: '已关闭' }
    : (v && typeof v.code === 'string' && v.code) ? { ctrl: Boolean(v.ctrl), alt: Boolean(v.alt), shift: Boolean(v.shift), meta: Boolean(v.meta), code: v.code, label: v.label || v.code }
    : defaultShortcut;
  const current = () => location.pathname.match(/^\/(?:explore|discovery\/item|search_result|user\/profile\/[^/]+)\/([a-z\d]{16,32})\/?$/i)?.[1];
  const detail = () => [...document.querySelectorAll(S.detail)].find(el => el.getClientRects().length);
  const text = el => (el?.innerText ?? el?.textContent ?? '').trim();

  function embedded(id) {
    for (const script of document.querySelectorAll('script:not([src])')) {
      const match = script.textContent.match(/(?:window\.)?__INITIAL_STATE__\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
      if (!match || !match[1].includes(id)) continue;
      try {
        // 页面有时以 undefined 代替 null，保留字符串内部的原文。
        const state = JSON.parse(match[1].replace(/"(?:[^"\\]|\\.)*"|\bundefined\b/g, v => v === 'undefined' ? 'null' : v));
        const note = state.note?.noteDetailMap?.[id]?.note;
        if (note && (!note.noteId || note.noteId === id)) return note;
      } catch { /* 非标准 JSON 退回可见详情 */ }
    }
    return {};
  }

  function extract(id) {
    const root = detail();
    const find = key => root?.querySelector(S[key]);
    const note = embedded(id);
    const body = find('body');
    const content = note.desc || text(body);
    const title = note.title || text(find('title'));
    if (!content && !title) throw new Error('未读到文案，请等详情加载后再点');
    const tags = new Set();
    const add = value => {
      const tag = String(value || '').trim().replace(/^[#＃]/, '').replace(/\[话题\]#?$/, '').trim();
      if (tag) tags.add(tag);
    };
    for (const item of note.tagList || []) if (!item.type || item.type === 'topic') add(item.name);
    for (const link of body?.querySelectorAll(S.tags) || []) add(text(link));
    for (const m of content.replaceAll('[话题]#', ' ').matchAll(/[#＃]([^\s#＃，。！？、；：,.!?;:【】\[\]()（）]+)/gu)) add(m[1]);
    const findLikes = () => find('likes')
      || find('favorites')?.closest?.('.left, .buttons, .engage-bar, .engage-bar-container, .interact-container')?.querySelector?.('.like-wrapper .count')
      || [...(root?.querySelectorAll?.('.like-wrapper .count') || [])].find(el => !el.closest?.('.comments-container, .comment-item, .parent-comment, .reply-container'));
    const count = (el, value) => value ?? (/[0-9]/.test(text(el)) ? text(el) : null);
    const info = note.interactInfo || {};
    const timestamp = Number(note.time);
    const record = {
      noteId: id, url: location.origin + location.pathname,
      author: note.user?.nickname || text(find('name')) || text(find('author')),
      authorUrl: note.user?.userId ? `https://www.xiaohongshu.com/user/profile/${note.user.userId}` : (find('author')?.href || '').split('?')[0],
      title, content, tags: [...tags], likes: count(findLikes(), info.likedCount),
      favorites: count(find('favorites'), info.collectedCount), comments: count(find('comments'), info.commentCount),
      publishedAt: timestamp > 1e12 && timestamp < 1e14 ? new Date(timestamp).toISOString() : text(find('date')),
      coverUrl: note.imageList?.[0]?.urlDefault || note.imageList?.[0]?.url || find('cover')?.src || '',
      recordedAt: new Date().toISOString(),
    };
    record.missingFields = Object.keys(record).filter(k => record[k] == null || record[k] === '' || record[k]?.length === 0);
    return { ...record, sourceKeyword: '', remark: '', recordMethod: 'page' };
  }

  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'closed' });
  const button = document.createElement('button');
  const toast = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;right:18px;bottom:110px;z-index:2147483647;';
  button.style.cssText = 'cursor:pointer;border:0;border-radius:24px;color:white;padding:11px 17px;font:600 14px system-ui;box-shadow:0 3px 14px #0002';
  toast.style.cssText = 'position:absolute;bottom:50px;right:0;width:max-content;max-width:270px;background:#182233;color:white;padding:9px 12px;border-radius:9px;font:14px system-ui';
  toast.hidden = true;
  shadow.append(toast, button);
  let timer, active, lastSearch = '';
  function readSearchInput() {
    const el = document.querySelector?.(S.searchInput);
    return el && typeof el.value === 'string' ? el.value.trim() : '';
  }
  function readSourceKeyword() {
    const fromUrl = new URLSearchParams(location.search).get('keyword') || '';
    let fromRef = '';
    try {
      if (document.referrer) fromRef = new URL(document.referrer).searchParams.get('keyword') || '';
    } catch { /* 忽略非法 referrer */ }
    return (fromUrl || readSearchInput() || lastSearch || fromRef).trim().slice(0, 120);
  }
  function notify(message) {
    clearTimeout(timer);
    toast.textContent = message;
    toast.hidden = false;
    timer = setTimeout(() => { toast.hidden = true; }, 1500);
  }
  function updateTooltip() {
    button.title = shortcut.disabled ? '点击记录当前笔记' : `点击或按 ${shortcut.label} 记录当前笔记`;
  }
  function mark(saved) {
    button.textContent = saved ? '✓ 已记录' : '记录这篇';
    button.style.background = saved ? '#127450' : '#2563eb';
    updateTooltip();
  }
  button.onclick = async () => {
    const id = current();
    if (!id || id !== active || button.disabled) return;
    button.disabled = true;
    try {
      const key = prefix + id;
      const data = await local.get([key, 'xhs_active_v1']);
      if (current() !== id) return;
      const previous = data[key];
      const group = data.xhs_active_v1 || '';
      const source = readSourceKeyword();
      if (previous) {
        mark(true);
        if ((previous.group || '') !== group) return notify(`已记录在「${previous.group || '未分组'}」，可在管理页移动`);
        if (!source || previous.sourceKeyword?.split('；').includes(source)) return notify('已记录过');
      }
      const record = previous ? { ...previous } : { ...extract(id), group };
      record.sourceKeyword = [record.sourceKeyword, source].filter(Boolean).join('；');
      await local.set({ [key]: record });
      const keys = local.getKeys ? await local.getKeys() : Object.keys(await local.get(null));
      if (current() !== id) return;
      mark(true);
      notify(previous ? '已补充来源关键词' : `已存入${group || '未分组'} · 共 ${keys.filter(k => k.startsWith(prefix)).length} 篇`);
    } catch (error) { notify(error.message || '记录失败，请刷新后重试'); }
    finally { button.disabled = false; }
  };
  function isEditable(event) {
    const el = event.composedPath?.()[0] || event.target;
    if (!el || typeof el !== 'object') return false;
    const tag = String(el.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
  }
  function onKeyDown(event) {
    if (shortcut.disabled || event.repeat || !active || current() !== active || isEditable(event)) return;
    if (event.code !== shortcut.code) return;
    if (Boolean(event.ctrlKey) !== shortcut.ctrl || Boolean(event.altKey) !== shortcut.alt
      || Boolean(event.shiftKey) !== shortcut.shift || Boolean(event.metaKey) !== shortcut.meta) return;
    event.preventDefault();
    event.stopPropagation();
    button.onclick();
  }
  // 小红书切换详情时不一定重新加载页面。只检查地址，不预读其他笔记。
  function sync() {
    if (!chrome.runtime?.id) {
      host.remove();
      clearInterval(watch);
      globalThis.removeEventListener?.('keydown', onKeyDown, true);
      return;
    }
    const id = current();
    if (location.pathname.startsWith('/search_result')) {
      const kw = (new URLSearchParams(location.search).get('keyword') || readSearchInput()).trim().slice(0, 120);
      if (kw) lastSearch = kw;
    } else if (!id && (location.pathname === '/' || location.pathname === '/explore')) {
      lastSearch = '';
    }
    if (id === active) {
      if (id && !host.isConnected && document.body) document.body.append(host);
      return;
    }
    active = id;
    toast.hidden = true;
    if (!id) return host.remove();
    mark(false);
    document.body.append(host);
    local.get(prefix + id).then(data => {
      if (active === id && data[prefix + id]) mark(true);
    }).catch(() => {});
  }
  local.get(shortcutKey).then(data => {
    shortcut = normalizeShortcut(data[shortcutKey]);
    updateTooltip();
  }).catch(() => {});
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[shortcutKey]) {
      shortcut = normalizeShortcut(changes[shortcutKey].newValue);
      updateTooltip();
    }
    const change = changes[prefix + active];
    if (change) mark(Boolean(change.newValue));
  });
  globalThis.addEventListener?.('keydown', onKeyDown, true);
  const watch = setInterval(sync, 500);
  sync();
})();
