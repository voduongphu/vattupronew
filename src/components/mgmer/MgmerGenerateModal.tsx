import React, { useState, useEffect, useMemo } from 'react';
import {
  FilePlus2,
  Search,
  CheckCircle2,
  X,
  ClipboardList,
  Loader2
} from 'lucide-react';
import { ModalGuard, ModalCloseButton } from '../../context/ModalContext';
import { SmoothInput } from '../common/SmoothInput';
import { formatVoucherDateVi } from '../../services/excelService';
import { buildNormalizedSearchTerms, matchesSearchField } from '../../utils/additiveMerge';
import type { MgmerRecord } from '../../utils/mgmerGenerator';

export interface MgmerGenerateModalProps {
  isOpen: boolean;
  candidates: MgmerRecord[];
  onClose: () => void;
  onGenerate: (selectedRecords: MgmerRecord[]) => Promise<void> | void;
}

export const MgmerGenerateModal: React.FC<MgmerGenerateModalProps> = ({
  isOpen,
  candidates,
  onClose,
  onGenerate
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [systemFilter, setSystemFilter] = useState('all');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Reset modal filters and selection each time it opens
  useEffect(() => {
    if (!isOpen) return;
    setSearchTerm('');
    setSystemFilter('all');
    setSelectedKeys(new Set());
    setIsSubmitting(false);
  }, [isOpen]);

  // Prune any selected keys that are no longer in candidates
  useEffect(() => {
    if (!isOpen) return;
    setSelectedKeys((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(candidates.map((c) => c.pycGroupKey));
      let changed = false;
      const next = new Set<string>();
      prev.forEach((k) => {
        if (valid.has(k)) {
          next.add(k);
        } else {
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [isOpen, candidates]);

  const availableSystems = useMemo(() => {
    const set = new Set<string>();
    candidates.forEach((c) => {
      if (c.system) set.add(c.system);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [candidates]);

  const filteredCandidates = useMemo(() => {
    const terms = buildNormalizedSearchTerms(searchTerm);
    return candidates.filter((rec) => {
      if (systemFilter !== 'all' && rec.system !== systemFilter) return false;
      if (!terms) return true;
      return (
        matchesSearchField(rec.referencePyc, terms) ||
        matchesSearchField(rec.mgmerCode, terms) ||
        matchesSearchField(rec.system, terms) ||
        matchesSearchField(rec.warehouseName, terms) ||
        rec.sourceReceipts.some((sr) => matchesSearchField(sr.issueCode, terms))
      );
    });
  }, [candidates, searchTerm, systemFilter]);

  const allFilteredSelected =
    filteredCandidates.length > 0 &&
    filteredCandidates.every((c) => selectedKeys.has(c.pycGroupKey));

  const someFilteredSelected =
    filteredCandidates.some((c) => selectedKeys.has(c.pycGroupKey)) && !allFilteredSelected;

  const toggleRow = (pycGroupKey: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(pycGroupKey)) {
        next.delete(pycGroupKey);
      } else {
        next.add(pycGroupKey);
      }
      return next;
    });
  };

  const toggleSelectAllFiltered = () => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        filteredCandidates.forEach((c) => next.delete(c.pycGroupKey));
      } else {
        filteredCandidates.forEach((c) => next.add(c.pycGroupKey));
      }
      return next;
    });
  };

  const handleConfirmGenerate = async () => {
    if (selectedKeys.size === 0 || isSubmitting) return;
    const chosen = candidates.filter((c) => selectedKeys.has(c.pycGroupKey));
    if (chosen.length === 0) return;

    setIsSubmitting(true);
    try {
      await onGenerate(chosen);
      onClose();
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 overscroll-contain">
      <ModalGuard
        title="Tạo phiếu MGMER tự động"
        hasUnsavedChanges={selectedKeys.size > 0}
        onClose={onClose}
      />
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-5xl max-h-[90dvh] flex flex-col overflow-hidden animate-in zoom-in-95">
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-slate-100 bg-slate-50 flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-blue-600 text-white flex items-center justify-center shrink-0 shadow-xs">
              <FilePlus2 className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-extrabold text-slate-900 tracking-tight">
                Tạo phiếu MGMER tự động
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Chọn các Số PYC tham chiếu cần tạo biên bản MGMER từ dữ liệu xuất kho Long Phú 1.
              </p>
            </div>
          </div>
          <ModalCloseButton onClick={onClose} />
        </div>

        {/* Search & Filter Controls */}
        <div className="p-3.5 sm:p-4 border-b border-slate-100 bg-white grid grid-cols-1 sm:grid-cols-12 gap-2.5">
          <div className="sm:col-span-8 relative">
            <SmoothInput
              type="text"
              data-quick-search="modal"
              value={searchTerm}
              onValueChange={setSearchTerm}
              placeholder="Tìm Số PYC tham chiếu, Số MGMER dự kiến, Phiếu xuất nguồn..."
              className="w-full pl-9 pr-8 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
            />
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-600 p-0.5"
                aria-label="Xóa từ khóa tìm kiếm"
                title="Xóa từ khóa"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="sm:col-span-4">
            <select
              value={systemFilter}
              onChange={(e) => setSystemFilter(e.target.value)}
              aria-label="Lọc theo Hạng mục / System"
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-700 focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
            >
              <option value="all">Tất cả Hạng mục ({candidates.length})</option>
              {availableSystems.map((sys) => (
                <option key={sys} value={sys}>
                  {sys}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Candidate PYC Table */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
          {candidates.length === 0 ? (
            <div className="p-10 text-center space-y-2">
              <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto" />
              <div className="font-bold text-slate-800 text-sm">
                Không còn Số PYC nào chưa tạo phiếu MGMER
              </div>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Tất cả các Số PYC đủ điều kiện từ Kho Dự án Long Phú 1 (từ 01/01/2026) đều đã được
                tạo phiếu MGMER hoặc chưa có phiếu xuất kho mới.
              </p>
            </div>
          ) : filteredCandidates.length === 0 ? (
            <div className="p-10 text-center space-y-2">
              <ClipboardList className="w-9 h-9 text-slate-300 mx-auto" />
              <div className="font-bold text-slate-700 text-sm">
                Không tìm thấy Số PYC phù hợp từ khóa
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[780px] text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold sticky top-0 z-10">
                  <tr>
                    <th className="p-3 w-11 text-center">
                      <input
                        type="checkbox"
                        checked={allFilteredSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = someFilteredSelected;
                        }}
                        onChange={toggleSelectAllFiltered}
                        aria-label="Chọn tất cả Số PYC đang hiển thị"
                        className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                      />
                    </th>
                    <th className="p-3">Số PYC Tham Chiếu</th>
                    <th className="p-3">Số Phiếu MGMER Dự Kiến</th>
                    <th className="p-3">Ngày Lập</th>
                    <th className="p-3">Hạng Mục</th>
                    <th className="p-3">Phiếu Xuất Nguồn</th>
                    <th className="p-3 text-center">Dòng VT</th>
                    <th className="p-3 text-right">Tổng SL</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredCandidates.map((rec) => {
                    const isChecked = selectedKeys.has(rec.pycGroupKey);
                    return (
                      <tr
                        key={rec.pycGroupKey}
                        onClick={() => toggleRow(rec.pycGroupKey)}
                        className={`transition-colors cursor-pointer ${
                          isChecked ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                        }`}
                      >
                        <td
                          className="p-3 text-center"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleRow(rec.pycGroupKey)}
                            aria-label={`Chọn Số PYC ${rec.referencePyc}`}
                            className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                          />
                        </td>
                        <td
                          className="p-3 font-mono font-bold text-blue-700"
                          data-user-content="true"
                        >
                          {rec.referencePyc}
                        </td>
                        <td
                          className="p-3 font-mono font-semibold text-rose-700"
                          data-user-content="true"
                        >
                          {rec.mgmerCode}
                        </td>
                        <td className="p-3 font-mono text-slate-700 whitespace-nowrap">
                          {formatVoucherDateVi(rec.date)}
                        </td>
                        <td className="p-3 font-semibold text-slate-800" data-user-content="true">
                          {rec.system || '-'}
                        </td>
                        <td className="p-3">
                          <div className="flex flex-wrap gap-1">
                            {rec.sourceReceipts.slice(0, 2).map((sr) => (
                              <span
                                key={sr.id}
                                data-user-content="true"
                                className="inline-block px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-mono text-[11px]"
                              >
                                {sr.issueCode}
                              </span>
                            ))}
                            {rec.sourceReceipts.length > 2 && (
                              <span className="text-[11px] text-slate-500 font-medium">
                                +{rec.sourceReceipts.length - 2}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="p-3 text-center font-mono font-semibold text-slate-700">
                          {rec.items.length.toLocaleString('vi-VN')}
                        </td>
                        <td className="p-3 text-right font-mono font-bold text-slate-900 tabular-nums">
                          {rec.totalQuantity.toLocaleString('en-US', {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2
                          })}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="text-xs text-slate-600">
            {selectedKeys.size > 0 ? (
              <span>
                Đã chọn <strong className="text-blue-700 font-mono">{selectedKeys.size}</strong> /{' '}
                <span className="font-mono">{candidates.length}</span> Số PYC khả dụng
              </span>
            ) : (
              <span>
                Có <strong className="text-slate-900 font-mono">{candidates.length}</strong> Số PYC
                sẵn sàng tạo phiếu MGMER
              </span>
            )}
          </div>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold transition"
            >
              Hủy
            </button>
            <button
              type="button"
              onClick={handleConfirmGenerate}
              disabled={selectedKeys.size === 0 || isSubmitting}
              className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold shadow-xs transition"
            >
              {isSubmitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <FilePlus2 className="w-4 h-4" />
              )}
              <span>
                {selectedKeys.size > 0
                  ? `Tạo ${selectedKeys.size} phiếu MGMER`
                  : 'Tạo phiếu MGMER'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
