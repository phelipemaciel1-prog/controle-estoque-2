import { apiFetch } from '../../lib/api';
import type { AppConfig, AttachmentSlotKey, ServiceOrder } from '../types';

export interface StockMaintenanceEquipment {
  rg: string;
  cdd: string;
  logomarca: string;
  modelo: string;
  etiqueta: string;
  status: string;
  condicao: string;
  os: string;
  data_estoque: string;
  tag_comment?: string;
  updated_at?: string;
}

export interface StockCatalogHints {
  cdds: string[];
  marcas: string[];
  modelos: string[];
}

export interface ServerSyncState {
  initialized: boolean;
  updatedAt: number;
  orders: ServiceOrder[];
  parts: string[];
  config: Partial<AppConfig> | null;
  stockMaintenanceEquipments?: StockMaintenanceEquipment[];
  stockCatalogHints?: StockCatalogHints;
}

export interface ServerAttachmentPayload {
  ok: boolean;
  orderId: string;
  slot: AttachmentSlotKey;
  fileName: string;
  mimeType: string;
  uploadedAt: string;
  dataUrl: string;
}

export async function fetchServerSyncState(): Promise<ServerSyncState | null> {
  try {
    return await apiFetch<ServerSyncState>('/api/oficina/state');
  } catch {
    return null;
  }
}

export async function pushServerSyncState(payload: {
  orders: ServiceOrder[];
  parts: string[];
  config: AppConfig;
}): Promise<{ ok: boolean; updatedAt: number } | null> {
  try {
    return await apiFetch<{ ok: boolean; updatedAt: number }>('/api/oficina/state', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  } catch {
    return null;
  }
}

export async function syncStockConditionFromOficina(payload: {
  rg: string;
  condicao: string;
  status?: string;
  obs?: string;
}): Promise<{ ok: boolean; rg: string; condicao: string; status: string } | null> {
  try {
    return await apiFetch<{ ok: boolean; rg: string; condicao: string; status: string }>(
      '/api/oficina/sync-stock-condition',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  } catch {
    return null;
  }
}

export async function uploadServerAttachment(
  orderId: string,
  slot: AttachmentSlotKey,
  fileName: string,
  mimeType: string,
  dataUrl: string
): Promise<boolean> {
  try {
    await apiFetch(
      `/api/oficina/attachments/${encodeURIComponent(orderId)}/${encodeURIComponent(slot)}`,
      {
        method: 'PUT',
        body: JSON.stringify({ fileName, mimeType, dataUrl }),
      }
    );
    return true;
  } catch {
    return false;
  }
}

export async function fetchServerAttachment(
  orderId: string,
  slot: AttachmentSlotKey
): Promise<ServerAttachmentPayload | null> {
  try {
    const data = await apiFetch<ServerAttachmentPayload>(
      `/api/oficina/attachments/${encodeURIComponent(orderId)}/${encodeURIComponent(slot)}`
    );
    return data && data.ok ? data : null;
  } catch {
    return null;
  }
}

export async function deleteServerAttachment(
  orderId: string,
  slot: AttachmentSlotKey
): Promise<void> {
  try {
    await apiFetch(
      `/api/oficina/attachments/${encodeURIComponent(orderId)}/${encodeURIComponent(slot)}`,
      { method: 'DELETE' }
    );
  } catch {
    // ignore offline
  }
}

export async function deleteAllServerOrderAttachments(orderId: string): Promise<void> {
  try {
    await apiFetch(`/api/oficina/attachments/order/${encodeURIComponent(orderId)}`, {
      method: 'DELETE',
    });
  } catch {
    // ignore offline
  }
}
