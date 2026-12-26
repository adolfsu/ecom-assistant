import { registerFeature, CAP } from '../../../core/feature-registry.js';

export default registerFeature({
  featureId: 'douyin.ranking',
  name: '罗盘榜单采集',
  platformId: 'douyin',
  category: 'analyze',
  categoryLabel: '分析',
  description: '按排名范围自动翻页，合并导出 Excel。内容榜可核对纯文案、话题、作者和排名趋势。',
  icon: 'list',
  status: 'beta',
  order: 40,
  tags: ['市场', '图文', '视频', '内容榜单', '排行榜'],
  supportedPages: [],
  component: 'ranking',
  caps: [CAP.START, CAP.PAUSE, CAP.RESUME, CAP.CANCEL, CAP.STATUS],
  steps: [
    { key: 'read', title: '采集范围' },
    { key: 'review', title: '核对数据' },
    { key: 'export', title: '导出' },
  ],
});
