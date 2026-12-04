import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BrowserMultiFormatReader, type IScannerControls } from '@zxing/browser';
import {
  AlertCircle,
  Camera,
  CheckCircle2,
  Eye,
  Flashlight,
  ScanBarcode,
  Search,
  Sparkles,
  StopCircle,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { createWorker } from 'tesseract.js';
import { apiFetch } from '../lib/api';
import {
  applyCameraZoomConstraint,
  captureZoomedOcrCanvas,
  extractRgFocusedText,
  inspectCameraZoomSupport,
  type ZoomRange,
} from '../lib/ocrRg';
import type { Equipment, InventorySession } from '../types';

interface ScannerOcrViewProps {
  syncTrigger: number;
  onOpenEquipment: (rg: string) => void;
}

export const ScannerOcrView: React.FC<ScannerOcrViewProps> = ({ syncTrigger, onOpenEquipment }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const readerRef = useRef<BrowserMultiFormatReader | null>(null);
  const controlsRef = useRef<IScannerControls | null>(null);
  const autoFlashTimerRef = useRef<number | null>(null);

  const [cameraActive, setCameraActive] = useState(false);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [flashMode, setFlashMode] = useState<'OFF' | 'TORCH' | 'AUTO'>('OFF');
  const [torchActive, setTorchActive] = useState(false);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [hasHardwareZoom, setHasHardwareZoom] = useState(false);
  const [zoomRange, setZoomRange] = useState<ZoomRange>({ min: 1, max: 4, step: 0.2 });
  const [codeInput, setCodeInput] = useState('');
  const [readMethod, setReadMethod] = useState<'CODIGO_BARRAS' | 'OCR' | 'MANUAL'>('MANUAL');
  const [lookupResult, setLookupResult] = useState<{ found: boolean; equipment: Equipment | null } | null>(null);
  const [openInventories, setOpenInventories] = useState<InventorySession[]>([]);
  const [selectedInventoryId, setSelectedInventoryId] = useState<number | ''>('');
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const loadInventories = useCallback(async () => {
    try {
      const res = await apiFetch<{ inventories: InventorySession[] }>('/api/inventories');
      const active = res.inventories.filter((i) => i.status === 'ABERTO');
      setOpenInventories(active);
      if (active.length > 0 && selectedInventoryId === '') {
        setSelectedInventoryId(active[0].id);
      }
    } catch {
      // ignore
    }
  }, [selectedInventoryId]);

  useEffect(() => {
    loadInventories();
  }, [loadInventories, syncTrigger]);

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
        setErrorMsg('Lanterna/flash não disponível nesta câmera ou navegador (use Chrome/Edge no celular).');
      }
    } else {
      const dark = isCameraFrameDark();
      const ok = await applyTorch(dark);
      if (dark && !ok) {
        setErrorMsg('Flash automático indisponível nesta câmera ou navegador.');
      }
    }
  };

  const stopCamera = useCallback(() => {
    if (autoFlashTimerRef.current) {
      window.clearTimeout(autoFlashTimerRef.current);
      autoFlashTimerRef.current = null;
    }
    if (controlsRef.current) {
      try {
        controlsRef.current.switchTorch?.(false).catch(() => {});
        controlsRef.current.stop();
      } catch {
        // ignore
      }
      controlsRef.current = null;
    }
    if (videoRef.current?.srcObject) {
      const stream = videoRef.current.srcObject as MediaStream;
      stream.getTracks().forEach((t) => t.stop());
      videoRef.current.srcObject = null;
    }
    setTorchActive(false);
    setZoomLevel(1);
    setHasHardwareZoom(false);
    setCameraActive(false);
  }, []);

  const handleZoomChange = async (next: number) => {
    const clamped = Math.max(zoomRange.min, Math.min(zoomRange.max, Number(next.toFixed(1))));
    setZoomLevel(clamped);
    if (cameraActive && hasHardwareZoom) {
      await applyCameraZoomConstraint(videoRef.current, clamped);
    }
  };

  useEffect(() => {
    return () => stopCamera();
  }, [stopCamera]);

  const lookupCode = async (code: string, method: 'CODIGO_BARRAS' | 'OCR' | 'MANUAL') => {
    const clean = code.trim();
    if (!clean) return;
    setErrorMsg('');
    setStatusMsg('');
    setReadMethod(method);
    try {
      const res = await apiFetch<{ found: boolean; equipment: Equipment | null }>(
        `/api/scanner/lookup?code=${encodeURIComponent(clean)}`
      );
      setLookupResult(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao consultar código.');
    }
  };

  const startBarcodeScanner = async () => {
    setErrorMsg('');
    setStatusMsg('');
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
              setCodeInput(text);
              setReadMethod('CODIGO_BARRAS');
              setStatusMsg(`Código lido via câmera: ${text}`);
              lookupCode(text, 'CODIGO_BARRAS');
            }
          }
        }
      );
      controlsRef.current = controls;

      const zSupport = inspectCameraZoomSupport(videoRef.current);
      setHasHardwareZoom(zSupport.supported);
      setZoomRange(zSupport.range);
      setZoomLevel(zSupport.range.min);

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
      setErrorMsg(err instanceof Error ? err.message : 'Não foi possível iniciar a câmera.');
    }
  };

  const captureOcrFrame = async () => {
    if (!videoRef.current || !canvasRef.current) return;
    setOcrBusy(true);
    setErrorMsg('');
    setStatusMsg('Executando OCR focado em RG/números...');
    try {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      const digitalFactor = hasHardwareZoom ? 1 : zoomLevel;
      captureZoomedOcrCanvas(video, canvas, digitalFactor);

      const worker = await createWorker('eng');
      const { data } = await worker.recognize(canvas);
      await worker.terminate();

      const extracted = extractRgFocusedText(data.text || '');

      if (!extracted) {
        setErrorMsg('Nenhum RG ou código numérico legível encontrado (palavras sem números são ignoradas). Aproxime ou aumente o zoom e tente novamente.');
        setStatusMsg('');
      } else {
        setCodeInput(extracted);
        setReadMethod('OCR');
        setStatusMsg(`OCR identificou "${extracted}". Confira/corrija se necessário e pesquise.`);
        await lookupCode(extracted, 'OCR');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Falha no reconhecimento OCR.');
    } finally {
      setOcrBusy(false);
    }
  };

  const handleRegisterInInventory = async () => {
    if (!selectedInventoryId || !codeInput.trim()) return;
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch<{ scanStatus: string; rg: string }>(
        `/api/inventories/${selectedInventoryId}/scan`,
        {
          method: 'POST',
          body: JSON.stringify({
            rg: codeInput.trim(),
            read_method: readMethod,
          }),
        }
      );
      setStatusMsg(`RG ${res.rg} registrado no inventário com status: ${res.scanStatus}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Falha ao registrar no inventário.');
    }
  };

  return (
    <div className="space-y-4 max-w-3xl mx-auto">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-5 space-y-4">
        <div>
          <h2 className="font-display font-semibold text-base flex items-center gap-2">
            <ScanBarcode className="w-5 h-5 text-blue-600" />
            Scanner de Código de Barras & OCR (Celular e PC)
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            Aponte a câmera para o código de barras ou placa de RG, corrija se necessário e consulte ou registre direto no inventário aberto.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          {!cameraActive ? (
            <button
              type="button"
              onClick={startBarcodeScanner}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white rounded-lg min-h-[44px]"
              style={{ backgroundColor: 'var(--tec-button-bg)' }}
            >
              <Camera className="w-4 h-4" />
              Abrir Câmera (Leitor + OCR)
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => handleFlashModeChange(flashMode === 'TORCH' ? 'OFF' : 'TORCH')}
                className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-sm font-medium rounded-lg min-h-[44px] ${
                  flashMode === 'TORCH'
                    ? 'bg-amber-500 text-slate-950'
                    : 'bg-slate-800 text-white hover:bg-slate-700'
                }`}
              >
                <Flashlight className="w-4 h-4" />
                Lanterna (Tocha)
              </button>
              <button
                type="button"
                onClick={() => handleFlashModeChange(flashMode === 'AUTO' ? 'OFF' : 'AUTO')}
                className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-sm font-medium rounded-lg min-h-[44px] ${
                  flashMode === 'AUTO'
                    ? 'bg-sky-500 text-slate-950'
                    : 'bg-slate-800 text-white hover:bg-slate-700'
                }`}
              >
                <Zap className="w-4 h-4" />
                Flash Auto {torchActive && flashMode === 'AUTO' ? '(Ativo)' : ''}
              </button>
              <button
                type="button"
                onClick={stopCamera}
                className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 min-h-[44px]"
              >
                <StopCircle className="w-4 h-4" />
                Fechar Câmera
              </button>
            </>
          )}
        </div>

        <div className={cameraActive ? 'space-y-3' : 'hidden'}>
          <div className="relative rounded-xl overflow-hidden bg-black border border-slate-800">
            <video
              ref={videoRef}
              className="w-full max-h-72 object-cover transition-transform duration-150 origin-center"
              style={!hasHardwareZoom && zoomLevel > 1 ? { transform: `scale(${zoomLevel})` } : undefined}
              muted
              playsInline
            />
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <div className="w-4/5 max-w-xs h-16 border-2 border-emerald-400/70 rounded-lg shadow-[0_0_0_9999px_rgba(0,0,0,0.18)]" />
            </div>
            <canvas ref={canvasRef} className="hidden" />
          </div>

          {/* Controles de Zoom da Câmera */}
          <div className="flex flex-wrap items-center gap-2 p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 text-xs">
            <button
              type="button"
              onClick={() => handleZoomChange(zoomLevel - 0.5)}
              disabled={zoomLevel <= zoomRange.min}
              className="inline-flex items-center justify-center w-9 h-9 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 disabled:opacity-40"
              title="Diminuir zoom"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <input
              type="range"
              min={zoomRange.min}
              max={zoomRange.max}
              step={zoomRange.step}
              value={zoomLevel}
              onChange={(e) => handleZoomChange(Number(e.target.value))}
              className="flex-1 min-w-[120px] accent-blue-600 cursor-pointer"
              aria-label="Zoom da câmera"
            />
            <button
              type="button"
              onClick={() => handleZoomChange(zoomLevel + 0.5)}
              disabled={zoomLevel >= zoomRange.max}
              className="inline-flex items-center justify-center w-9 h-9 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 disabled:opacity-40"
              title="Aumentar zoom"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
            <span className="font-mono font-semibold text-slate-700 dark:text-slate-200 min-w-[78px] text-right">
              {zoomLevel.toFixed(1)}x {hasHardwareZoom ? '(Óptico)' : '(Digital)'}
            </span>
            <div className="flex gap-1">
              {[1, 2, 3].filter((v) => v <= zoomRange.max).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => handleZoomChange(preset)}
                  className={`px-2 py-1 rounded border font-mono ${
                    Math.abs(zoomLevel - preset) < 0.15
                      ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-semibold'
                      : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800'
                  }`}
                >
                  {preset}x
                </button>
              ))}
            </div>
          </div>

          {/* Botão Capturar OCR abaixo da câmera */}
          <button
            type="button"
            onClick={captureOcrFrame}
            disabled={ocrBusy}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 text-sm font-semibold rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-60 min-h-[46px] shadow-sm"
          >
            <Sparkles className="w-4 h-4" />
            {ocrBusy ? 'Lendo OCR (Foco em RG)...' : 'Capturar Texto / RG via OCR'}
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            lookupCode(codeInput, readMethod);
          }}
          className="flex flex-col sm:flex-row gap-2"
        >
          <input
            type="text"
            value={codeInput}
            onChange={(e) => {
              setCodeInput(e.target.value);
              setReadMethod('MANUAL');
            }}
            placeholder="Digite, bipe ou corrija o RG / Etiqueta lida..."
            className="flex-1 px-3 py-2.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono min-h-[44px]"
          />
          <button
            type="submit"
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 min-h-[44px]"
          >
            <Search className="w-4 h-4" />
            Consultar
          </button>
        </form>

        {statusMsg && (
          <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{statusMsg}</span>
          </div>
        )}
        {errorMsg && (
          <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
      </div>

      {lookupResult && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
          {lookupResult.found && lookupResult.equipment ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-mono text-lg font-bold text-slate-900 dark:text-slate-100">
                    RG {lookupResult.equipment.rg}
                  </span>
                  <div className="text-xs text-slate-500 mt-0.5">
                    {lookupResult.equipment.cdd} · {lookupResult.equipment.logomarca} · {lookupResult.equipment.modelo}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenEquipment(lookupResult.equipment!.rg)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700"
                >
                  <Eye className="w-4 h-4" />
                  Abrir Ficha Completa
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs bg-slate-50 dark:bg-slate-800/40 p-3 rounded-lg">
                <div>
                  <span className="text-slate-500">Etiqueta:</span>{' '}
                  <span className="font-mono">{lookupResult.equipment.etiqueta || '—'}</span>
                </div>
                <div>
                  <span className="text-slate-500">Status:</span> {lookupResult.equipment.status}
                </div>
                <div>
                  <span className="text-slate-500">Condição:</span> {lookupResult.equipment.condicao || '—'}
                </div>
              </div>
            </>
          ) : (
            <div className="text-sm text-amber-700 dark:text-amber-300">
              Código <strong>{codeInput}</strong> não encontrado no estoque ativo. Você pode registrá-lo como excedente/não cadastrado em um inventário aberto abaixo.
            </div>
          )}

          {openInventories.length > 0 && (
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row gap-2">
              <select
                value={selectedInventoryId}
                onChange={(e) => setSelectedInventoryId(Number(e.target.value))}
                className="flex-1 px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 min-h-[44px]"
              >
                {openInventories.map((inv) => (
                  <option key={inv.id} value={inv.id}>
                    {inv.code} · {inv.title} ({inv.cdd_filter})
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={handleRegisterInInventory}
                className="px-4 py-2 text-xs font-medium text-white rounded-lg min-h-[44px]"
                style={{ backgroundColor: 'var(--tec-button-bg)' }}
              >
                Confirmar Presença no Inventário
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
