/* 抖店 · 裂变链接
 *
 * 与「旧链上新」的区别：
 *   - 旧链上新每一行是一个商品 ID，各自搜一次；
 *   - 裂变链接是同一个源商品连点 N 次「发布相似品」，每次换一份标题和一张主图。
 *
 * 因为只搜一次源商品，搜索环节的串位风险只出现一次，单条耗时也更短。
 * 执行体仍在 similar.js（变体模式），这里只登记元数据与步骤。
 */

import { registerFeature, CAP } from '../../../core/feature-registry.js';

export const PUBLISH_ENABLED = true;

export default registerFeature({
  featureId: 'douyin.copy-variants',
  name: '裂变链接',
  platformId: 'douyin',
  category: 'publish',
  categoryLabel: '发布',
  description: PUBLISH_ENABLED
    ? '用同一个源商品批量更换标题和主图，核对配对后自动发布相似品。'
    : '用同一个源商品批量填写标题和主图，保留发布页供人工核对。',
  icon: 'sparkles',
  status: 'beta',
  order: 30,
  tags: ['同款多链接', '标题', '主图', '批量'],
  supportedPages: ['product-list'],
  component: 'copy-variants',
  caps: [CAP.START, CAP.CANCEL, CAP.STATUS],
  steps: [
    { key: 'prepare', title: '准备素材' },
    { key: 'confirm', title: PUBLISH_ENABLED ? '核对发布' : '核对配对' },
    { key: 'run', title: '查看结果' },
  ],
});
