import { registerFeature, CAP } from '../../../core/feature-registry.js';

export default registerFeature({
  featureId: 'common.image-download',
  name: '批量下载图片',
  platformId: 'common',
  category: 'media',
  categoryLabel: '图片',
  description: '粘贴图片链接，去重后按编号顺序下载到指定文件夹。',
  icon: 'download',
  status: 'available',
  order: 1,
  tags: ['图片', '下载', '批量', '链接'],
  supportedPages: [],
  component: 'image-download',
  caps: [CAP.START, CAP.STATUS],
  steps: [
    { key: 'paste', title: '图片链接' },
    { key: 'download', title: '开始下载' },
  ],
});
