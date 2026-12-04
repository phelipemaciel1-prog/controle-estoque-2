import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BrowserMultiFormatReader, type IScannerControls } from '@zxing/browser';
import { createWorker } from 'tesseract.js';
import {
  Camera,
  CheckCircle2,
  ClipboardCheck,
  Flashlight,
  PauseCircle,
  PlayCircle,
  Plus,
  QrCode,
  ShieldCheck,
  Sparkles,
  StopCircle,
  X,
  Zap,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { AuthUser, CatalogItem, InventoryScan, InventorySession } from '../types';

interface InventoryViewProps {
  user: AuthUser;
  catalogs: CatalogItem[];
  syncTrigger: number;
  onOpenEquipment: (rg: string) => void;
}

interface InventoryDetailData {
  inventory: InventorySession;
  stats: {
    expected: number;
    found: number;
    missing: number;
    unregistered: number;
    duplicates: number;
  };
  scans: InventoryScan[];
  missingEquipments: Array<{
    rg: string;
    cdd: string;
    logomarca: string;
    modelo: string;
    etiqueta: string;
    status: string;
  }>;
  foundEquipments: Array<{
    rg: string;
    cdd: string;
    logomarca: string;
    modelo: string;
    etiqueta: string;
    status: string;
  }>;
  unregisteredScans: InventoryScan[];
}

export const InventoryView: React.FC<InventoryViewProps> = ({
  user,
  catalogs,
  syncTrigger,
  onOpenEquipment,
}) => {
  const [sessions, setSessions] = useState<InventorySession[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<InventoryDetailData | null>(null);
  const [detailTab, setDetailTab] = useState<'faltantes' | 'encontrados' | 'nao_cadastrados'>('faltantes');
  const [scanCode, setScanCode] = useState('');
  const [scanFeedback, setScanFeedback] = useState('');
  const [scanError, setScanError] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [newInv, setNewInv] = useState({
    title: '',
    inventory_type: 'SEMANAL',
    cdd_filter: 'TODOS',
    responsible_name: user.full_name,
    notes: '',
  });

  // Camera scanner modal state for inventory
  const [cameraActive, setCameraActive] = useState(false);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [flashMode, setFlashMode] = useState<'OFF' | 'TORCH' | 'AUTO'>('OFF');
  const [torchActive, setTorchActive] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const readerRef = useRef<BrowserMultiFormatReader | null>(null);
  const controlsRef = useRef<IScannerControls | null>(null);
  const autoFlashTimerRef = useRef<number | null>(null);

  const canRun = user.role === 'ADMINISTRADOR' || user.permissions.includes('run_inventory');
  const canApprove = user.role === 'ADMINISTRADOR' || user.permissions.includes('approve_inventory');
  const cddList = catalogs.filter((c) => c.catalog_type === 'CDD');

  const loadSessions = useCallback(async () => {
    const res = await apiFetch<{ inventories: InventorySession[] }>('/api/inventories');
    setSessions(res.inventories);
    if (!selectedId && res.inventories.length > 0) {
      setSelectedId(res.inventories[0].id);
    }
  }, [selectedId]);

  const loadDetail = useCallback(async () => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    const res = await apiFetch<InventoryDetailData>(`/api/inventories/${selectedId}`);
    setDetail(res);
  }, [selectedId]);

  useEffect(() => {
    loadSessions();
  }, [loadSessions, syncTrigger]);

  useEffect(() => {
    loadDetail();
  }, [loadDetail, syncTrigger]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await apiFetch<{ id: number }>('/api/inventories', {
      method: 'POST',
      body: JSON.stringify(newInv),
    });
    setCreateOpen(false);
    setNewInv({
      title: '',
      inventory_type: 'SEMANAL',
      cdd_filter: 'TODOS',
      responsible_name: user.full_name,
      notes: '',
    });
    setSelectedId(res.id);
    await loadSessions();
  };

  const handleStatusChange = async (status: 'ABERTO' | 'PAUSADO' | 'EM_CONFERENCIA' | 'CONCLUIDO') => {
    if (!selectedId) return;
    await apiFetch(`/api/inventories/${selectedId}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status }),
    });
    await loadSessions();
    await loadDetail();
  };

  const handleQuickScan = async (codeVal: string, method: 'CODIGO_BARRAS' | 'OCR' | 'MANUAL' = 'MANUAL') => {
    if (!selectedId || !codeVal.trim()) return;
    setScanError('');
    setScanFeedback('');
    try {
      const res = await apiFetch<{ rg: string; scanStatus: string }>(`/api/inventories/${selectedId}/scan`, {
        method: 'POST',
        body: JSON.stringify({ rg: codeVal.trim(), read_method: method }),
      });
      setScanFeedback(`RG ${res.rg} registrado (${res.scanStatus}) via ${method}.`);
      setScanCode('');
      await loadSessions();
      await loadDetail();
    } catch (err) {
      setScanError(err instanceof Error ? err.message : 'Erro ao bipar.');
    }
  };

  const applyTorch = useCallback(async (enabled: boolean): Promise<boolean> => {
    try {
      if (controlsRef.current?.switchTorch) {
        await controlsRef.current.switchTorch(enabled);
        setTorchActive(enabled);
        return true;
      }
      const stream = videoRef.current?.srcObject as MediaStream | null;
      const track = stream?.getVideoTracks?.()[0];
      if (!track) return false;
      const caps = track.getCapabilities?.() as (MediaTrackCapabilities & { torch?: boolean }) | undefined;
      if (caps?.torch) {
        await track.applyConstraints({
          advanced: [{ torch: enabled } as MediaTrackConstraintSet & { torch?: boolean }],
        });
        setTorchActive(enabled);
        return true;
      }
    } catch {
      // ignore unsupported torch
    }
    return false;
  }, []);

  const isCameraFrameDark = useCallback((): boolean => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return false;
    const probe = document.createElement('canvas');
    probe.width = 32;
    probe.height = 32;
    const ctx = probe.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(video, 0, 0, 32, 32);
    const { data } = ctx.getImageData(0, 0, 32, 32);
    let totalLuma = 0;
    for (let i = 0; i < data.length; i += 4) {
      totalLuma += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    return totalLuma / (data.length / 4) < 85;
  }, []);

  const handleFlashModeChange = async (nextMode: 'OFF' | 'TORCH' | 'AUTO') => {
    setFlashMode(nextMode);
    if (autoFlashTimerRef.current) {
      window.clearTimeout(autoFlashTimerRef.current);
      autoFlashTimerRef.current = null;
    }
    if (!cameraActive) return;

    if (nextMode === 'OFF') {
      await applyTorch(false);
    } else if (nextMode === 'TORCH') {
      const ok = await applyTorch(true);
      if (!ok) {
        setScanError('Lanterna/flash não disponível nesta câmera ou navegador (use Chrome/Edge no celular).');
      }
    } else {
      const dark = isCameraFrameDark();
      const ok = await applyTorch(dark);
      if (dark && !ok) {
        setScanError('Flash automático indisponível nesta câmera ou navegador.');
      }
    }
  };

  const startInventoryCamera = async () => {
    setScanError('');
    setScanFeedback('');
    try {
      const reader = new BrowserMultiFormatReader();
      readerRef.current = reader;
      setCameraActive(true);

      const controls = await reader.decodeFromConstraints(
        { video: { facingMode: { ideal: 'environment' } } },
        videoRef.current!,
        (result) => {
          if (result) {
            const text = result.getText().trim();
            if (text) {
              setScanCode(text);
              handleQuickScan(text, 'CODIGO_BARRAS');
            }
          }
        }
      );
      controlsRef.current = controls;

      if (flashMode === 'TORCH') {
        await applyTorch(true);
      } else if (flashMode === 'AUTO') {
        autoFlashTimerRef.current = window.setTimeout(async () => {
          if (isCameraFrameDark()) {
            await applyTorch(true);
          }
        }, 650);
      }
    } catch (err) {
      setCameraActive(false);
      setScanError(err instanceof Error ? err.message : 'Não foi possível iniciar a câmera.');
    }
  };

  const stopInventoryCamera = useCallback(() => {
    if (autoFlashTimerRef.current) {
      window.clearTimeout(autoFlashTimerRef.current);
      autoFlashTimerRef.current = null;
    }
    try {
      controlsRef.current?.switchTorch?.(false).catch(() => {});
      controlsRef.current?.stop();
    } catch {
      // ignore
    }
    if (videoRef.current?.srcObject) {
      const stream = videoRef.current.srcObject as MediaStream;
      stream.getTracks().forEach((t) => t.stop());
      videoRef.current.srcObject = null;
    }
    controlsRef.current = null;
    readerRef.current = null;
    setTorchActive(false);
    setCameraActive(false);
  }, []);

  useEffect(() => {
    return () => stopInventoryCamera();
  }, [stopInventoryCamera]);

  const captureInventoryOcr = async () => {
    if (!videoRef.current || !canvasRef.current || !selectedId) return;
    setOcrBusy(true);
    setScanError('');
    setScanFeedback('Executando OCR na placa...');
    try {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      canvas.width = video.videoWidth || 1280;
      canvas.height = video.videoHeight || 720;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas indisponível.');
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      const worker = await createWorker('eng');
      const { data } = await worker.recognize(canvas);
      await worker.terminate();

      const rawText = data.text || '';
      const rgMatch =
        rawText.match(/\b\d{10,15}-\d\b/) ||
        rawText.match(/\b[A-Z0-9-]{7,18}\b/i);
      const extracted = (rgMatch ? rgMatch[0] : rawText.replace(/\s+/g, ' ').trim()).trim();

      if (!extracted) {
        setScanError('Nenhum texto legível encontrado pelo OCR.');
        setScanFeedback('');
      } else {
        setScanCode(extracted);
        handleQuickScan(extracted, 'OCR');
      }
    } catch (err) {
      setScanError(err instanceof Error ? err.message : 'Falha no reconhecimento OCR.');
    } finally {
      setOcrBusy(false);
    }
  };

  const handleApplyConference = async () => {
    if (!selectedId) return;
    await apiFetch(`/api/inventories/${selectedId}/apply-conference`, {
      method: 'POST',
      body: JSON.stringify({
        registerUnregistered: true,
        markMissingAsInvestigate: true,
      }),
    });
    await loadSessions();
    await loadDetail();
  };

  return (
    <div className="space-y-4">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display font-semibold text-base flex items-center gap-2">
            <ClipboardCheck className="w-5 h-5 text-blue-600" />
            Módulo de Inventário (Semanal e Trimestral)
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Contagem física simultânea entre computador e celulares via Wi-Fi com proteção contra leitura duplicada e etapa de conferência.
          </p>
        </div>
        {canRun && (
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-lg"
            style={{ backgroundColor: 'var(--tec-button-bg)' }}
          >
            <Plus className="w-4 h-4" />
            Novo Inventário
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Session list */}
        <div className="lg:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2.5">
          <div className="font-display font-semibold text-sm mb-2">Sessões de Inventário</div>
          {sessions.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-500">Nenhum inventário criado ainda.</div>
          ) : (
            sessions.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setSelectedId(s.id)}
                className={`w-full text-left p-3 rounded-lg border transition-colors ${
                  s.id === selectedId
                    ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/30'
                    : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/40'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-bold">{s.code}</span>
                  <span className="text-[11px] font-medium text-blue-700 dark:text-blue-300">{s.status}</span>
                </div>
                <div className="text-xs font-medium mt-1">{s.title}</div>
                <div className="text-[11px] text-slate-500 mt-1 tabular-nums">
                  {s.inventory_type} · {s.cdd_filter} · {s.found_count ?? 0}/{s.expected_count} bipados
                </div>
              </button>
            ))
          )}
        </div>

        {/* Active session detail */}
        <div className="lg:col-span-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4">
          {!detail ? (
            <div className="py-16 text-center text-sm text-slate-500">
              Selecione ou crie um inventário para acompanhar a contagem em tempo real.
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
                <div>
                  <div className="font-display font-semibold text-base">
                    {detail.inventory.title} <span className="font-mono text-xs text-slate-500">({detail.inventory.code})</span>
                  </div>
                  <div className="text-xs text-slate-500">
                    Responsável: {detail.inventory.responsible_name} · Filtro CDD: {detail.inventory.cdd_filter}
                  </div>
                </div>
                {canRun && detail.inventory.status !== 'CONCLUIDO' && (
                  <div className="flex flex-wrap gap-2">
                    {detail.inventory.status === 'ABERTO' ? (
                      <button
                        type="button"
                        onClick={() => handleStatusChange('PAUSADO')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs rounded-lg border border-amber-300 text-amber-700 dark:text-amber-300"
                      >
                        <PauseCircle className="w-3.5 h-3.5" />
                        Pausar
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleStatusChange('ABERTO')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs rounded-lg border border-emerald-300 text-emerald-700 dark:text-emerald-300"
                      >
                        <PlayCircle className="w-3.5 h-3.5" />
                        Retomar
                      </button>
                    )}
                    {canApprove && (
                      <button
                        type="button"
                        onClick={handleApplyConference}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white rounded-lg bg-emerald-600 hover:bg-emerald-700"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" />
                        Concluir Conferência
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-center">
                <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-800">
                  <div className="text-[11px] text-slate-500">Previstos</div>
                  <div className="text-xl font-bold tabular-nums">{detail.stats.expected}</div>
                </div>
                <div className="p-3 rounded-lg bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900">
                  <div className="text-[11px] text-emerald-700 dark:text-emerald-300">Encontrados</div>
                  <div className="text-xl font-bold tabular-nums text-emerald-700 dark:text-emerald-300">
                    {detail.stats.found}
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900">
                  <div className="text-[11px] text-amber-700 dark:text-amber-300">Pendentes / Ausentes</div>
                  <div className="text-xl font-bold tabular-nums text-amber-700 dark:text-amber-300">
                    {detail.stats.missing}
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900">
                  <div className="text-[11px] text-blue-700 dark:text-blue-300">Não Cadastrados</div>
                  <div className="text-xl font-bold tabular-nums text-blue-700 dark:text-blue-300">
                    {detail.stats.unregistered}
                  </div>
                </div>
              </div>

              {canRun && detail.inventory.status === 'ABERTO' && (
                <div className="space-y-3">
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={startInventoryCamera}
                      className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white rounded-lg"
                      style={{ backgroundColor: 'var(--tec-button-bg)' }}
                    >
                      <Camera className="w-4 h-4" />
                      Abrir Câmera para Bipar / OCR
                    </button>
                  </div>

                  {cameraActive && (
                    <div className="p-3 rounded-xl bg-slate-900 border border-slate-700 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-white">
                        <span>
                          Câmera ativa para leitura contínua...
                          {torchActive && (
                            <span className="ml-2 text-amber-400 font-medium">Flash ligado</span>
                          )}
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleFlashModeChange(flashMode === 'TORCH' ? 'OFF' : 'TORCH')}
                            className={`px-2.5 py-1 rounded font-medium inline-flex items-center gap-1 ${
                              flashMode === 'TORCH'
                                ? 'bg-amber-500 text-slate-950'
                                : 'bg-slate-700 text-white hover:bg-slate-600'
                            }`}
                          >
                            <Flashlight className="w-3.5 h-3.5" />
                            Tocha
                          </button>
                          <button
                            type="button"
                            onClick={() => handleFlashModeChange(flashMode === 'AUTO' ? 'OFF' : 'AUTO')}
                            className={`px-2.5 py-1 rounded font-medium inline-flex items-center gap-1 ${
                              flashMode === 'AUTO'
                                ? 'bg-sky-500 text-slate-950'
                                : 'bg-slate-700 text-white hover:bg-slate-600'
                            }`}
                          >
                            <Zap className="w-3.5 h-3.5" />
                            Auto
                          </button>
                          <button
                            type="button"
                            onClick={captureInventoryOcr}
                            disabled={ocrBusy}
                            className="px-3 py-1 bg-emerald-600 rounded text-white font-medium hover:bg-emerald-700 disabled:opacity-50"
                          >
                            <Sparkles className="w-3.5 h-3.5 inline mr-1" />
                            {ocrBusy ? 'Lendo...' : 'Capturar OCR'}
                          </button>
                          <button
                            type="button"
                            onClick={stopInventoryCamera}
                            className="px-3 py-1 bg-slate-700 rounded text-white hover:bg-slate-600"
                          >
                            <StopCircle className="w-3.5 h-3.5 inline mr-1" />
                            Fechar
                          </button>
                        </div>
                      </div>
                      <div className="relative rounded-lg overflow-hidden bg-black">
                        <video ref={videoRef} className="w-full max-h-60 object-cover" muted playsInline />
                        <canvas ref={canvasRef} className="hidden" />
                      </div>
                    </div>
                  )}

                  <form onSubmit={(e) => { e.preventDefault(); handleQuickScan(scanCode, 'MANUAL'); }} className="flex gap-2">
                    <div className="relative flex-1">
                      <QrCode className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        value={scanCode}
                        onChange={(e) => setScanCode(e.target.value)}
                        placeholder="Bipe ou digite o RG / Etiqueta para confirmar neste inventário..."
                        className="w-full pl-9 pr-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono"
                      />
                    </div>
                    <button
                      type="submit"
                      className="px-4 py-2 text-xs font-medium text-white rounded-lg shrink-0"
                      style={{ backgroundColor: 'var(--tec-button-bg)' }}
                    >
                      Registrar Leitura
                    </button>
                  </form>
                </div>
              )}

              {scanFeedback && (
                <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4" />
                  {scanFeedback}
                </div>
              )}
              {scanError && (
                <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 text-xs text-red-700 dark:text-red-300">
                  {scanError}
                </div>
              )}

              <div className="flex gap-2 border-b border-slate-200 dark:border-slate-800 text-xs font-medium">
                <button
                  type="button"
                  onClick={() => setDetailTab('faltantes')}
                  className={`px-3 py-2 border-b-2 ${
                    detailTab === 'faltantes' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500'
                  }`}
                >
                  Pendentes ({detail.missingEquipments.length})
                </button>
                <button
                  type="button"
                  onClick={() => setDetailTab('encontrados')}
                  className={`px-3 py-2 border-b-2 ${
                    detailTab === 'encontrados' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500'
                  }`}
                >
                  Encontrados ({detail.foundEquipments.length})
                </button>
                <button
                  type="button"
                  onClick={() => setDetailTab('nao_cadastrados')}
                  className={`px-3 py-2 border-b-2 ${
                    detailTab === 'nao_cadastrados'
                      ? 'border-blue-600 text-blue-600'
                      : 'border-transparent text-slate-500'
                  }`}
                >
                  Não Cadastrados ({detail.unregisteredScans.length})
                </button>
              </div>

              <div className="max-h-80 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {detailTab === 'faltantes' &&
                  detail.missingEquipments.slice(0, 150).map((eq) => (
                    <div key={eq.rg} className="py-2 flex items-center justify-between gap-2">
                      <div>
                        <button
                          type="button"
                          onClick={() => onOpenEquipment(eq.rg)}
                          className="font-mono font-semibold text-blue-600 hover:underline"
                        >
                          {eq.rg}
                        </button>{' '}
                        · {eq.cdd} · {eq.logomarca} · {eq.modelo}
                      </div>
                      <span className="text-slate-500">{eq.status}</span>
                    </div>
                  ))}
                {detailTab === 'encontrados' &&
                  detail.foundEquipments.map((eq) => (
                    <div key={eq.rg} className="py-2 flex items-center justify-between gap-2">
                      <div>
                        <button
                          type="button"
                          onClick={() => onOpenEquipment(eq.rg)}
                          className="font-mono font-semibold text-emerald-600 hover:underline"
                        >
                          {eq.rg}
                        </button>{' '}
                        · {eq.cdd} · {eq.logomarca} · {eq.modelo}
                      </div>
                      <span className="text-emerald-600 font-medium">Confirmado</span>
                    </div>
                  ))}
                {detailTab === 'nao_cadastrados' &&
                  detail.unregisteredScans.map((s) => (
                    <div key={s.id} className="py-2 flex items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-blue-700">{s.rg}</span>
                      <span className="text-slate-500">
                        Lido por {s.scanned_by} ({s.read_method}) em {new Date(s.scanned_at).toLocaleString('pt-BR')}
                      </span>
                    </div>
                  ))}
              </div>
            </>
          )}
        </div>
      </div>

      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleCreate}
            className="w-full max-w-md bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display font-semibold text-base">Abrir Novo Inventário</h3>
              <button type="button" onClick={() => setCreateOpen(false)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3 text-sm">
              <div>
                <label className="block text-xs font-medium mb-1">Título *</label>
                <input
                  required
                  value={newInv.title}
                  onChange={(e) => setNewInv((p) => ({ ...p, title: e.target.value }))}
                  placeholder="Ex: Inventário Semanal CDD Gama"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium mb-1">Tipo</label>
                  <select
                    value={newInv.inventory_type}
                    onChange={(e) => setNewInv((p) => ({ ...p, inventory_type: e.target.value }))}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                  >
                    <option value="SEMANAL">Semanal</option>
                    <option value="TRIMESTRAL">Trimestral</option>
                    <option value="ESPECIAL">Especial</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">CDD</label>
                  <select
                    value={newInv.cdd_filter}
                    onChange={(e) => setNewInv((p) => ({ ...p, cdd_filter: e.target.value }))}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                  >
                    <option value="TODOS">Todos os CDDs</option>
                    {cddList.map((c) => (
                      <option key={c.id} value={c.name}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Responsável</label>
                <input
                  required
                  value={newInv.responsible_name}
                  onChange={(e) => setNewInv((p) => ({ ...p, responsible_name: e.target.value }))}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="px-4 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-sm font-medium text-white rounded-lg"
                style={{ backgroundColor: 'var(--tec-button-bg)' }}
              >
                Iniciar Inventário
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
