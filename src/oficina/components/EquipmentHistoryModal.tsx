import React, { useMemo } from 'react';
import {
  ServiceOrder,
  isOrderCompleted,
  getOrderOpenDays,
  parseBrDateToDate,
} from '../types';
import {
  X,
  History,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Wrench,
  Package,
  Edit2,
} from 'lucide-react';

interface EquipmentHistoryModalProps {
  isOpen: boolean;
  onClose: () => void;
  rg: string;
  orders: ServiceOrder[];
  warrantyAlertDays: number;
  currentOrderId?: string;
  onSelectOrder?: (order: ServiceOrder) => void;
}

export const EquipmentHistoryModal: React.FC<EquipmentHistoryModalProps> = ({
  isOpen,
  onClose,
  rg,
  orders,
  warrantyAlertDays,
  currentOrderId,
  onSelectOrder,
}) => {
  const cleanRg = (rg || '').trim().toUpperCase();

  const matchingOrders = useMemo(() => {
    if (!cleanRg) return [];
    return orders
      .filter(o => (o.rg || '').trim().toUpperCase() === cleanRg)
      .sort((a, b) => {
        const da = parseBrDateToDate(a.dataFinalizacao || a.dataAvaliacao || '')?.getTime() || 0;
        const db = parseBrDateToDate(b.dataFinalizacao || b.dataAvaliacao || '')?.getTime() || 0;
        return db - da;
      });
  }, [orders, cleanRg]);

  const warrantyHit = useMemo(() => {
    const others = matchingOrders.filter(o => o.id !== currentOrderId);
    for (const prev of others) {
      const refDate = prev.dataFinalizacao || prev.dataAvaliacao;
      const days = getOrderOpenDays(refDate);
      if (days !== null && days <= warrantyAlertDays) {
        return { order: prev, days };
      }
    }
    return null;
  }, [matchingOrders, currentOrderId, warrantyAlertDays]);

  if (!isOpen || !cleanRg) return null;

  const latestEquip = matchingOrders[0];

  return (
    <div className="no-print fixed inset-0 bg-slate-900/65 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden">
        <div className="bg-[#17324f] text-white px-5 sm:px-6 py-4 flex items-center justify-between gap-3">
          <div className="flex items-center space-x-3 min-w-0">
            <div className="w-10 h-10 bg-amber-500 rounded-xl flex items-center justify-center shadow shrink-0">
              <History className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <h3 className="text-base sm:text-lg font-bold truncate">
                Prontuário do Equipamento — RG {cleanRg}
              </h3>
              <p className="text-xs text-amber-200 truncate">
                {latestEquip
                  ? `${latestEquip.marca || '-'} ${latestEquip.modelo || ''} • ${matchingOrders.length} passagem(ns) na oficina`
                  : `${matchingOrders.length} registro(s) encontrado(s)`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-300 hover:text-white p-1.5 rounded-lg hover:bg-white/10 transition"
          >
            <X className="w-6 h-6" />
          </button>
        </div>

        <div className="p-4 sm:p-6 overflow-y-auto space-y-4 flex-1 text-slate-700">
          {warrantyHit && (
            <div className="bg-amber-50 border border-amber-300 text-amber-900 rounded-xl p-3.5 flex items-start space-x-3">
              <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
              <div className="text-xs leading-relaxed">
                <p className="font-extrabold uppercase text-amber-800">
                  Alerta de Reincidência / Garantia (últimos {warrantyAlertDays} dias)
                </p>
                <p className="mt-0.5">
                  Este RG passou pela oficina há <strong>{warrantyHit.days} dia(s)</strong> na OS{' '}
                  <strong className="font-mono">{warrantyHit.order.osOrcamento || '-'}</strong>
                  {warrantyHit.order.parecerTecnico
                    ? ` (${warrantyHit.order.parecerTecnico})`
                    : ''}
                  .
                </p>
              </div>
            </div>
          )}

          {matchingOrders.length === 0 ? (
            <div className="text-center py-10 text-slate-400 text-sm font-medium">
              Nenhuma passagem registrada para o RG {cleanRg}.
            </div>
          ) : (
            <div className="space-y-3">
              {matchingOrders.map(item => {
                const done = isOrderCompleted(item);
                const isCurrent = item.id === currentOrderId;
                return (
                  <div
                    key={item.id}
                    className={`rounded-xl border p-4 space-y-2.5 ${
                      isCurrent
                        ? 'bg-amber-50/50 border-amber-300 ring-1 ring-amber-300'
                        : done
                        ? 'bg-emerald-50/40 border-emerald-200'
                        : 'bg-slate-50 border-slate-200'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-black text-sm text-amber-800 bg-amber-100 px-2.5 py-0.5 rounded-md">
                          OS {item.osOrcamento || '-'}
                        </span>
                        {item.osReprocesso && (
                          <span className="font-mono font-bold text-xs text-indigo-800 bg-indigo-100 px-2 py-0.5 rounded-md">
                            Reproc: {item.osReprocesso}
                          </span>
                        )}
                        <span className="text-xs font-bold text-slate-600">
                          {item.cdd || '-'}
                        </span>
                        {isCurrent && (
                          <span className="text-[10px] font-black uppercase bg-[#17324f] text-white px-2 py-0.5 rounded">
                            OS Atual
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <span
                          className={`inline-flex items-center space-x-1 text-[11px] font-bold px-2.5 py-0.5 rounded-md ${
                            done
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-sky-100 text-sky-800'
                          }`}
                        >
                          {done ? (
                            <CheckCircle2 className="w-3.5 h-3.5" />
                          ) : (
                            <Clock className="w-3.5 h-3.5" />
                          )}
                          <span>{item.situacaoAtual || item.statusOS || 'EM ABERTO'}</span>
                        </span>

                        {onSelectOrder && !isCurrent && (
                          <button
                            type="button"
                            onClick={() => {
                              onSelectOrder(item);
                              onClose();
                            }}
                            className="inline-flex items-center space-x-1 text-xs font-bold px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:bg-amber-500 hover:text-white text-slate-700 transition"
                          >
                            <Edit2 className="w-3 h-3" />
                            <span>Abrir</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                      <div>
                        <span className="block text-[10px] font-bold text-slate-400 uppercase">
                          Data Avaliação
                        </span>
                        <span className="font-semibold text-slate-800">
                          {item.dataAvaliacao || '-'}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] font-bold text-slate-400 uppercase">
                          Finalização
                        </span>
                        <span className="font-semibold text-emerald-700">
                          {item.dataFinalizacao || (done ? 'Concluído' : 'Em aberto')}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] font-bold text-slate-400 uppercase">
                          Status OS
                        </span>
                        <span className="font-semibold text-slate-800">{item.statusOS || '-'}</span>
                      </div>
                      <div>
                        <span className="block text-[10px] font-bold text-slate-400 uppercase">
                          Técnico
                        </span>
                        <span className="font-semibold text-slate-800">
                          {item.tecnicoResponsavel || '-'}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs pt-1 border-t border-slate-200/70">
                      <span className="inline-flex items-center space-x-1 font-bold text-slate-700">
                        <Wrench className="w-3.5 h-3.5 text-amber-600" />
                        <span>Parecer: {item.parecerTecnico || '-'}</span>
                      </span>
                      {item.resumoPecas && (
                        <span className="inline-flex items-center space-x-1 text-slate-600">
                          <Package className="w-3.5 h-3.5 text-indigo-600" />
                          <span>Peças: {item.resumoPecas}</span>
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="px-6 py-3.5 bg-slate-50 border-t border-slate-100 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 bg-[#17324f] hover:bg-slate-800 text-white rounded-xl text-sm font-bold"
          >
            Fechar Prontuário
          </button>
        </div>
      </div>
    </div>
  );
};
