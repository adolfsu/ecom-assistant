import { h, qs as $ } from '../shared/dom.js';
import { copyText } from '../shared/clipboard.js';
import { prefix, readNotes, ranking, exportNotes } from '../shared/xhs-export.js';

const local = chrome.storage.local;
const shortcutKey = 'xhs_shortcut_v1';
const defaultShortcut = { ctrl: false, alt: true, shift: false, meta: false, code: 'KeyS', label: 'Alt + S' };
const modCodes = new Set(['ControlLeft','ControlRight','AltLeft','AltRight','ShiftLeft','ShiftRight','MetaLeft','MetaRight']);
const normalizeShortcut = v => (v && v.disabled) ? { disabled: true, label: '已关闭' }
  : (v && typeof v.code === 'string' && v.code) ? { ctrl: Boolean(v.ctrl), alt: Boolean(v.alt), shift: Boolean(v.shift), meta: Boolean(v.meta), code: v.code, label: v.label || v.code }
  : defaultShortcut;
function formatKeyCode(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return 'Num' + code.slice(6);
  const names = { Space:'Space', Backquote:'`', Minus:'-', Equal:'=', BracketLeft:'[', BracketRight:']', Backslash:'\\', Semicolon:';', Quote:"'", Comma:',', Period:'.', Slash:'/' };
  return names[code] || code;
}
function parseKeyEvent(event) {
  if (!event.code || modCodes.has(event.code)) return null;
  const ctrl = Boolean(event.ctrlKey), alt = Boolean(event.altKey), shift = Boolean(event.shiftKey), meta = Boolean(event.metaKey);
  const isFn = /^F([1-9]|1[0-2])$/.test(event.code);
  if (!isFn && !ctrl && !alt && !shift && !meta) return { error: '请搭配 Alt / Ctrl / Shift 使用，或直接按 F1–F12' };
  const parts = [ctrl && 'Ctrl', alt && 'Alt', shift && 'Shift', meta && 'Meta', formatKeyCode(event.code)].filter(Boolean);
  return { ctrl, alt, shift, meta, code: event.code, label: parts.join(' + ') };
}
const scope = $('#scope'), active = $('#active'), query = $('#query');
const list = $('#list'), tools = $('#tools'), dialog = $('dialog');
const status = text => { $('#status').textContent = text; };
const button = (text, onclick, cls = '') => h('button', { class: `btn ${cls}`, text, onclick });
const label = (text, field) => h('label', {}, [text, field]);
const key = note => prefix + note.noteId;
const group = note => note.group || '';
let notes = [], groups = [], visible = [], topics = false, revision = 0, shortcut = defaultShortcut;
const selected = new Set();

function options(select, value, all = false) {
  select.replaceChildren(...(all ? [new Option('全部分组', '*')] : []), new Option('未分组', ''),
    ...groups.map(name => new Option(name, name)));
  select.value = [...select.options].some(opt => opt.value === value) ? value : (all ? '*' : '');
}

async function refresh() {
  const version = ++revision;
  const [rows, prefs, bytes] = await Promise.all([readNotes(), local.get(['xhs_groups_v1','xhs_active_v1', shortcutKey]), local.getBytesInUse(null)]);
  if (version !== revision) return;
  notes = rows;
  shortcut = normalizeShortcut(prefs[shortcutKey]);
  $('#shortcut').textContent = `快捷键：${shortcut.label}`;
  groups = [...new Set([...(prefs.xhs_groups_v1 || []), ...rows.map(group), prefs.xhs_active_v1].filter(Boolean))];
  options(active, prefs.xhs_active_v1 || '');
  options(scope, scope.options.length ? scope.value : active.value || '*', true);
  const used = Math.ceil(bytes * 100 / local.QUOTA_BYTES);
  $('#space').textContent = used >= 80 ? `本地空间已用 ${used}%，请先导出备份` : '仅保存在本机';
  $('#space').classList.toggle('warn', used >= 80);
  render();
}

