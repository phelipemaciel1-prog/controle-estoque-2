import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as XLSX from 'xlsx';
import { ensureTecDirectories, writeSystemLog } from './paths.ts';

export interface ParsedLogSmartRow {
  rg: string;
  cdd: string;
  logomarca: string;
  modelo: string;
  etiqueta: string;
  status: string;
  condicao: string;
  sta: string;
  data_estoque: string;
  hu: string;
  contrato: string;
  nf: string;
  os: string;
  descricao: string;
  endereco: string;
  quantidade: number;
  reservado: number;
  saldo: number;
  data_fabricacao: string;
  patrimonio: string;
  voltagem: string;
  legenda: string;
  cliente_nacional: string;
  canal: string;
  conectividade: string;
  raw: Record<string, string | number>;
}

const COMPARABLE_FIELDS: Array<{ field: keyof ParsedLogSmartRow; label: string }> = [
  { field: 'cdd', label: 'CDD' },
  { field: 'rg', label: 'RG' },
  { field: 'logomarca', label: 'Logomarca' },
  { field: 'modelo', label: 'Modelo' },
  { field: 'etiqueta', label: 'Etiqueta' },
  { field: 'status', label: 'Status' },
  { field: 'condicao', label: 'Condição' },
  { field: 'sta', label: 'STA' },
  { field: 'data_estoque', label: 'Data Estoque' },
  { field: 'hu', label: 'HU' },
  { field: 'contrato', label: 'Contrato' },
  { field: 'nf', label: 'NF' },
  { field: 'os', label: 'OS' },
  { field: 'descricao', label: 'Descrição' },
  { field: 'endereco', label: 'Endereço' },
  { field: 'quantidade', label: 'Quantidade' },
  { field: 'reservado', label: 'Reservado' },
  { field: 'saldo', label: 'Saldo' },
  { field: 'data_fabricacao', label: 'Data Fabricação' },
  { field: 'patrimonio', label: 'Patrimônio' },
  { field: 'voltagem', label: 'Voltagem' },
  { field: 'legenda', label: 'Legenda' },
  { field: 'cliente_nacional', label: 'Cliente Nacional' },
  { field: 'canal', label: 'Canal' },
  { field: 'conectividade', label: 'Conectividade' },
];

function normalizeHeaderKey(key: string): string {
  return key
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const HEADER_TO_FIELD: Record<string, keyof ParsedLogSmartRow> = {
  sta: 'sta',
  cdd: 'cdd',
  dataestoque: 'data_estoque',
  hu: 'hu',
  contrato: 'contrato',
  rg: 'rg',
  nf: 'nf',
  os: 'os',
  equipamento: 'modelo',
  modelo: 'modelo',
  descricao: 'descricao',
  endereco: 'endereco',
  quantidade: 'quantidade',
  reservado: 'reservado',
  saldo: 'saldo',
  status: 'status',
  condicao: 'condicao',
  datafabricacao: 'data_fabricacao',
  logomarca: 'logomarca',
  marca: 'logomarca',
  etiqueta: 'etiqueta',
  patrimonio: 'patrimonio',
  voltagem: 'voltagem',
  legenda: 'legenda',
  clientenacional: 'cliente_nacional',
  cliente: 'cliente_nacional',
  canal: 'canal',
  conectividade: 'conectividade',
};

function cleanCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) {
    return val.toLocaleDateString('pt-BR');
  }
  return String(val).trim();
}

function cleanNumber(val: unknown, fallback: number): number {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(String(val).replace(',', '.'));
  return Number.isFinite(n) ? n : fallback;
}

