import { h } from '../../shared/dom.js';
import { toBackground } from '../../../core/message-bus.js';
import { IMAGE_JOB, IMAGE_LIST, extractImageLinks, isDownloading } from '../../shared/image-download.js';

export async function render() {
  const root = h('div', { class: 'image-download-flow' });
  const links = h('textarea', {
    class: 'input image-download-links',
    rows: '10',
    spellcheck: 'false',
    placeholder: '在此粘贴图片链接\n每行一条，可混入文字和空行',
    'aria-describedby': 'imageLinksHint',
  });
  const folder = h('input', {
    class: 'input',
    type: 'text',
    value: '主图',
    placeholder: '主图',
    autocomplete: 'off',
  });
  const mode = h('select', { class: 'input', 'aria-label': '下载方式' }, [
    h('option', { value: 'zip', text: '打包成一个 ZIP' }),
    h('option', { value: 'single', text: '逐张下载' }),
  ]);
  mode.value = 'zip';
  const modeHint = h('span', {
    class: 'setting-desc',
    text: 'ZIP 模式会并行读取图片。首次打包其他网站的图片时，浏览器会询问网站访问权限。',
  });
  const count = h('span', { class: 'badge', text: '共 0 张' });
  const progress = h('div', { class: 'image-download-progress', role: 'status', 'aria-live': 'polite', text: '已完成 0 / 0' });
  const start = h('button', { class: 'btn btn-primary btn-block', type: 'button', text: '开始下载', disabled: true });
  let job;

  function updatePreview() {
    const total = extractImageLinks(links.value).length;
    count.textContent = '共 ' + total + ' 张';
    progress.textContent = links.value.trim() && !total
      ? '没有识别到图片链接，请检查链接格式'
      : '已完成 0 / ' + total;
    progress.classList.remove('is-error');
    start.disabled = !total;
  }

  function renderProgress(nextJob, savedList) {
    if (!nextJob) return;
    job = nextJob;
    const running = isDownloading(job);
    if (running && savedList) links.value = savedList.map(item => item.url).join('\n');
    if (running) folder.value = job.folder;
    links.disabled = folder.disabled = mode.disabled = running;
    start.disabled = running || !extractImageLinks(links.value).length;
    start.textContent = running ? '下载中…' : '开始下载';
    const previous = !running && !links.value;
    count.textContent = '共 ' + (previous ? 0 : job.total) + ' 张';
    if (job.mode === 'zip') {
      const prefix = previous ? '上一批' : '';
      if (job.status === 'fetching') {
        progress.textContent = prefix + '正在并行获取图片 ' + (job.completed + job.failed) + ' / ' + job.total;
      } else if (job.status === 'packing') {
        progress.textContent = prefix + '正在打包 ZIP ' + (job.completed + job.failed) + ' / ' + job.total;
      } else if (job.status === 'downloading') {
        progress.textContent = prefix + '正在保存压缩包 ' + job.archiveName;
      } else if (job.status === 'complete') {
        progress.textContent = prefix + '压缩包已保存，已打包 ' + job.completed + ' 张'
          + (job.failed ? '，失败 ' + job.failed + ' 张' : '');
      } else {
        progress.textContent = job.error || '压缩包生成失败';
      }
      progress.classList.toggle('is-error', job.status === 'failed' || job.failed > 0);
      return;
    }
    progress.textContent = (previous ? '上一批' : '') + '已完成 ' + job.completed + ' / ' + job.total
      + (job.failed ? '，失败 ' + job.failed + ' 张' : '');
    progress.classList.toggle('is-error', job.failed > 0);
  }

  links.addEventListener('input', updatePreview);
  mode.addEventListener('change', () => {
    modeHint.textContent = mode.value === 'zip'
      ? 'ZIP 模式会并行读取图片。首次打包其他网站的图片时，浏览器会询问网站访问权限。'
      : '逐张下载模式会将每张图片分别保存到子文件夹。';
  });
  start.addEventListener('click', async () => {
    const items = extractImageLinks(links.value);
    const origins = mode.value === 'zip'
      ? [...new Set(items.map(item => new URL(item.url).origin + '/*'))]
      : [];
    let permissionRequest = Promise.resolve(true);
    if (origins.length) permissionRequest = chrome.permissions.request({ origins });
    links.disabled = folder.disabled = mode.disabled = start.disabled = true;
    start.textContent = mode.value === 'zip' ? '检查图片网站权限…' : '正在启动…';
    try {
      if (!await permissionRequest) throw new Error('未获得图片网站访问权限，无法打包 ZIP');
      const result = await toBackground({
        type: 'IMAGE_DOWNLOAD_START',
        text: links.value,
        folder: folder.value,
        mode: mode.value,
      });
      if (result.error) throw new Error(result.error);
    } catch (error) {
      links.disabled = folder.disabled = mode.disabled = false;
      start.disabled = !extractImageLinks(links.value).length;
      start.textContent = '开始下载';
      progress.textContent = error.message;
      progress.classList.add('is-error');
    }
  });

  const session = chrome.storage?.session;
  const onStorageChange = changes => {
    if (!root.isConnected) {
      session?.onChanged?.removeListener(onStorageChange);
      return;
    }
    if (changes[IMAGE_JOB]) renderProgress(changes[IMAGE_JOB].newValue, changes[IMAGE_LIST]?.newValue);
  };
  session?.onChanged?.addListener(onStorageChange);
  const saved = session?.get ? await session.get([IMAGE_JOB, IMAGE_LIST]) : {};
  renderProgress(saved[IMAGE_JOB], saved[IMAGE_LIST]);

  root.append(
    h('p', { class: 'page-sub image-download-intro', text: '把图片链接粘贴到下面的文本框。文字和空行会自动忽略，重复链接会自动合并。' }),
    h('label', { class: 'image-download-field' }, [
      h('span', { text: '图片链接' }),
      links,
      h('span', { class: 'setting-desc', id: 'imageLinksHint', text: '支持常见图片格式，每行一条链接。' }),
    ]),
    h('label', { class: 'image-download-field' }, [
      h('span', { text: '下载方式' }),
      mode,
      modeHint,
    ]),
    h('label', { class: 'image-download-field' }, [
      h('span', { text: '保存到下载文件夹' }),
      h('div', { class: 'image-download-folder' }, [h('span', { text: '下载 /' }), folder]),
    ]),
    h('div', { class: 'image-download-actions' }, [count, start]),
    progress,
  );
  return root;
}
