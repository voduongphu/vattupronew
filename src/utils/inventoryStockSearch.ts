import type {
  InboundItemDetail,
  InboundReceipt,
  InventoryStockRecord,
  MaterialItem
} from '../types/inventory.ts';
import {
  cleanMaterialText,
  getCachedCleanLower,
  matchesSearchField,
  type NormalizedSearchTerms
} from './additiveMerge.ts';

const ASCII_PRINTABLE_REGEX = /^[\x20-\x7E\n]*$/;

function cleanMeaningfulValue(raw?: string | null): string {
  if (!raw) return '';
  const cleaned = cleanMaterialText(raw);
  if (!cleaned) return '';
  const upper = cleaned.toUpperCase();
  if (
    upper === 'N/A' ||
    upper === 'NA' ||
    upper === '-' ||
    upper === '--' ||
    upper === 'ĐANG CẬP NHẬT'
  ) {
    return '';
  }
  return cleaned;
}

export function formatDateYmdToDmy(raw?: string | null): string {
  if (!raw) return '';
  const m = String(raw).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function joinUniqueMeaningful(values: Array<string | undefined | null>): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const cleaned = cleanMeaningfulValue(values[i]);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(cleaned);
  }
  return parts.join('\n');
}

/**
 * Xây dựng chuỗi tìm kiếm dùng chung cho 1 phiếu nhập kho (tính 1 lần/phiếu, chia sẻ tham chiếu cho mọi dòng).
 */
export function buildInboundReceiptSearchHeader(receipt: InboundReceipt): string {
  const dateYmd = (receipt.receiptDate || '').slice(0, 10);
  const dateDmy = formatDateYmdToDmy(dateYmd);
  return joinUniqueMeaningful([
    receipt.receiptCode,
    dateYmd,
    dateDmy,
    receipt.warehouseName,
    receipt.departmentName,
    receipt.contractNo,
    receipt.requestNo,
    receipt.attachedDocs,
    receipt.supplier,
    receipt.manufacturer,
    receipt.shipment,
    receipt.packingListNo,
    receipt.delivererName,
    receipt.receiverName,
    receipt.driverVehicleNo,
    receipt.category,
    receipt.notes,
    receipt.createdBy,
    receipt.lastEditedBy
  ]);
}

/**
 * Thu thập các trường phụ của dòng vật tư nhập kho (không nằm ở cột hiển thị chính của tồn kho).
 */
export function buildInboundItemExtraSearch(item: InboundItemDetail): string {
  return joinUniqueMeaningful([
    item.batchCode,
    item.conditionNote,
    item.note,
    item.warehouseName
  ]);
}

/**
 * Thu thập thông tin bổ sung từ danh mục vật tư (quy cách, ghi chú, bản vẽ, NSX/NCC...) nếu có.
 */
export function buildMaterialCatalogExtraSearch(mat?: MaterialItem | null): string {
  if (!mat) return '';
  // Không nhúng packageNo/packingListNo/shipment/notes từ danh mục vật tư dùng chung
  // để tránh một mã vật tư xuất hiện ở nhiều kiện làm lây nhiễm kết quả tìm kiếm giữa các kiện khác nhau.
  return joinUniqueMeaningful([
    mat.drawingNo,
    mat.specification,
    mat.category,
    mat.manufacturer,
    mat.supplier
  ]);
}

export function getDisplayDrawingText(
  record: Pick<InventoryStockRecord, 'drawingNo' | 'allDrawingNos'>
): string {
  if (record.allDrawingNos && record.allDrawingNos.length > 0) {
    const unique: string[] = [];
    const seen = new Set<string>();
    const primary = cleanMeaningfulValue(record.drawingNo);
    if (primary) {
      seen.add(primary.toLowerCase());
      unique.push(primary);
    }
    for (let i = 0; i < record.allDrawingNos.length; i++) {
      const val = cleanMeaningfulValue(record.allDrawingNos[i]);
      if (!val) continue;
      const key = val.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(val);
    }
    if (unique.length > 0) return unique.join(', ');
  }
  return cleanMeaningfulValue(record.drawingNo);
}

