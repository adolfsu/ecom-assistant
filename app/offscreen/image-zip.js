import { createZipBlob } from '../shared/zip-store.js';
let activeJobId = '';
const archives = new Map();

function sendProgress(jobId, status, completed, failed) {
  return chrome.runtime.sendMessage({ type: 'IMAGE_ZIP_PROGRESS', jobId, status, completed, failed });
}

function sendFailed(jobId, completed, failed, error) {
  return chrome.runtime.sendMessage({ type: 'IMAGE_ZIP_FAILED', jobId, completed, failed, error });
}

function sendReady(jobId, url, filename, completed, failed) {
  return chrome.runtime.sendMessage({ type: 'IMAGE_ZIP_READY', jobId, url, filename, completed, failed });
}

async function buildAndDownload(message) {
  const list = message.list;
  const entries = [];
  let nextIndex = 0;
  let completed = 0;
  let failed = 0;

  async function fetchNext() {
    while (nextIndex < list.length) {
      const index = nextIndex++;
      const item = list[index];
      try {
        const response = await fetch(item.url, {
          credentials: 'include',
          cache: 'no-store',
          signal: AbortSignal.timeout(60000),
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const data = new Uint8Array(await response.arrayBuffer());
        entries[index] = { name: String(index + 1).padStart(3, '0') + '.' + item.extension, data };
        completed++;
      } catch {
        failed++;
      }
      await sendProgress(message.jobId, 'fetching', completed, failed);
    }
  }

  let archiveUrl = '';
  try {
    await sendProgress(message.jobId, 'fetching', completed, failed);
    const workerCount = Math.min(4, list.length);
    await Promise.all(Array.from({ length: workerCount }, fetchNext));
    const files = entries.filter(Boolean);
    if (!files.length) {
      await sendFailed(message.jobId, completed, failed, '图片读取失败，无法生成压缩包');
      activeJobId = '';
      return;
    }

    await sendProgress(message.jobId, 'packing', completed, failed);
    const blob = createZipBlob(files);
    archiveUrl = URL.createObjectURL(blob);
    archives.set(message.jobId, archiveUrl);
    const response = await sendReady(
      message.jobId,
      archiveUrl,
      message.folder + '/图片合集.zip',
      completed,
      failed,
    );
    if (!response?.ok) throw new Error(response?.error || '无法开始保存压缩包');
    archiveUrl = '';
  } catch (error) {
    await sendFailed(message.jobId, completed, failed, error.message).catch(() => {});
    if (archives.has(message.jobId)) {
      URL.revokeObjectURL(archives.get(message.jobId));
      archives.delete(message.jobId);
    }
    activeJobId = '';
  } finally {
    if (archiveUrl) URL.revokeObjectURL(archiveUrl);
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.type === 'IMAGE_ZIP_RELEASE') {
    const url = archives.get(message.jobId);
    if (url) URL.revokeObjectURL(url);
    archives.delete(message.jobId);
    activeJobId = '';
    return;
  }
  if (message?.type !== 'IMAGE_ZIP_START') return;
  if (sender.id !== chrome.runtime.id) return;
  if (activeJobId) {
    reply({ error: '已有压缩包正在生成' });
    return;
  }
  activeJobId = message.jobId;
  reply({ ok: true });
  buildAndDownload(message).catch(error => console.error('图片打包失败', error));
});