export function parseLogSmartBuffer(buffer: Buffer): ParsedLogSmartRow[] {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) {
    throw new Error('Planilha sem abas válidas.');
  }
  const sheet = wb.Sheets[sheetName];
  const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
  if (rawRows.length === 0) {
    throw new Error('Planilha vazia.');
  }

  const parsedMap = new Map<string, ParsedLogSmartRow>();

  for (const row of rawRows) {
    const item: ParsedLogSmartRow = {
      rg: '',
      cdd: '',
      logomarca: '',
      modelo: '',
      etiqueta: '',
      status: 'Disponível',
      condicao: '',
      sta: '',
      data_estoque: '',
      hu: '',
      contrato: '',
      nf: '',
      os: '',
      descricao: '',
      endereco: '',
      quantidade: 1,
      reservado: 0,
      saldo: 1,
      data_fabricacao: '',
      patrimonio: '',
      voltagem: '',
      legenda: '',
      cliente_nacional: '',
      canal: '',
      conectividade: '',
      raw: {},
    };

    for (const [k, v] of Object.entries(row)) {
      const cleanVal = cleanCell(v);
      item.raw[k] = cleanVal;
      const mapped = HEADER_TO_FIELD[normalizeHeaderKey(k)];
      if (!mapped || mapped === 'raw') continue;
      if (mapped === 'quantidade') item.quantidade = cleanNumber(v, 1);
      else if (mapped === 'reservado') item.reservado = cleanNumber(v, 0);
      else if (mapped === 'saldo') item.saldo = cleanNumber(v, 1);
      else item[mapped] = cleanVal;
    }

    if (!item.rg) continue;
    parsedMap.set(item.rg, item);
  }

  const rows = Array.from(parsedMap.values());
  if (rows.length === 0) {
    throw new Error('Nenhum registro com coluna RG válida foi encontrado na planilha.');
  }
  return rows;
}

