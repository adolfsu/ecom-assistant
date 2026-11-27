/* 抖店 · 商品体检
 *
 * 这是「找问题 → 重做」这条链的第一段：从电商罗盘导出的商品明细里挑出该重做的链接，
 * 选中的商品 ID 直接写进旧链上新的输入，接着就能批量铺新链接。
 *
 * 不声明任何页面能力：它只读本地文件，不注入页面、不发页面消息，
 * 所以没有 START/CANCEL/STATUS 这类执行状态（caps 为空就是「没有可执行任务」）。
 */

import { registerFeature } from '../../../core/feature-registry.js';

export default registerFeature({
  featureId: 'douyin.product-diagnose',
  name: '商品体检',
  platformId: 'douyin',
  category: 'analyze',
  categoryLabel: '分析',
  description: '导入电商罗盘 › 商品 的导出明细，自动标出该重做的低效链接；勾选后一键送去旧链上新。只看本机文件，不读页面、不上传。',
  icon: 'search',
  status: 'available',
  legacyPanel: false,
  order: 15,
  tags: ['罗盘导出', '低效链接', '商品ID'],
  supportedPages: [],
  component: 'product-diagnose',
  caps: [],
  executor: null,
  steps: [
    { key: 'import', title: '导入与筛选', hint: '拖入罗盘导出，按预设自动筛一遍' },
    { key: 'result', title: '结果与交接', hint: '勾选要重做的链接，导出或送去旧链上新' },
  ],
});