export function matchesDrawingNoFilter(
  record: Pick<InventoryStockRecord, 'drawingNo' | 'allDrawingNos'>,
  dwgQueryLower: string
): boolean {
  if (!dwgQueryLower) return true;
  if (getCachedCleanLower(record.drawingNo).includes(dwgQueryLower)) return true;
  const extras = record.allDrawingNos;
  if (extras) {
    for (let i = 0; i < extras.length; i++) {
      if (getCachedCleanLower(extras[i]).includes(dwgQueryLower)) return true;
    }
  }
  return false;
}

export interface DirectSearchBlob {
  norm: string;
  code: string;
  folded: string;
}

export interface IndexedInventoryStockItem {
  record: InventoryStockRecord;
  matchKey: string;
  directNorm: string;
  directCode: string;
  directFolded: string;
}

const directBlobWeakCache = new WeakMap<InventoryStockRecord, DirectSearchBlob>();

function buildDirectSearchBlob(record: InventoryStockRecord): DirectSearchBlob {
  const cached = directBlobWeakCache.get(record);
  if (cached) return cached;

  const parts: string[] = [];
  const push = (val?: string | null) => {
    if (!val) return;
    const s = typeof val === 'string' ? val : String(val);
    if (s) parts.push(s);
  };

  push(record.materialName);
  push(record.materialCode);
  push(record.drawingNo);
  push(record.packingListNo);
  push(record.shipment);
  push(record.packageName);
  push(record.packageNo);
  push(record.category);
  push(record.manufacturer);
  push(record.supplier);
  push(record.storageLocation);
  push(record.warehouseName);
  push(record.unit);
  if (record.allDrawingNos) {
    for (let i = 0; i < record.allDrawingNos.length; i++) {
      push(record.allDrawingNos[i]);
    }
  }

  const joined = parts.join('\n');
  let blob: DirectSearchBlob;
  if (ASCII_PRINTABLE_REGEX.test(joined)) {
    const lower = joined.toLowerCase();
    blob = { norm: lower, code: lower, folded: lower };
  } else {
    const norm = joined
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .normalize('NFC')
      .toLowerCase();
    const code = norm.replace(/[\u2010-\u2015\u2212]/g, '-');
    const folded = code
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd');
    blob = { norm, code, folded };
  }

  directBlobWeakCache.set(record, blob);
  return blob;
}

export function buildStockItemMatchKey(item: {
  warehouseId?: string;
  packingListNo?: string;
  shipment?: string;
  packageNo?: string;
  materialCode?: string;
  materialName?: string;
  drawingNo?: string;
  category?: string;
}): string {
  const wh = (item.warehouseId || '').trim().toUpperCase();
  const pl = (item.packingListNo || 'N/A').trim().toUpperCase();
  const shp = (item.shipment || 'N/A').trim().toUpperCase();
  const pkg = (item.packageNo || 'N/A').trim().toUpperCase();
  const code = (item.materialCode || 'N/A').trim().toUpperCase();
  const name = (item.materialName || 'N/A').trim().toUpperCase();
  const dwg = (item.drawingNo || 'N/A').trim().toUpperCase();
  const cat = (item.category || 'N/A').trim().toUpperCase();
  return `${wh}__${pl}__${shp}__${pkg}__${code}__${name}__${dwg}__${cat}`;
}

/**
 * Tạo chỉ mục tìm kiếm phẳng một lần (cache qua WeakMap theo từng bản ghi),
 * giúp lọc 50.000+ dòng chỉ mất vài mili-giây mỗi lần gõ phím.
 */
export function indexInventoryStockRecord(
  record: InventoryStockRecord,
  matchKey?: string
): IndexedInventoryStockItem {
  const blob = buildDirectSearchBlob(record);
  return {
    record,
    matchKey: matchKey ?? buildStockItemMatchKey(record),
    directNorm: blob.norm,
    directCode: blob.code,
    directFolded: blob.folded
  };
}

/**
 * Nhận diện truy vấn dạng mã cụ thể (VD: LP1-TNH-015-04, PKG-01/10, DWG-PID-101, PNK26-0001)
 * để ưu tiên khớp trực tiếp trên thuộc tính riêng của từng dòng tồn kho trước khi rơi về thông tin phiếu nhập dùng chung.
 */
export function isCodeLikeSearchTerms(terms: NormalizedSearchTerms | null): boolean {
  if (!terms || !terms.code) return false;
  if (/\s/.test(terms.code)) return false;
  if (!/\d/.test(terms.code)) return false;
  return /[-/_.]/.test(terms.code);
}

