/*
 * 下载一段文本到本机（CSV 导出用）。
 *
 * 不申请 downloads 权限：a[download] + Blob 就够，也不需要用户额外授权。
 * CSV 默认加 BOM —— Excel 认这个，不加的话中文全是乱码。
 */

export function downloadText(fileName, text, options = {}) {
  const bom = options.bom === false ? '' : '\ufeff';
  const mime = options.mime || 'text/csv;charset=utf-8';
  const blob = new Blob([bom + String(text ?? '')], { type: mime });
  return downloadBlob(fileName || 'download.csv', blob);
}

export function downloadBlob(fileName, blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName || 'download.csv';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // 立刻 revoke 有的内核会把下载掐断，留一秒
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return fileName;
}
