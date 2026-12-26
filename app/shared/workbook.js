// 榜单 XLSX 写入器。仅明确的整数排名和变化名次写数值，其余内容一律按文本保留。
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

function xmlText(value) {
  return value.replace(/_x[\da-f]{4}_/gi, s => '_x005F_' + s.slice(1))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
}

function letter(n) {
  let s = '';
  while (n) {
    n--;
    s = String.fromCharCode(65 + n % 26) + s;
    n = Math.floor(n / 26);
  }
  return s;
}

function worksheet(columns, rows, links) {
  const refs = columns.map((_, i) => letter(i + 1));
  const cols = columns.map(({ key }, i) => {
    const width = key === 'rank' ? 12 : ['copy', 'raw', 'workLink'].includes(key) ? 54 : 24;
    return `<col min="${i+1}" max="${i+1}" width="${width}" customWidth="1"/>`;
  });
  function rowXml(values, n) {
    const style = n === 1 ? 1 : n % 2 ? 2 : 0;
    const cells = values.map((value, i) => {
      if (n>1 && ['rank','amount'].includes(columns[i].key) && /^(0|[1-9]\d{0,11})$/.test(value)) {
        return `<c r="${refs[i]}${n}" s="${n%2 ? 4 : 3}" t="n"><v>${value}</v></c>`;
      }
      return `<c r="${refs[i]}${n}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlText(value)}</t></is></c>`;
    });
    return `<row r="${n}">${cells.join('')}</row>`;
  }
  const linkColumn = columns.findIndex(c => c.key === 'workLink');
  const anchors = [];
  if (linkColumn >= 0) rows.forEach((row,i) => {
    const url = row[linkColumn];
    if (!/^https:\/\/www\.douyin\.com\/video\/[1-9]\d{15,19}$/.test(url)) return;
    links.push(['hyperlink',url]);
    anchors.push(`<hyperlink ref="${refs[linkColumn]}${i+2}" r:id="rId${links.length}"/>`);
  });
  return `<worksheet xmlns="${NS}" xmlns:r="${REL}">
    <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
    <cols>${cols.join('')}</cols><sheetData>${rowXml(columns.map(c => c.label), 1)}${rows.map((row,i) => rowXml(row,i+2)).join('')}</sheetData>
    <autoFilter ref="A1:${refs.at(-1)}${rows.length+1}"/>
    ${anchors.length ? `<hyperlinks>${anchors.join('')}</hyperlinks>` : ''}</worksheet>`;
}

const styles = `<styleSheet xmlns="${NS}">
  <fonts count="2"><font><sz val="11"/><name val="Arial"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Arial"/></font></fonts>
  <fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF184070"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF1F6FC"/></patternFill></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="5">${[0,2,3,0,3].map((fill,i) => `<xf xfId="0" numFmtId="${i>=3 ? 1 : 49}" fontId="${fill === 2 ? 1 : 0}" fillId="${fill}" borderId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>`).join('')}</cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

function relationships(entries) {
  return `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([type,path],i) =>
    `<Relationship Id="rId${i+1}" Type="${REL}/${type}" Target="${path}"${type==='hyperlink' ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`;
}

// ZIP STORE：本页只有少量 XML，省去依赖。目录中的大小、偏移和校验均基于 UTF-8 字节。
const crcTable = Uint32Array.from({length:256}, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

function zip(parts) {
  const encoder = new TextEncoder();
  const local = [], central = [];
  let offset = 0, size = 0;
  for (const [path, xml] of Object.entries(parts)) {
    const name = encoder.encode(path), bytes = encoder.encode(xml);
    let crc = -1;
    for (const b of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ b) & 255];
    const header = new DataView(new ArrayBuffer(30));
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(12, 33, true); // DOS 日期 1980-01-01
    header.setUint32(14, ~crc, true);
    header.setUint32(18, bytes.length, true);
    header.setUint32(22, bytes.length, true);
    header.setUint16(26, name.length, true);
    local.push(header, name, bytes);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    new Uint8Array(entry.buffer, 6, 26).set(new Uint8Array(header.buffer, 4));
    entry.setUint32(42, offset, true);
    central.push(entry, name);
    offset += header.byteLength + name.length + bytes.length;
    size += entry.byteLength + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, central.length / 2, true);
  end.setUint16(10, central.length / 2, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...local, ...central, end], {type: MIME + '.sheet'});
}

export function workbookBlob(columns, rows) {
  const links = [];
  const sheet = worksheet(columns, rows, links);
  return zip({
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="${MIME}.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${MIME}.worksheet+xml"/>
      <Override PartName="/xl/styles.xml" ContentType="${MIME}.styles+xml"/></Types>`,
    '_rels/.rels': relationships([['officeDocument', 'xl/workbook.xml']]),
    'xl/workbook.xml': `<workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="榜单明细" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': relationships([['worksheet','worksheets/sheet1.xml'], ['styles','styles.xml']]),
    'xl/styles.xml': styles,
    'xl/worksheets/sheet1.xml': sheet,
    ...(links.length ? {'xl/worksheets/_rels/sheet1.xml.rels':relationships(links)} : {}),
  });
}