function ask(title, fields, submit) {
  $('h2').textContent = title;
  $('#fields').replaceChildren(...fields);
  $('form p').textContent = '';
  $('form').onsubmit = async event => {
    event.preventDefault();
    const ok = $('form .btn-primary');
    ok.disabled = true;
    try { await submit(); dialog.close(); await refresh(); }
    catch (e) { (dialog.open ? $('form p') : $('#status')).textContent = e.message; }
    finally { ok.disabled = false; }
  };
  dialog.showModal();
}
$('#cancel').onclick = () => dialog.close();
$('#shortcut').onclick = () => {
  let draft = { ...shortcut };
  const box = h('input', { class:'key-box', readonly:true, value:draft.label, 'aria-label':'按下新的快捷键组合' });
  box.addEventListener('keydown', event => {
    if (event.key === 'Escape' || event.key === 'Tab') return;
    event.preventDefault();
    event.stopPropagation();
    const parsed = parseKeyEvent(event);
    if (!parsed) return;
    if (parsed.error) { $('form p').textContent = parsed.error; return; }
    $('form p').textContent = '';
    draft = parsed;
    box.value = draft.label;
  });
  const reset = h('button', { type:'button', class:'btn', text:'恢复默认 (Alt + S)', onclick:() => { draft = { ...defaultShortcut }; box.value = draft.label; $('form p').textContent = ''; } });
  const disable = h('button', { type:'button', class:'btn', text:'关闭快捷键', onclick:() => { draft = { disabled:true, label:'已关闭' }; box.value = draft.label; $('form p').textContent = ''; } });
  ask('设置记录快捷键', [
    label('选中下方输入框后，直接按下组合键（如 Alt + S、Ctrl + Shift + A 或 F2）', box),
    h('div', { class:'line', style:'justify-content:flex-start;margin-top:8px' }, [reset, disable]),
  ], async () => {
    await local.set({ [shortcutKey]: draft });
    status(draft.disabled ? '已关闭记录快捷键' : `快捷键已设为 ${draft.label}（小红书页面立即生效）`);
  });
  setTimeout(() => box.focus(), 0);
};
$('#add').onclick = () => {
  const input = h('input', { required:true, maxlength:40, placeholder:'例如：防晒衣' });
  ask('新建分组', [label('创建后，新记录会存入这个分组', input)], async () => {
    const name = input.value.trim();
    if (!name || ['*','未分组','全部分组',...groups].includes(name)) throw Error('请换一个未使用的分组名');
    await local.set({ xhs_groups_v1: [...groups,name], xhs_active_v1:name });
    if (!groups.includes(name)) groups.push(name);
    options(scope, name, true);
    query.value = '';
    selected.clear();
  });
};
active.onchange = async () => {
  const name = active.value;
  try {
    await local.set({ xhs_active_v1:name });
    scope.value = name;
    query.value = '';
    filter();
  } catch (e) { status(e.message); await refresh(); }
};

function edit(rows, single = false) {
  const first = rows[0];
  const dest = h('select');
  options(dest, single ? group(first) : active.value);
  const source = h('input', { value:first.sourceKeyword || '' });
  const remark = h('input', { value:first.remark || '' });
  const fields = [label('移至分组', dest)];
  if (single) fields.push(label('来源关键词（多个用；分隔）',source), label('备注',remark));
  ask(single ? '编辑笔记' : `移动选中的 ${rows.length} 篇`, fields, async () => {
    const current = await local.get(rows.map(key));
    for (const row of rows) {
      const item = current[key(row)];
      if (!item || item.recordedAt !== row.recordedAt || (single && (item.sourceKeyword !== row.sourceKeyword || item.remark !== row.remark))) throw Error('记录已变化，请取消后重新选择');
      item.group = dest.value;
      if (single) Object.assign(item, { sourceKeyword:source.value.trim(), remark:remark.value.trim() });
    }
    await local.set(current);
    selected.clear();
    status(`已保存 ${rows.length} 篇`);
  });
}

function remove(rows, all = false) {
  const title = all ? `清空所有分组的 ${rows.length} 篇笔记？` : `删除 ${rows.length} 篇笔记？`;
  ask(title, [rows.length === 1 ? rows[0].title : '', h('p', {text:'删除后无法恢复，建议先导出 JSON 备份。'})], async () => {
    await local.remove(rows.map(key));
    selected.clear();
    status(`已删除 ${rows.length} 篇`);
  });
}

