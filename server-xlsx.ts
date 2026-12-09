import zlib from 'zlib';

const MAX_ENTRY_UNCOMPRESSED_BYTES = 30 * 1024 * 1024; // 30 MB per entry
const MAX_TOTAL_UNCOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MB total

export interface XlsxProgressInfo {
  sheetIndex: number;
  sheetTotal: number;
  sheetName: string;
}

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/**
 * Minimal, zero-dependency ZIP central directory reader with zip-bomb limits.
 */
function readZipEntries(buf: Buffer): Map<string, ZipEntry> {
  const entries = new Map<string, ZipEntry>();
  // Find End of Central Directory record (signature 0x06054b50) from the end
  const minEocdOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocdOffset; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('File XLSX tidak valid (struktur ZIP tidak ditemukan).');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length) break;
    const sig = buf.readUInt32LE(pos);
    if (sig !== 0x02014b50) break;

    const compressionMethod = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (uncompressedSize > MAX_ENTRY_UNCOMPRESSED_BYTES) {
      throw new Error('Ukuran sheet melebihi batas keamanan.');
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('Ukuran total workbook melebihi batas keamanan.');
    }

    entries.set(name, {
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  return entries;
}

function extractZipEntry(buf: Buffer, entry: ZipEntry): Buffer {
  const lh = entry.localHeaderOffset;
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) {
    throw new Error(`Entri ZIP rusak: ${entry.name}`);
  }
  const nameLen = buf.readUInt16LE(lh + 26);
  const extraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + nameLen + extraLen;
  const compressedData = buf.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.compressionMethod === 0) {
    return compressedData;
  }
  if (entry.compressionMethod === 8) {
    return zlib.inflateRawSync(compressedData, {
      maxOutputLength: MAX_ENTRY_UNCOMPRESSED_BYTES,
    });
  }
  throw new Error(`Metode kompresi ZIP tidak didukung (${entry.compressionMethod}).`);
}

function decodeXmlEntities(str: string): string {
  if (!str.includes('&')) return str;
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRegex.exec(xml)) !== null) {
    const inner = siMatch[1];
    let combined = '';
    tRegex.lastIndex = 0;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRegex.exec(inner)) !== null) {
      combined += decodeXmlEntities(tMatch[1]);
    }
    strings.push(combined);
  }
  return strings;
}

function parseWorkbookSheets(
  workbookXml: string,
  relsXml: string
): Array<{ name: string; target: string }> {
  const relMap = new Map<string, string>();
  const relRegex = /<Relationship\b([^>]+)\/?>/g;
  let relMatch: RegExpExecArray | null;
  while ((relMatch = relRegex.exec(relsXml)) !== null) {
    const attrs = relMatch[1];
    const idM = attrs.match(/\bId="([^"]+)"/);
    const targetM = attrs.match(/\bTarget="([^"]+)"/);
    if (idM && targetM) {
      let target = targetM[1].replace(/^\/+/, '');
      if (!target.startsWith('xl/')) {
        target = `xl/${target}`;
      }
      relMap.set(idM[1], target);
    }
  }

  const sheets: Array<{ name: string; target: string }> = [];
  const sheetRegex = /<sheet\b([^>]+)\/?>/g;
  let sheetMatch: RegExpExecArray | null;
  while ((sheetMatch = sheetRegex.exec(workbookXml)) !== null) {
    const attrs = sheetMatch[1];
    const nameM = attrs.match(/\bname="([^"]+)"/);
    const ridM = attrs.match(/\br:id="([^"]+)"/);
    if (nameM && ridM) {
      const target = relMap.get(ridM[1]);
      if (target) {
        sheets.push({
          name: decodeXmlEntities(nameM[1]),
          target,
        });
      }
    }
  }
  return sheets;
}

function colRefToIndex(ref: string): number {
  let col = 0;
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      col = col * 26 + (code - 64);
    } else {
      break;
    }
  }
  return col - 1;
}

