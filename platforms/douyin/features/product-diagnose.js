/* 商品体检在后台逐页核对，侧栏承载条件、复核和交接。 */

import { registerFeature, CAP } from '../../../core/feature-registry.js';

export default registerFeature({
  featureId: 'douyin.product-diagnose',
  name: '商品体检',
  platformId: 'douyin',
  category: 'analyze',
  categoryLabel: '分析',
  description: '筛选上架满期的在售商品，按罗盘点击人数和订单数分类。复核低转化、低点击后，将选中商品导入旧链上新。',
  icon: 'search',
  status: 'available',
  legacyPanel: false,
  order: 15,
  tags: ['电商罗盘', '在售商品', '双低', '旧链上新'],
  // 罗盘是另一个域，抖店页面识别规则里没有它，交给视图自己判断
  supportedPages: [],
  component: 'product-diagnose',
  caps: [CAP.START, CAP.PAUSE, CAP.RESUME],
  executor: null,
  steps: [
    { key: 'scan', title: '开始体检', hint: '读取同店铺的在售名单和罗盘商品数据' },
    { key: 'review', title: '复核名单', hint: '双低默认选中，按需勾选低转化和低点击' },
    { key: 'handoff', title: '导入旧链上新', hint: '复查在售状态后送至确认页' },
  ],
});
