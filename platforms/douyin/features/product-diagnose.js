/* 抖店 · 商品体检
 *
 * 「找问题 → 重做」这条链的两段都在这里：
 *   ① 罗盘导出：按预设把「商品」板块导出弹窗里的列勾好，一键导出（compass.js 在页面上跑）
 *   ② 体检：把导出的表拖进来，挑出该重做的链接，ID 直接写进旧链上新的输入
 *
 * 第一段要页面能力（点按钮、勾复选框），第二段只读本地文件。
 * 两段都很快，没有「跑一半要暂停」的场景，所以只声明 START，不声明 CANCEL/PAUSE。
 */

import { registerFeature, CAP } from '../../../core/feature-registry.js';

export default registerFeature({
  featureId: 'douyin.product-diagnose',
  name: '商品体检',
  platformId: 'douyin',
  category: 'analyze',
  categoryLabel: '分析',
  description: '先在电商罗盘 › 商品 一键按预设勾好导出列并导出，再把导出的表拖进来；自动标出该重做的低效链接，勾选后一键送去旧链上新。',
  icon: 'search',
  status: 'available',
  legacyPanel: false,
  order: 15,
  tags: ['罗盘导出', '低效链接', '商品ID'],
  // 罗盘是另一个域，抖店页面识别规则里没有它，交给视图自己判断
  supportedPages: [],
  component: 'product-diagnose',
  caps: [CAP.START],
  executor: null,
  steps: [
    { key: 'export', title: '罗盘导出', hint: '按预设一键勾好导出列，省得每次手点' },
    { key: 'import', title: '导入与筛选', hint: '拖入罗盘导出，按预设自动筛一遍' },
    { key: 'result', title: '结果与交接', hint: '勾选要重做的链接，导出或送去旧链上新' },
  ],
});
