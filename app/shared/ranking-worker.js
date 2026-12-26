import { readRankingPage } from './ranking-page.js';
import { parseRanking } from './ranking-parser.js';
import { createRankingBatch } from './ranking-batch.js';

const failure = code => ({ok:false, version:1, code});

async function readTab(tabId, linkMode = 'auto') {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active || !tab.url?.startsWith('https://compass.jinritemai.com/')) return failure('WRONG_PAGE');
  if (tab.status === 'loading') return failure('NOT_READY');
  const [frame] = await chrome.scripting.executeScript({
    target:{tabId}, world:'ISOLATED', func:readRankingPage, args:[tab.url, null, linkMode],
  });
  const latest = await chrome.tabs.get(tabId);
  if (!latest.active || latest.url !== tab.url || latest.status === 'loading') return failure('PAGE_CHANGED');
  if (!frame?.result) return failure('READ_FAILED');
  return parseRanking(frame.result);
}

export async function handleRanking(message, sender, timeoutMs = 19000) {
  const panel = chrome.runtime.getURL('app/sidepanel/index.html');
  if (sender.id !== chrome.runtime.id || sender.url?.split('#')[0] !== panel) return failure('NO_PERMISSION');
  if (message.version !== 1 || !Number.isSafeInteger(message.tabId) || message.tabId <= 0) return failure('WRONG_PAGE');
  let timer;
  try {
    const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(failure('TIMEOUT')), timeoutMs); });
    return await Promise.race([readTab(message.tabId, message.linkMode), deadline]);
  } catch (error) {
    if (/permission|cannot access/i.test(error.message)) return failure('NO_PERMISSION');
    if (/no tab|frame.*removed|tab.*closed/i.test(error.message)) return failure('PAGE_CHANGED');
    return failure('READ_FAILED');
  } finally { clearTimeout(timer); }
}

export function installRanking() {
  const batch = createRankingBatch();
  chrome.alarms?.onAlarm.addListener(batch.onAlarm);
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message && message.type === 'RANKING_BATCH') {
      if (message.version !== 1 || sender.id !== chrome.runtime.id ||
          sender.url?.split('#')[0] !== chrome.runtime.getURL('app/sidepanel/index.html')) {
        reply(failure('NO_PERMISSION'));
        return;
      }
      batch.run(message).then(reply, error => reply({
        ...failure(typeof error.code === 'string' ? error.code : 'READ_FAILED'), diagnostics:error.diagnostics,
      }));
      return true;
    }
    if (message && message.type === 'RANKING_READ_PAGE') {
      handleRanking(message, sender).then(reply, () => reply(failure('READ_FAILED')));
      return true;
    }
  });
}