export function createLogSmartImportVersion(
  db: Database.Database,
  fileBuffer: Buffer,
  originalFilename: string,
  actorName: string
) {
  const paths = ensureTecDirectories();
  const parsedRows = parseLogSmartBuffer(fileBuffer);
  const now = new Date().toISOString();

  const lastVersionRow = db
    .prepare('SELECT COALESCE(MAX(version_number), 0) as max_ver FROM import_versions')
    .get() as { max_ver: number };
  const nextVersionNumber = lastVersionRow.max_ver + 1;

  const safeName = `v${nextVersionNumber}_${Date.now()}_${originalFilename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const importedPath = path.join(paths.planilhas_importadas, safeName);
  const historyPath = path.join(paths.planilhas_historico, safeName);
  fs.writeFileSync(importedPath, fileBuffer);
  fs.writeFileSync(historyPath, fileBuffer);

  const activeRows = db
    .prepare('SELECT * FROM equipments WHERE is_active = 1')
    .all() as Array<Record<string, unknown>>;
  const activeByRg = new Map<string, Record<string, unknown>>();
  for (const eq of activeRows) {
    activeByRg.set(String(eq.rg), eq);
  }

  const newRgsSeen = new Set<string>();
  const diffsToInsert: Array<{
    rg: string;
    diff_type: 'NOVO' | 'AUSENTE' | 'ALTERADO';
    changed_fields: Array<{
      field: string;
      label: string;
      previousValue: unknown;
      newValue: unknown;
      tecCurrentValue: unknown;
      isLockedInTec: boolean;
    }>;
    previous_data: Record<string, unknown>;
    new_data: Record<string, unknown>;
  }> = [];

  let countNovos = 0;
  let countAusentes = 0;
  let countAlterados = 0;
  let countSemMudanca = 0;

  for (const incoming of parsedRows) {
    newRgsSeen.add(incoming.rg);
    const existing = activeByRg.get(incoming.rg);

    if (!existing) {
      countNovos++;
      diffsToInsert.push({
        rg: incoming.rg,
        diff_type: 'NOVO',
        changed_fields: [],
        previous_data: {},
        new_data: incoming as unknown as Record<string, unknown>,
      });
      continue;
    }

    let previousRaw: Record<string, unknown> = {};
    try {
      previousRaw = JSON.parse(String(existing.logsmart_raw_json || '{}'));
    } catch {
      previousRaw = {};
    }

    let lockedFields: string[] = [];
    try {
      lockedFields = JSON.parse(String(existing.locked_fields_json || '[]'));
    } catch {
      lockedFields = [];
    }

    const changedFields: Array<{
      field: string;
      label: string;
      previousValue: unknown;
      newValue: unknown;
      tecCurrentValue: unknown;
      isLockedInTec: boolean;
    }> = [];

    for (const { field, label } of COMPARABLE_FIELDS) {
      if (field === 'rg') continue;
      const incomingVal = incoming[field];
      const currentVal = existing[field];
      const rawKeyMatch = Object.keys(previousRaw).find(
        (k) => HEADER_TO_FIELD[normalizeHeaderKey(k)] === field
      );
      const prevRawVal = rawKeyMatch ? previousRaw[rawKeyMatch] : currentVal;

      const strIncoming = String(incomingVal ?? '').trim();
      const strPrevRaw = String(prevRawVal ?? '').trim();
      const strCurrent = String(currentVal ?? '').trim();

      if (strIncoming !== strPrevRaw || strIncoming !== strCurrent) {
        changedFields.push({
          field,
          label,
          previousValue: strPrevRaw,
          newValue: strIncoming,
          tecCurrentValue: strCurrent,
          isLockedInTec: lockedFields.includes(field),
        });
      }
    }

    if (changedFields.length > 0) {
      countAlterados++;
      diffsToInsert.push({
        rg: incoming.rg,
        diff_type: 'ALTERADO',
        changed_fields: changedFields,
        previous_data: existing,
        new_data: incoming as unknown as Record<string, unknown>,
      });
    } else {
      countSemMudanca++;
    }
  }

  for (const [rg, existing] of activeByRg.entries()) {
    if (!newRgsSeen.has(rg)) {
      countAusentes++;
      diffsToInsert.push({
        rg,
        diff_type: 'AUSENTE',
        changed_fields: [],
        previous_data: existing,
        new_data: {},
      });
    }
  }

  const summary = {
    novos: countNovos,
    ausentes: countAusentes,
    alterados: countAlterados,
    sem_mudanca: countSemMudanca,
  };

  const initialStatus = diffsToInsert.length === 0 ? 'APROVADA' : 'EM_CONFERENCIA';

  const insertVersion = db.prepare(`
    INSERT INTO import_versions (version_number, filename, stored_path, total_rows, status, summary_json, uploaded_by, created_at, approved_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertDiff = db.prepare(`
    INSERT INTO import_diffs (version_id, rg, diff_type, changed_fields_json, previous_data_json, new_data_json, resolution)
    VALUES (?, ?, ?, ?, ?, ?, 'PENDENTE')
  `);

  let versionId = 0;
  const tx = db.transaction(() => {
    const info = insertVersion.run(
      nextVersionNumber,
      originalFilename,
      safeName,
      parsedRows.length,
      initialStatus,
      JSON.stringify(summary),
      actorName,
      now,
      initialStatus === 'APROVADA' ? now : null
    );
    versionId = Number(info.lastInsertRowid);
    for (const d of diffsToInsert) {
      insertDiff.run(
        versionId,
        d.rg,
        d.diff_type,
        JSON.stringify(d.changed_fields),
        JSON.stringify(d.previous_data),
        JSON.stringify(d.new_data)
      );
    }
  });

  tx();
  writeSystemLog('INFO', `Importação Log Smart v${nextVersionNumber} (${originalFilename}) processada`, summary);

  return {
    versionId,
    versionNumber: nextVersionNumber,
    totalRows: parsedRows.length,
    status: initialStatus,
    summary,
  };
}

export function resolveImportDiff(
  db: Database.Database,
  diffId: number,
  resolution: 'ACEITAR' | 'REJEITAR_MANTER_TEC' | 'CONFIRMAR_SAIDA' | 'MANTER_CADASTRO' | 'INVESTIGAR',
  actorId: number | null,
  actorName: string
) {
  const diff = db.prepare('SELECT * FROM import_diffs WHERE id = ?').get(diffId) as Record<string, unknown> | undefined;
  if (!diff) {
    throw new Error('Divergência não encontrada.');
  }

  const now = new Date().toISOString();
  const rg = String(diff.rg);
  const diffType = String(diff.diff_type);
  const newData = JSON.parse(String(diff.new_data_json || '{}')) as ParsedLogSmartRow;
  const changedFields = JSON.parse(String(diff.changed_fields_json || '[]')) as Array<{
    field: string;
    label: string;
    previousValue: unknown;
    newValue: unknown;
    tecCurrentValue: unknown;
  }>;

  const runTx = db.transaction(() => {
    if (diffType === 'NOVO') {
      if (resolution === 'ACEITAR') {
        const existingInactive = db.prepare('SELECT id FROM equipments WHERE rg = ?').get(rg) as { id: number } | undefined;
        if (existingInactive) {
          db.prepare(`
            UPDATE equipments SET
              cdd = ?, logomarca = ?, modelo = ?, etiqueta = ?, status = ?, condicao = ?,
              sta = ?, data_estoque = ?, hu = ?, contrato = ?, nf = ?, os = ?, descricao = ?,
              endereco = ?, quantidade = ?, reservado = ?, saldo = ?, data_fabricacao = ?,
              patrimonio = ?, voltagem = ?, legenda = ?, cliente_nacional = ?, canal = ?,
              conectividade = ?, logsmart_raw_json = ?, source_version_id = ?, is_active = 1,
              updated_at = ?, updated_by = ?
            WHERE rg = ?
          `).run(
            newData.cdd || '',
            newData.logomarca || '',
            newData.modelo || '',
            newData.etiqueta || '',
            newData.status || 'Disponível',
            newData.condicao || '',
            newData.sta || '',
            newData.data_estoque || '',
            newData.hu || '',
            newData.contrato || '',
            newData.nf || '',
            newData.os || '',
            newData.descricao || '',
            newData.endereco || '',
            Number(newData.quantidade ?? 1),
            Number(newData.reservado ?? 0),
            Number(newData.saldo ?? 1),
            newData.data_fabricacao || '',
            newData.patrimonio || '',
            newData.voltagem || '',
            newData.legenda || '',
            newData.cliente_nacional || '',
            newData.canal || '',
            newData.conectividade || '',
            JSON.stringify(newData.raw || {}),
            diff.version_id,
            now,
            actorName,
            rg
          );
        } else {
          db.prepare(`
            INSERT INTO equipments (
              rg, cdd, logomarca, modelo, etiqueta, status, condicao, sta, data_estoque, hu,
              contrato, nf, os, descricao, endereco, quantidade, reservado, saldo, data_fabricacao,
              patrimonio, voltagem, legenda, cliente_nacional, canal, conectividade,
              logsmart_raw_json, tec_overrides_json, locked_fields_json, custom_fields_json,
              source_version_id, is_active, created_at, updated_at, updated_by
            ) VALUES (
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?,
              ?, '{}', '[]', '{}',
              ?, 1, ?, ?, ?
            )
          `).run(
            rg,
            newData.cdd || '',
            newData.logomarca || '',
            newData.modelo || '',
            newData.etiqueta || '',
            newData.status || 'Disponível',
            newData.condicao || '',
            newData.sta || '',
            newData.data_estoque || '',
            newData.hu || '',
            newData.contrato || '',
            newData.nf || '',
            newData.os || '',
            newData.descricao || '',
            newData.endereco || '',
            Number(newData.quantidade ?? 1),
            Number(newData.reservado ?? 0),
            Number(newData.saldo ?? 1),
            newData.data_fabricacao || '',
            newData.patrimonio || '',
            newData.voltagem || '',
            newData.legenda || '',
            newData.cliente_nacional || '',
            newData.canal || '',
            newData.conectividade || '',
            JSON.stringify(newData.raw || {}),
            diff.version_id,
            now,
            now,
            actorName
          );
        }

        // Add catalogs if needed
        if (newData.logomarca) {
          db.prepare("INSERT OR IGNORE INTO catalogs (catalog_type, name, color) VALUES ('MARCA', ?, '#334155')").run(newData.logomarca);
        }
        if (newData.cdd) {
          db.prepare("INSERT OR IGNORE INTO catalogs (catalog_type, name, color) VALUES ('CDD', ?, '#1E40AF')").run(newData.cdd);
        }
        if (newData.modelo) {
          db.prepare("INSERT OR IGNORE INTO catalogs (catalog_type, name, color) VALUES ('MODELO', ?, '#475569')").run(newData.modelo);
        }

        db.prepare(`
          INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
          VALUES (?, 'IMPORTACAO_NOVO', 'Equipamento cadastrado via conferência de importação Log Smart', ?, ?, ?, ?)
        `).run(rg, JSON.stringify({ version_id: diff.version_id }), actorId, actorName, now);
      }
    } else if (diffType === 'ALTERADO') {
      const existing = db.prepare('SELECT * FROM equipments WHERE rg = ?').get(rg) as Record<string, unknown> | undefined;
      if (existing) {
        let lockedFields: string[] = [];
        try {
          lockedFields = JSON.parse(String(existing.locked_fields_json || '[]'));
        } catch {
          lockedFields = [];
        }

        if (resolution === 'ACEITAR') {
          const allowedCols = new Set(COMPARABLE_FIELDS.map((c) => String(c.field)));
          const setClauses: string[] = [];
          const params: unknown[] = [];

          for (const ch of changedFields) {
            if (!allowedCols.has(ch.field) || ch.field === 'rg') continue;
            setClauses.push(`${ch.field} = ?`);
            params.push(ch.newValue);
            lockedFields = lockedFields.filter((f) => f !== ch.field);
          }

          setClauses.push('logsmart_raw_json = ?', 'locked_fields_json = ?', 'source_version_id = ?', 'updated_at = ?', 'updated_by = ?');
          params.push(JSON.stringify(newData.raw || {}), JSON.stringify(lockedFields), diff.version_id, now, actorName, rg);

          db.prepare(`UPDATE equipments SET ${setClauses.join(', ')} WHERE rg = ?`).run(...params);

          db.prepare(`
            INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
            VALUES (?, 'IMPORTACAO_ACEITA', 'Alterações da planilha Log Smart aceitas na conferência', ?, ?, ?, ?)
          `).run(rg, JSON.stringify({ version_id: diff.version_id, changedFields }), actorId, actorName, now);
        } else if (resolution === 'REJEITAR_MANTER_TEC') {
          for (const ch of changedFields) {
            if (!lockedFields.includes(ch.field)) {
              lockedFields.push(ch.field);
            }
          }
          db.prepare('UPDATE equipments SET locked_fields_json = ?, updated_at = ?, updated_by = ? WHERE rg = ?').run(
            JSON.stringify(lockedFields),
            now,
            actorName,
            rg
          );
          db.prepare(`
            INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
            VALUES (?, 'IMPORTACAO_REJEITADA', 'Alteração da planilha rejeitada; valor próprio do TEC mantido', ?, ?, ?, ?)
          `).run(rg, JSON.stringify({ version_id: diff.version_id, lockedFields }), actorId, actorName, now);
        }
      }
    } else if (diffType === 'AUSENTE') {
      const existing = db.prepare('SELECT * FROM equipments WHERE rg = ?').get(rg) as Record<string, unknown> | undefined;
      if (existing) {
        if (resolution === 'CONFIRMAR_SAIDA') {
          db.prepare('UPDATE equipments SET is_active = 0, updated_at = ?, updated_by = ? WHERE rg = ?').run(now, actorName, rg);
          db.prepare(`
            INSERT INTO exit_history (
              equipment_rg, cdd, logomarca, modelo, etiqueta, status_at_exit, condicao_at_exit,
              exit_date, responsible, reason, observations, snapshot_json, recorded_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            rg,
            String(existing.cdd || ''),
            String(existing.logomarca || ''),
            String(existing.modelo || ''),
            String(existing.etiqueta || ''),
            String(existing.status || ''),
            String(existing.condicao || ''),
            now.slice(0, 10),
            actorName,
            'Saída confirmada via conferência de planilha Log Smart',
            'Equipamento não constava na nova planilha importada.',
            JSON.stringify(existing),
            actorName,
            now
          );
          db.prepare(`
            INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
            VALUES (?, 'SAIDA_CONFIRMADA', 'Saída confirmada na conferência de importação', ?, ?, ?, ?)
          `).run(rg, JSON.stringify({ version_id: diff.version_id }), actorId, actorName, now);
        } else if (resolution === 'MANTER_CADASTRO' || resolution === 'INVESTIGAR') {
          db.prepare(`
            INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(
            rg,
            resolution === 'INVESTIGAR' ? 'MARCADO_INVESTIGACAO' : 'MANTIDO_NO_TEC',
            resolution === 'INVESTIGAR'
              ? 'Equipamento ausente na planilha marcado para investigação na oficina'
              : 'Equipamento ausente na planilha mantido manualmente no cadastro TEC',
            JSON.stringify({ version_id: diff.version_id }),
            actorId,
            actorName,
            now
          );
        }
      }
    }

    db.prepare('UPDATE import_diffs SET resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ?').run(
      resolution,
      actorName,
      now,
      diffId
    );

    const pendingCount = (
      db
        .prepare("SELECT COUNT(*) as c FROM import_diffs WHERE version_id = ? AND resolution = 'PENDENTE'")
        .get(diff.version_id) as { c: number }
    ).c;

    db.prepare('UPDATE import_versions SET status = ?, approved_at = ? WHERE id = ?').run(
      pendingCount === 0 ? 'APROVADA' : 'PARCIAL',
      pendingCount === 0 ? now : null,
      diff.version_id
    );
  });

  runTx();
}