/**
 * Tạo hàm kiểm tra khớp phân tầng:
 * - 0: không khớp
 * - 1: khớp trực tiếp trên thuộc tính của chính dòng tồn kho (mã/tên VT, số kiện, bản vẽ, PL, shipment, vị trí...)
 * - 2: chỉ khớp qua chuỗi phụ dùng chung (header/ghi chú phiếu nhập, thông tin bổ sung...)
 */
export function createInventoryStockTieredMatcher(
  terms: NormalizedSearchTerms
): (item: IndexedInventoryStockItem) => 0 | 1 | 2 {
  const raw = terms.raw;
  const code = terms.code;
  const folded = terms.folded;
  const hasDistinctCode = code !== raw;
  const hasDistinctFolded = folded !== '' && folded !== raw && folded !== code;
  const chunkHitCache = new Map<string, boolean>();

  return (item: IndexedInventoryStockItem): 0 | 1 | 2 => {
    if (item.directNorm.includes(raw)) return 1;
    if (item.directCode !== item.directNorm && item.directCode.includes(code)) return 1;
    if (hasDistinctCode && item.directCode.includes(code)) return 1;
    if (folded) {
      if (item.directFolded !== item.directNorm || hasDistinctFolded) {
        if (item.directFolded.includes(folded)) return 1;
      }
    }

    const chunks = item.record.extraSearchChunks;
    if (chunks) {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        let hit = chunkHitCache.get(chunk);
        if (hit === undefined) {
          hit = matchesSearchField(chunk, terms);
          chunkHitCache.set(chunk, hit);
        }
        if (hit) return 2;
      }
    }
    return 0;
  };
}

export function createInventoryStockMatcher(
  terms: NormalizedSearchTerms
): (item: IndexedInventoryStockItem) => boolean {
  const matchTier = createInventoryStockTieredMatcher(terms);
  return (item: IndexedInventoryStockItem): boolean => matchTier(item) > 0;
}

export function filterIndexedInventoryStockBySearch(
  entries: readonly IndexedInventoryStockItem[],
  terms: NormalizedSearchTerms | null
): IndexedInventoryStockItem[] {
  if (!terms) return [...entries];
  const matchTier = createInventoryStockTieredMatcher(terms);
  const preferDirect = isCodeLikeSearchTerms(terms);
  const directHits: IndexedInventoryStockItem[] = [];
  const extraHits: IndexedInventoryStockItem[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const tier = matchTier(entry);
    if (tier === 1) {
      directHits.push(entry);
    } else if (tier === 2 && (!preferDirect || directHits.length === 0)) {
      extraHits.push(entry);
    }
  }

  if (preferDirect && directHits.length > 0) {
    return directHits;
  }
  return extraHits.length === 0 ? directHits : directHits.concat(extraHits);
}

export function matchInventoryStockSearchTier(
  record: InventoryStockRecord,
  terms: NormalizedSearchTerms | null,
  chunkHitCache?: Map<string, boolean>
): 0 | 1 | 2 {
  if (!terms) return 1;
  const blob = buildDirectSearchBlob(record);
  if (blob.norm.includes(terms.raw)) return 1;
  if (blob.code !== blob.norm && blob.code.includes(terms.code)) return 1;
  if (terms.code !== terms.raw && blob.code.includes(terms.code)) return 1;
  const hasDistinctFolded =
    terms.folded !== '' && terms.folded !== terms.raw && terms.folded !== terms.code;
  if (terms.folded && (blob.folded !== blob.norm || hasDistinctFolded)) {
    if (blob.folded.includes(terms.folded)) return 1;
  }

  const chunks = record.extraSearchChunks;
  if (chunks) {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (chunkHitCache) {
        let hit = chunkHitCache.get(chunk);
        if (hit === undefined) {
          hit = matchesSearchField(chunk, terms);
          chunkHitCache.set(chunk, hit);
        }
        if (hit) return 2;
      } else if (matchesSearchField(chunk, terms)) {
        return 2;
      }
    }
  }

  return 0;
}

export function matchesInventoryStockSearch(
  record: InventoryStockRecord,
  terms: NormalizedSearchTerms | null,
  chunkHitCache?: Map<string, boolean>
): boolean {
  return matchInventoryStockSearchTier(record, terms, chunkHitCache) > 0;
}
