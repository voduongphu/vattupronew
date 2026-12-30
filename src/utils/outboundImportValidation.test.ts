import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { parseOutboundExcel } from '../services/excelService.ts';
import type {
  InventoryStockRecord,
  MaterialItem,
  Warehouse
} from '../types/inventory.ts';
import { validateOutboundExcelImport } from './outboundImportValidation.ts';

function buildXlsxFile(aoa: any[][], fileName = 'outbound.xlsx'): File {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  XLSX.utils.book_append_sheet(wb, ws, 'XuatKho');
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  return new File([buf], fileName, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  });
}

const warehouses: Warehouse[] = [
  {
    id: 'wh-lp1',
    name: 'Kho Long Phú 1',
    code: 'WH-LP1',
    location: 'Sóc Trăng',
    type: 'covered',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z'
  },
  {
    id: 'wh-cl',
    name: 'Kho Cát Lái',
    code: 'WH-CL',
    location: 'TP.HCM',
    type: 'covered',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z'
  }
];

const materials: MaterialItem[] = [
  {
    id: 'm-1',
    code: 'VT-VAL-100',
    name: 'Van cầu áp lực cao DN100',
    unit: 'Bộ',
    category: 'Đường ống',
    updatedAt: 100
  },
  {
    id: 'm-2',
    code: 'VT-PIPE-200',
    name: 'Ống thép đúc DN200 SCH40',
    unit: 'Ống',
    category: 'Đường ống',
    updatedAt: 100
  },
  {
    id: 'm-3',
    code: 'VT-ONLY-CAT',
    name: 'Mặt bích chỉ có trong danh mục',
    unit: 'Cái',
    category: 'Đường ống',
    updatedAt: 100
  }
];

const stockRecords: InventoryStockRecord[] = [
  {
    id: 'st-1',
    warehouseId: 'wh-lp1',
    warehouseName: 'Kho Long Phú 1',
    materialCode: 'VT-VAL-100',
    materialName: 'Van cầu áp lực cao DN100',
    unit: 'Bộ',
    packingListNo: 'PL-01',
    shipment: 'SHP-01',
    manufacturer: 'Kitz',
    supplier: 'PetroSteel',
    packageNo: 'PKG-01',
    packageName: 'Kiện 1',
    category: 'Đường ống',
    drawingNo: 'DWG-01',
    storageLocation: 'Bãi A',
    inboundQuantity: 10,
    inboundWeightKg: 1000,
    returnInboundQuantity: 0,
    returnInboundWeightKg: 0,
    outboundQuantity: 2,
    outboundWeightKg: 200,
    transferOutboundQuantity: 0,
    transferOutboundWeightKg: 0,
    currentQuantity: 8,
    currentWeightKg: 800,
    lastUpdated: '2026-05-01'
  },
  {
    id: 'st-2',
    warehouseId: 'wh-lp1',
    warehouseName: 'Kho Long Phú 1',
    materialCode: 'VT-PIPE-200',
    materialName: 'Ống thép đúc DN200 SCH40',
    unit: 'Ống',
    packingListNo: 'PL-02',
    shipment: 'SHP-02',
    manufacturer: 'Posco',
    supplier: 'PetroSteel',
    packageNo: 'LOT-02',
    packageName: 'Kiện 2',
    category: 'Đường ống',
    drawingNo: 'DWG-02',
    storageLocation: 'Bãi B',
    inboundQuantity: 5,
    inboundWeightKg: 2500,
    returnInboundQuantity: 0,
    returnInboundWeightKg: 0,
    outboundQuantity: 0,
    outboundWeightKg: 0,
    transferOutboundQuantity: 0,
    transferOutboundWeightKg: 0,
    currentQuantity: 5,
    currentWeightKg: 2500,
    lastUpdated: '2026-05-02'
  },
  {
    id: 'st-3',
    warehouseId: 'wh-cl',
    warehouseName: 'Kho Cát Lái',
    materialCode: 'VT-VAL-100',
    materialName: 'Van cầu áp lực cao DN100',
    unit: 'Bộ',
    packingListNo: 'PL-CL-01',
    shipment: 'SHP-CL',
    manufacturer: 'Kitz',
    supplier: 'PetroSteel',
    packageNo: 'PKG-CL',
    packageName: 'Kiện CL',
    category: 'Đường ống',
    drawingNo: 'DWG-01',
    storageLocation: 'Kệ 1',
    inboundQuantity: 3,
    inboundWeightKg: 300,
    returnInboundQuantity: 0,
    returnInboundWeightKg: 0,
    outboundQuantity: 0,
    outboundWeightKg: 0,
    transferOutboundQuantity: 0,
    transferOutboundWeightKg: 0,
    currentQuantity: 3,
    currentWeightKg: 300,
    lastUpdated: '2026-05-03'
  }
];

