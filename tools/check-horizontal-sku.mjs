// All names, codes and prices in this check are fictional.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildRecords, detectHorizontalSkuLayout, bestHeaderIndex } from '../app/shared/sku.js';
import { fillRunText } from '../app/shared/run-format.js';

const require = createRequire(import.meta.url);
globalThis.ColumnMap = require('../columns.js');
globalThis.SkuNameParser = require('../parser.js');

const rows = [
  ['示例工单'],
  ['SKU名称', '示例套装 10g*2袋', '示例套装 20g*3袋'],
  ['货品编码', 'DEMO-A', 'DEMO-B'],
  ['售价', '30', '40'],
  ['顺手买一件定价', '12.5', '18'],
];

test('horizontal sheet selects the preferred price label and preserves column positions', () => {
  const layout = detectHorizontalSkuLayout(rows);
  assert.equal(layout.price, 4);
  assert.equal(bestHeaderIndex(rows), 1);
  const data = buildRecords({ rows, autoSplit: true });
  assert.equal(data.layout, 'horizontal');
  assert.equal(data.records.length, 2);
  assert.deepEqual(data.records.map(r => [r.sourceColumn, r.code, r.price]),
    [['B', 'DEMO-A', '12.5'], ['C', 'DEMO-B', '18']]);
  assert.equal(data.splitErrors.length, 0);
});

test('saved price labels survive changes to row order', () => {
  const reordered = [rows[4], rows[0], rows[2], rows[1], rows[3]];
  const data = buildRecords({ rows: reordered, autoSplit: true, horizontalPriceRow: '售价' });
  assert.deepEqual(data.records.map(r => r.price), ['30', '40']);
});

test('horizontal sheets report incomplete records and invalid prices', () => {
  const data = buildRecords({ rows: [
    ['SKU名称', '示例A 10g*2袋', '示例B 10g*2袋', '示例C 10g*2袋'],
    ['货品编码', 'DEMO-A', '', 'DEMO-C'],
    ['售价', '0', '12', 'invalid'],
  ], autoSplit: true });
  assert.equal(data.scanned, 3);
  assert.equal(data.skipped, 1);
  assert.equal(data.invalidPrice, 2);
});

test('vertical sheets still use field mappings', () => {
  const data = buildRecords({
    rows: [['SKU名称', '货品编码', '售价'], ['示例A 10g*2袋', 'DEMO-A', '10']],
    headerIndex: 0, columns: { skuName: 0, code: 1, price: 2 }, autoSplit: true,
  });
  assert.equal(data.layout, 'rows');
  assert.equal(data.records[0].sourceRow, 2);
  assert.equal(data.records[0].price, '10');
});

test('result text retains horizontal column and vertical row references', () => {
  const text = fillRunText({ results: [
    { row: 2, column: 'B', skuName: '示例A', ok: true },
    { row: 7, skuName: '示例B', ok: false, results: { error: '示例错误' } },
  ] });
  assert.match(text, /B	示例A	成功/);
  assert.match(text, /7	示例B	失败	示例错误/);
});