function noteRow(n) {
  const title = n.title || n.content?.slice(0,36) || '无标题';
  const box = h('input', {type:'checkbox', 'aria-label':`选择${title}`, checked:selected.has(n.noteId),
    onchange: () => { if (box.checked) selected.add(n.noteId); else selected.delete(n.noteId); noteTools(); } });
  const meta = [group(n) || '未分组', n.author, n.sourceKeyword && `来源：${n.sourceKeyword}`, new Date(n.recordedAt).toLocaleString('zh-CN')].filter(Boolean);
  const tags = n.tags || [];
  return h('article', {}, [box, h('div',{class:'grow'},[
    h('details',{},[h('summary',{text:title}), h('div',{class:'body',text:n.content || '未读到正文'}),
      /^https:\/\/([\w-]+\.)*xiaohongshu\.com\//i.test(n.url) ? h('a',{href:n.url,target:'_blank',rel:'noreferrer',text:'查看原笔记'}) : null]),
    h('small',{text:meta.join(' · ')}),
    tags.length ? h('div',{class:'tags',text:tags.map(t=>'#'+t).join(' ')}) : null,
    h('small',{text:`点赞 ${n.likes ?? '—'}　收藏 ${n.favorites ?? '—'}　评论 ${n.comments ?? '—'}`}),
    n.remark ? h('div',{class:'remark',text:`备注：${n.remark}`}) : null,
  ]), h('div',{class:'actions'},[button('编辑',()=>edit([n],true)),button('删除',()=>remove([n]),'danger')])]);
}
function noteTools() {
  const rows = visible.filter(n=>selected.has(n.noteId));
  const full = rows.length === visible.length;
  tools.replaceChildren(button(full ? '取消全选' : '全选当前结果',()=>{
    selected.clear();
    if (!full) visible.forEach(n=>selected.add(n.noteId));
    render();
  }));
  if (rows.length) tools.append(button(`移动 ${rows.length} 篇`,()=>edit(rows)),button(`删除 ${rows.length} 篇`,()=>remove(rows),'danger'));
}
function render() {
  const term = query.value.trim().toLowerCase();
  visible = notes.filter(n => (scope.value === '*' || scope.value === group(n)) &&
    [n.title,n.content,n.author,n.sourceKeyword,n.remark,...(n.tags || [])].join(' ').toLowerCase().includes(term));
  const ranks = ranking(visible);
  $('#count').textContent = `${visible.length} 篇 · ${ranks.length} 个话题`;
  $('#notes').setAttribute('aria-pressed', String(!topics));
  $('#topics').setAttribute('aria-pressed', String(topics));
  $('#clear').hidden = !notes.length || scope.value !== '*' || !!term || topics;
  for (const id of ['pack','csv','json']) $('#'+id).disabled = !visible.length;
  tools.replaceChildren();
  if (!visible.length) { list.textContent = notes.length ? '没有匹配的笔记，试试其他分组或搜索词。' : '打开小红书笔记，点击「记录这篇」即可开始。'; return; }
  if (!topics) { noteTools(); list.replaceChildren(...visible.map(noteRow)); return; }
  if (!ranks.length) { list.textContent = '这些笔记还没有识别到话题。'; return; }
  const count = h('input',{type:'number',min:1,max:200,value:20,required:true,'aria-label':'复制数量'});
  tools.append('复制前',count,'个话题',button('复制关键词',async()=>{
    if (!count.reportValidity()) return;
    const words = ranks.slice(0,Number(count.value)).map(([tag])=>tag);
    status(await copyText(words.join('\n')) ? `已复制 ${words.length} 个话题，可粘贴到 CreatorHub` : '复制失败，请保持页面在前台再试');
  },'btn-primary'));
  list.replaceChildren(...ranks.map(([tag,total],i)=>h('article',{class:'rank-row'},[
    h('span',{class:'rank-num',text:String(i+1).padStart(2,'0')}),
    h('strong',{text:'#'+tag}),
    h('span',{class:'rank-stat',text:`${total} 篇 · ${Math.round(total*100/visible.length)}%`}),
  ])));
}
function filter() { selected.clear(); status(''); render(); }
query.oninput = scope.onchange = filter;
$('#notes').onclick = () => { topics = false; filter(); };
$('#topics').onclick = () => { topics = true; filter(); };
$('#clear').onclick = () => remove(notes, true);
for (const format of ['csv','json','txt']) {
  $(format === 'txt' ? '#pack' : '#'+format).onclick = async () => {
    try { status(await exportNotes(format,visible)); } catch (e) { status(e.message); }
  };
}
chrome.storage.onChanged.addListener((changes,area)=>{
  if (area === 'local' && Object.keys(changes).some(k=>k.startsWith('xhs_'))) refresh().catch(e=>status(e.message));
});
refresh().catch(e=>status(e.message));
