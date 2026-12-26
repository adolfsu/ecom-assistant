export const IMAGE_JOB = 'images.downloadJob';
export const IMAGE_LIST = 'images.downloadList';

export function extractImageLinks(text) {
  const links = new Map();
  const candidates = String(text || '').match(/https?:\/\/[^\s<>"'“”‘’，。；、【】（）！：|]+/gi) || [];
  for (const candidate of candidates) {
    try {
      const url = new URL(candidate.replace(/[)\]},;.!]+$/, '').replaceAll('&amp;', '&'));
      const extension = decodeURIComponent(url.pathname).match(/\.(jpe?g|png|webp|gif|bmp|avif|tiff?|svg|ico|heic|heif|jfif|apng)$/i);
      if (!extension) continue;
      url.hash = '';
      links.set(url.href, { url: url.href, extension: extension[1].toLowerCase() });
    } catch {
      // 混合文本里可能包含无效地址。
    }
  }
  return [...links.values()];
}

export function isDownloading(job) {
  if (!job) return false;
  if (job.mode === 'zip') return !job.finished;
  return job.completed + job.failed < job.total;
}

function folderName(value) {
  const name = String(value || '').trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '') || '主图';
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ? '_' + name : name;
}

export function installImageDownloads() {
  const storage = chrome.storage.session;
  let list;
  // 串行处理启动和下载事件，避免小图在下载 ID 写入前就已完成。
  let pending = Promise.resolve();
  function enqueue(task) {
    pending = pending.then(task).catch(error => console.error('图片下载失败', error));
  }

  async function downloadNext(job) {
    while (isDownloading(job)) {
      const index = job.completed + job.failed;
      const { url, extension } = list[index];
      const number = String(index + 1).padStart(3, '0');
      try {
        job.id = await chrome.downloads.download({
          url,
          filename: job.folder + '/' + number + '.' + extension,
          saveAs: false,
          conflictAction: 'uniquify',
        });
        break;
      } catch {
        job.failed++;
      }
    }
    await saveProgress(job);
  }

  async function ensureOffscreenDocument() {
    if (!chrome.offscreen || !chrome.runtime.getContexts) {
      throw new Error('当前浏览器不支持插件内打包 ZIP');
    }
    const documentUrl = chrome.runtime.getURL('app/offscreen.html');
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [documentUrl],
    });
    if (contexts.length) return;
    await chrome.offscreen.createDocument({
      url: 'app/offscreen.html',
      reasons: ['BLOBS'],
      justification: '在插件中生成用户选择的图片 ZIP 压缩包',
    });
  }

  async function saveProgress(job) {
    if (isDownloading(job)) return storage.set({ [IMAGE_JOB]: job });
    list = [];
    await storage.set({ [IMAGE_JOB]: job, [IMAGE_LIST]: [] });
  }

  async function start(message) {
    if (isDownloading((await storage.get(IMAGE_JOB))[IMAGE_JOB])) {
      throw new Error('已有图片正在下载');
    }
    list = extractImageLinks(message.text);
    if (!list.length) throw new Error('没有找到可下载的图片链接');
    const mode = message.mode === 'zip' ? 'zip' : 'single';
    const job = {
      folder: folderName(message.folder),
      total: list.length,
      completed: 0,
      failed: 0,
      id: null,
      jobId: mode === 'zip' ? crypto.randomUUID() : '',
      mode,
      status: mode === 'zip' ? 'packing' : 'downloading',
      finished: false,
    };
    await storage.set({ [IMAGE_LIST]: list, [IMAGE_JOB]: job });
    if (mode === 'zip') {
      try {
        await ensureOffscreenDocument();
        const response = await chrome.runtime.sendMessage({
          type: 'IMAGE_ZIP_START',
          jobId: job.jobId,
          folder: job.folder,
          list,
        });
        if (response?.error) throw new Error(response.error);
      } catch (error) {
        job.finished = true;
        job.status = 'failed';
        job.error = error.message;
        await storage.set({ [IMAGE_JOB]: job, [IMAGE_LIST]: [] });
        throw error;
      }
    }
    return job;
  }

  async function updateZipProgress(message) {
    const job = (await storage.get(IMAGE_JOB))[IMAGE_JOB];
    if (job?.mode !== 'zip' || job.jobId !== message.jobId || job.finished) return;
    job.status = message.status;
    job.completed = message.completed;
    job.failed = message.failed;
    await storage.set({ [IMAGE_JOB]: job });
  }

  async function failZip(message) {
    const job = (await storage.get(IMAGE_JOB))[IMAGE_JOB];
    if (job?.mode !== 'zip' || job.jobId !== message.jobId || job.finished) return;
    job.completed = message.completed;
    job.failed = message.failed;
    job.finished = true;
    job.status = 'failed';
    job.error = message.error;
    await storage.set({ [IMAGE_JOB]: job, [IMAGE_LIST]: [] });
    chrome.runtime.sendMessage({ type: 'IMAGE_ZIP_RELEASE', jobId: job.jobId }).catch(() => {});
  }

  async function downloadZip(message) {
    const job = (await storage.get(IMAGE_JOB))[IMAGE_JOB];
    if (job?.mode !== 'zip' || job.jobId !== message.jobId || job.finished) {
      return { error: '压缩任务已结束' };
    }
    try {
      job.completed = message.completed;
      job.failed = message.failed;
      job.archiveName = message.filename;
      job.status = 'downloading';
      job.id = await chrome.downloads.download({
        url: message.url,
        filename: message.filename,
        saveAs: false,
        conflictAction: 'uniquify',
      });
      await storage.set({ [IMAGE_JOB]: job });
      return { ok: true };
    } catch (error) {
      job.finished = true;
      job.status = 'failed';
      job.error = error.message;
      await storage.set({ [IMAGE_JOB]: job, [IMAGE_LIST]: [] });
      chrome.runtime.sendMessage({ type: 'IMAGE_ZIP_RELEASE', jobId: job.jobId }).catch(() => {});
      return { error: error.message };
    }
  }

  async function finish(id, success) {
    const job = (await storage.get(IMAGE_JOB))[IMAGE_JOB];
    if (job?.id !== id) return;
    if (job.mode === 'zip') {
      job.id = null;
      job.finished = true;
      job.status = success ? 'complete' : 'failed';
      if (!success) job.error = '压缩包下载失败，请检查浏览器下载状态';
      await storage.set({ [IMAGE_JOB]: job, [IMAGE_LIST]: [] });
      chrome.runtime.sendMessage({ type: 'IMAGE_ZIP_RELEASE', jobId: job.jobId }).catch(() => {});
      return;
    }
    job.id = null;
    if (success) job.completed++;
    else job.failed++;
    await saveProgress(job);
    if (!isDownloading(job)) return;
    // 后台休眠后从会话中恢复队列。
    list ??= (await storage.get(IMAGE_LIST))[IMAGE_LIST];
    await downloadNext(job);
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message.type === 'IMAGE_ZIP_PROGRESS') {
      if (sender.url !== chrome.runtime.getURL('app/offscreen.html')) return;
      enqueue(() => updateZipProgress(message).then(
        () => reply({ ok: true }), error => reply({ error: error.message }),
      ));
      return true;
    }
    if (message.type === 'IMAGE_ZIP_FAILED') {
      if (sender.url !== chrome.runtime.getURL('app/offscreen.html')) return;
      enqueue(() => failZip(message).then(
        () => reply({ ok: true }), error => reply({ error: error.message }),
      ));
      return true;
    }
    if (message.type === 'IMAGE_ZIP_READY') {
      if (sender.url !== chrome.runtime.getURL('app/offscreen.html')) return;
      enqueue(async () => {
        try {
          reply(await downloadZip(message));
        } catch (error) {
          reply({ error: error.message });
        }
      });
      return true;
    }
    if (message?.type !== 'IMAGE_DOWNLOAD_START') return;
    const senderPage = sender.url?.split('#')[0];
    const allowedPages = [
      chrome.runtime.getURL('app/popup/index.html'),
      chrome.runtime.getURL('app/sidepanel/index.html'),
    ];
    if (!allowedPages.includes(senderPage)) return;
    enqueue(() => start(message).then(job => {
      reply({ ok: true });
      if (job.mode === 'single') return downloadNext(job);
      return undefined;
    }, error => reply({ error: error.message })));
    return true;
  });
  chrome.downloads.onChanged.addListener(delta => {
    const state = delta.state?.current;
    if (state === 'complete' || state === 'interrupted') {
      enqueue(() => finish(delta.id, state === 'complete'));
    }
  });
  chrome.downloads.onErased.addListener(id => enqueue(() => finish(id, false)));
}