describe('validateOutboundExcelImport', () => {
  it('auto-resolves existing materialCode by materialName when materialCode is left blank and enriches stock metadata', () => {
    const summary = validateOutboundExcelImport({
      rows: [
        {
          issueCode: 'PXK-001',
          warehouseName: 'Kho Long Phú 1',
          materialCode: '',
          materialName: '  van cầu   áp lực cao DN100 ',
          quantity: 8,
          weightKg: 800
        }
      ],
      allWarehouses: warehouses,
      materials,
      stockRecords
    });

    assert.equal(summary.totalCount, 1);
    assert.equal(summary.validCount, 1);
    assert.equal(summary.errorRowCount, 0);
    assert.equal(summary.errorCodeCount, 0);

    const r = summary.results[0];
    assert.equal(r.valid, true);
    assert.equal(r.codeSource, 'catalog_or_stock');
    assert.equal(r.resolvedMaterialCode, 'VT-VAL-100');
    assert.equal(r.availableStockBefore, 8);
    assert.equal(r.availableStockAfter, 0);
    assert.equal(r.matchedStockMetadata?.packingListNo, 'PL-01');
    assert.equal(r.matchedStockMetadata?.packageNo, 'PKG-01');
  });

  it('allows insufficient/unstocked/unknown items with warnings and tracks cumulative negative stock accurately', () => {
    const summary = validateOutboundExcelImport({
      rows: [
        // 1. Valid: resolved by name, stock 8 >= 5 -> remaining 3 (no warning)
        {
          issueCode: 'PXK-010',
          warehouseName: 'Kho Long Phú 1',
          materialCode: '',
          materialName: 'Van cầu áp lực cao DN100',
          quantity: 5,
          weightKg: 500
        },
        // 2. Allowed with warning: cumulative stock for VT-VAL-100 now 3 < 4 -> remaining -1
        {
          issueCode: 'PXK-010',
          warehouseName: 'Kho Long Phú 1',
          materialCode: 'VT-VAL-100',
          materialName: 'Van cầu áp lực cao DN100',
          quantity: 4,
          weightKg: 400
        },
        // 3. Allowed with warning: cumulative stock for VT-VAL-100 now -1 < 3 -> remaining -4
        {
          issueCode: 'PXK-010',
          warehouseName: 'Kho Long Phú 1',
          materialCode: '',
          materialName: 'Van cầu áp lực cao DN100',
          quantity: 3,
          weightKg: 300
        },
        // 4. Allowed with warning: exists in catalog only, never imported into stock (stock = 0 -> -2)
        {
          issueCode: 'PXK-010',
          warehouseName: 'Kho Long Phú 1',
          materialCode: '',
          materialName: 'Mặt bích chỉ có trong danh mục',
          quantity: 2,
          weightKg: 20
        },
        // 5. Allowed with warning: completely unknown material name with blank code
        {
          issueCode: 'PXK-010',
          warehouseName: 'Kho Long Phú 1',
          materialCode: '',
          materialName: 'Vật tư chưa từng nhập kho',
          quantity: 1,
          weightKg: 10
        },
        // 6. Allowed with warning: duplicate warning on same unknown material name across another row
        {
          issueCode: 'PXK-011',
          warehouseName: 'Kho Long Phú 1',
          materialCode: '',
          materialName: 'Vật tư chưa từng nhập kho',
          quantity: 2,
          weightKg: 20
        },
        // 7. Allowed with warning: explicit code that does not exist in Kho Long Phú 1
        {
          issueCode: 'PXK-011',
          warehouseName: 'Kho Long Phú 1',
          materialCode: 'KHONG-TON-TAI',
          materialName: 'Vật tư lạ',
          quantity: 1,
          weightKg: 5
        },
        // 8. Valid: VT-PIPE-200 in Kho Long Phú 1 (stock 5 >= 2)
        {
          issueCode: 'PXK-011',
          warehouseName: 'Kho Long Phú 1',
          materialCode: 'VT-PIPE-200',
          materialName: 'Ống thép đúc DN200 SCH40',
          quantity: 2,
          weightKg: 1000
        },
        // 9. Allowed with warning: zero quantity and zero weight
        {
          issueCode: 'PXK-011',
          warehouseName: 'Kho Long Phú 1',
          materialCode: 'VT-PIPE-200',
          materialName: 'Ống thép đúc DN200 SCH40',
          quantity: 0,
          weightKg: 0
        }
      ],
      allWarehouses: warehouses,
      materials,
      stockRecords
    });

    assert.equal(summary.totalCount, 9);
    assert.equal(summary.validCount, 9);
    assert.equal(summary.errorRowCount, 0);
    assert.equal(summary.errorCodeCount, 0);
    assert.equal(summary.warningRowCount, 7);
    assert.equal(summary.negativeStockRowCount, 6);
    assert.equal(summary.zeroQtyRowCount, 1);
    // Distinct warning codes/names: VT-VAL-100, VT-ONLY-CAT, "vật tư chưa từng nhập kho", KHONG-TON-TAI, VT-PIPE-200 => 5
    assert.equal(summary.warningCodeCount, 5);

    assert.equal(summary.results[0].valid, true);
    assert.equal(summary.results[0].warningCode, undefined);
    assert.equal(summary.results[1].valid, true);
    assert.equal(summary.results[1].warningCode, 'INSUFFICIENT_STOCK');
    assert.equal(summary.results[1].availableStockAfter, -1);
    assert.equal(summary.results[2].valid, true);
    assert.equal(summary.results[2].warningCode, 'INSUFFICIENT_STOCK');
    assert.equal(summary.results[2].availableStockAfter, -4);
    assert.equal(summary.results[3].valid, true);
    assert.equal(summary.results[3].resolvedMaterialCode, 'VT-ONLY-CAT');
    assert.equal(summary.results[3].warningCode, 'NOT_IN_STOCK');
    assert.equal(summary.results[4].valid, true);
    assert.equal(summary.results[4].warningCode, 'MATERIAL_NOT_FOUND');
    assert.equal(summary.results[5].valid, true);
    assert.equal(summary.results[5].warningCode, 'MATERIAL_NOT_FOUND');
    assert.equal(summary.results[6].valid, true);
    assert.equal(summary.results[6].warningCode, 'NOT_IN_STOCK');
    assert.equal(summary.results[7].valid, true);
    assert.equal(summary.results[7].warningCode, undefined);
    assert.equal(summary.results[8].valid, true);
    assert.equal(summary.results[8].warningCode, 'ZERO_QUANTITY');
    assert.equal(summary.results[8].availableStockAfter, 3);
  });

  it('tracks stock per warehouse independently, blocks unauthorized warehouses and strictly negative input quantities', () => {
    const summary = validateOutboundExcelImport({
      rows: [
        // Kho Cát Lái has only 3 of VT-VAL-100 -> allowed with negative-stock warning (-2)
        {
          issueCode: 'PXK-CL-1',
          warehouseName: 'Kho Cát Lái',
          materialCode: '',
          materialName: 'Van cầu áp lực cao DN100',
          quantity: 5,
          weightKg: 500
        },
        // Kho Long Phú 1 is NOT authorized for this non-admin user -> hard error
        {
          issueCode: 'PXK-LP-1',
          warehouseName: 'Kho Long Phú 1',
          materialCode: 'VT-PIPE-200',
          materialName: 'Ống thép đúc DN200 SCH40',
          quantity: 1,
          weightKg: 500
        },
        // Strictly negative input quantity -> hard error
        {
          issueCode: 'PXK-CL-2',
          warehouseName: 'Kho Cát Lái',
          materialCode: 'VT-VAL-100',
          materialName: 'Van cầu áp lực cao DN100',
          quantity: -2,
          weightKg: 0
        }
      ],
      allWarehouses: warehouses,
      authorizedWarehouses: [warehouses[1]],
      isAdmin: false,
      defaultWarehouseId: 'auto',
      materials,
      stockRecords
    });

    assert.equal(summary.validCount, 1);
    assert.equal(summary.warningRowCount, 1);
    assert.equal(summary.errorRowCount, 2);
    assert.equal(summary.results[0].valid, true);
    assert.equal(summary.results[0].warningCode, 'INSUFFICIENT_STOCK');
    assert.equal(summary.results[0].availableStockBefore, 3);
    assert.equal(summary.results[0].availableStockAfter, -2);
    assert.equal(summary.results[1].valid, false);
    assert.equal(summary.results[1].errorCode, 'UNAUTHORIZED_WAREHOUSE');
    assert.equal(summary.results[2].valid, false);
    assert.equal(summary.results[2].errorCode, 'INVALID_QUANTITY');
  });

  it('parses real outbound Excel rows with blank materialCode and flags unknown items as warnings', async () => {
    const file = buildXlsxFile([
      ['Số phiếu (*)', 'Kho xuất (*)', 'Mã vật tư', 'Tên vật tư (*)', 'ĐVT', 'Số lượng (*)', 'Khối lượng (Kg)'],
      ['PX-2026-099', 'Kho Long Phú 1', '', 'Van cầu áp lực cao DN100', 'Bộ', 3, 300],
      ['PX-2026-099', 'Kho Long Phú 1', '', 'Vật tư không tồn tại', 'Cái', 2, 10]
    ]);

    const parsed = await parseOutboundExcel(file);
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.length, 2);

    const summary = validateOutboundExcelImport({
      rows: parsed.data,
      allWarehouses: warehouses,
      materials,
      stockRecords
    });

    assert.equal(summary.validCount, 2);
    assert.equal(summary.errorRowCount, 0);
    assert.equal(summary.warningRowCount, 1);
    assert.equal(summary.warningCodeCount, 1);
    assert.equal(summary.validRows[0].validation.resolvedMaterialCode, 'VT-VAL-100');
    assert.equal(summary.warningRows[0].validation.warningCode, 'MATERIAL_NOT_FOUND');
  });
});
