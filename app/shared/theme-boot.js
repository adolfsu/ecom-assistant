/*
 * 首帧主题：在 <head> 里同步执行，CSS 第一次绘制前就定好深浅色，避免深色模式先闪一下白屏。
 * chrome.storage 是异步的，来不及，所以主题偏好额外镜像一份到 localStorage（弹窗与侧边栏同源共用）。
 * 真正的偏好仍以 chrome.storage 为准，启动后各页面会再校正一次。
 */
(function () {
  var mode = 'system';
  try {
    mode = localStorage.getItem('ecom.theme') || 'system';
  } catch (error) {
    /* 读不到就按跟随系统 */
  }
  var dark = mode === 'dark'
    || (mode !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
})();