function parseWorksheetRows(
  xml: string,
  sharedStrings: string[]
): Array<Array<string | number>> {
  const sheetDataStart = xml.indexOf('<sheetData');
  if (sheetDataStart === -1) return [];
  const sheetDataEnd = xml.indexOf('</sheetData>', sheetDataStart);
  const body =
    sheetDataEnd !== -1
      ? xml.slice(sheetDataStart, sheetDataEnd)
      : xml.slice(sheetDataStart);

  const rows: Array<Array<string | number>> = [];
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(body)) !== null) {
    const rowInner = rowMatch[1];
    const rowArr: Array<string | number> = [];
    let hasValue = false;

    cellRegex.lastIndex = 0;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowInner)) !== null) {
      const attrs = cellMatch[1];
      const cellInner = cellMatch[2];
      if (!cellInner) continue;

      const rM = attrs.match(/\br="([A-Z]+)\d+"/);
      const colIdx = rM ? colRefToIndex(rM[1]) : rowArr.length;
      if (colIdx < 0 || colIdx > 100) continue;

      const tM = attrs.match(/\bt="([^"]+)"/);
      const cellType = tM ? tM[1] : '';

      let value: string | number | undefined;
      if (cellType === 's') {
        const vM = cellInner.match(/<v>(\d+)<\/v>/);
        if (vM) {
          const idx = parseInt(vM[1], 10);
          value = sharedStrings[idx] ?? '';
        }
      } else if (cellType === 'inlineStr') {
        const tParts = cellInner.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g);
        if (tParts) {
          value = tParts
            .map((p) => decodeXmlEntities(p.replace(/<\/?t\b[^>]*>/g, '')))
            .join('');
        }
      } else if (cellType === 'str' || cellType === 'e') {
        const vM = cellInner.match(/<v>([\s\S]*?)<\/v>/);
        if (vM) value = decodeXmlEntities(vM[1]);
      } else if (cellType === 'b') {
        const vM = cellInner.match(/<v>(\d+)<\/v>/);
        if (vM) value = vM[1] === '1' ? 'TRUE' : 'FALSE';
      } else {
        const vM = cellInner.match(/<v>([\s\S]*?)<\/v>/);
        if (vM) {
          const num = Number(vM[1]);
          value = Number.isNaN(num) ? decodeXmlEntities(vM[1]) : num;
        }
      }

      if (value !== undefined && value !== '') {
        rowArr[colIdx] = value;
        hasValue = true;
      }
    }

    if (hasValue) {
      rows.push(rowArr);
    }
  }

  return rows;
}

/**
 * Parses a Google Sheets XLSX export buffer into normalized Control OS records,
 * skipping "blank" tabs and empty template rows without ASSY values.
 */
export async function parseGoogleSheetXlsxBuffer(
  buffer: Buffer,
  onProgress?: (info: XlsxProgressInfo) => void
): Promise<{ rows: Record<string, string | number>[]; sheetCount: number }> {
  const entries = readZipEntries(buffer);

  const wbEntry = entries.get('xl/workbook.xml');
  const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
  if (!wbEntry || !relsEntry) {
    throw new Error('Struktur workbook Excel tidak lengkap.');
  }

  const workbookXml = extractZipEntry(buffer, wbEntry).toString('utf8');
  const relsXml = extractZipEntry(buffer, relsEntry).toString('utf8');

  const ssEntry = entries.get('xl/sharedStrings.xml');
  const sharedStrings = ssEntry
    ? parseSharedStrings(extractZipEntry(buffer, ssEntry).toString('utf8'))
    : [];

  const allSheets = parseWorkbookSheets(workbookXml, relsXml);
  const activeSheets = allSheets.filter(
    (s) => s.name.trim().toLowerCase() !== 'blank'
  );

  const records: Record<string, string | number>[] = [];

  for (let sIdx = 0; sIdx < activeSheets.length; sIdx++) {
    const sheet = activeSheets[sIdx];
    if (onProgress) {
      onProgress({
        sheetIndex: sIdx + 1,
        sheetTotal: activeSheets.length,
        sheetName: sheet.name,
      });
    }

    const sheetEntry = entries.get(sheet.target);
    if (!sheetEntry) continue;

    const sheetXml = extractZipEntry(buffer, sheetEntry).toString('utf8');
    const rawRows = parseWorksheetRows(sheetXml, sharedStrings);
    if (rawRows.length < 2) continue;

    // Locate header row containing ASSY (within first 30 rows)
    let headerRowIdx = -1;
    let assyColIdx = -1;
    for (let r = 0; r < Math.min(30, rawRows.length); r++) {
      const row = rawRows[r];
      for (let c = 0; c < row.length; c++) {
        const cell = row[c];
        if (typeof cell === 'string') {
          const upper = cell.trim().toUpperCase();
          if (
            upper === 'ASSY' ||
            upper === 'PART NUMBER' ||
            upper === 'PART NO' ||
            upper === 'MATERIAL'
          ) {
            headerRowIdx = r;
            assyColIdx = c;
            break;
          }
        }
      }
      if (headerRowIdx !== -1) break;
    }

    if (headerRowIdx === -1) continue;

    const headerRow = rawRows[headerRowIdx];
    const headers: string[] = [];
    for (let c = 0; c < headerRow.length; c++) {
      const h = headerRow[c];
      headers[c] = h !== undefined && h !== null ? String(h).trim() : '';
    }

    for (let r = headerRowIdx + 1; r < rawRows.length; r++) {
      const row = rawRows[r];
      const assyVal = row[assyColIdx];
      if (assyVal === undefined || assyVal === null) continue;
      const assyStr = String(assyVal).trim();
      if (assyStr === '' || assyStr === '-') continue;

      const obj: Record<string, string | number> = {};
      for (let c = 0; c < headers.length; c++) {
        const key = headers[c];
        if (!key) continue;
        const val = row[c];
        if (val !== undefined && val !== null && val !== '') {
          obj[key] = val;
        }
      }
      records.push(obj);
    }

    // Yield to event loop between sheets so status polls respond immediately
    if (sIdx % 3 === 2) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  return { rows: records, sheetCount: activeSheets.length };
}
