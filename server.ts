import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import express from 'express';
import multer from 'multer';
import QRCode from 'qrcode';
import { createServer as createViteServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ALL_PERMISSIONS,
  type AuthenticatedRequest,
  extractTokenFromRequest,
  generateSessionToken,
  hashPassword,
  requireAdmin,
  requireAnyPermission,
  requirePermission,
  resolveEffectivePermissions,
  ROLE_DEFAULT_PERMISSIONS,
  type UserRole,
  verifyPassword,
} from './server/auth.ts';
import {
  createFullBackup,
  inspectBackupZip,
  restoreFromBackupBuffer,
  startBackupScheduler,
} from './server/backup.ts';
import {
  ALL_EQUIPMENT_COLUMNS,
  DEFAULT_USER_COLUMNS,
  getDb,
  syncEquipmentCatalogs,
} from './server/db.ts';
import {
  ensureTecDirectories,
  getTecPaths,
  resolveSafeSubpath,
  writeSystemLog,
} from './server/paths.ts';
import {
  approveAllImportVersionDiffs,
  createLogSmartImportVersion,
  resolveImportDiff,
} from './server/xlsxDiff.ts';

const AVAILABLE_PORTS = [3000, 5000, 8000, 8080, 8888];

function getConfiguredServerPort(): number {
  const paths = ensureTecDirectories();
  const cfgFile = path.join(paths.configuracoes, 'server_config.json');
  if (fs.existsSync(cfgFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      const p = Number(parsed?.port);
      if (Number.isInteger(p) && p >= 1024 && p <= 65535) return p;
    } catch {
      // ignore invalid config
    }
  }
  return 3000;
}

const PORT = Number(process.env.PORT || getConfiguredServerPort() || 3000);

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const uploadMemory = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

ensureTecDirectories();
getDb();

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcastSync(domain: string, action: string, entityId?: string | number, actor?: string) {
  const payload = JSON.stringify({
    type: 'sync',
    domain,
    action,
    entityId: entityId ?? null,
    actor: actor || 'Sistema',
    timestamp: new Date().toISOString(),
  });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

wss.on('connection', (socket) => {
  socket.send(JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() }));
});

wss.on('error', (err) => {
  console.error('[TEC] Erro no WebSocketServer:', err.message);
});

// Authentication middleware for /api/* except login & public bootstrap
function authenticateMiddleware(req: AuthenticatedRequest, res: express.Response, next: express.NextFunction) {
  const token = extractTokenFromRequest(req);
  if (!token) {
    res.status(401).json({ error: 'Autenticação necessária.' });
    return;
  }

  const db = getDb();
  const row = db
    .prepare(`
      SELECT s.token, s.expires_at, u.id, u.username, u.full_name, u.role, u.permissions_json, u.is_active
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token = ?
    `)
    .get(token) as
    | {
        token: string;
        expires_at: string;
        id: number;
        username: string;
        full_name: string;
        role: UserRole;
        permissions_json: string | null;
        is_active: number;
      }
    | undefined;

  if (!row) {
    res.status(401).json({ error: 'Sessão inválida ou expirada.' });
    return;
  }

  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    res.status(401).json({ error: 'Sessão expirada. Faça login novamente.' });
    return;
  }

  if (!row.is_active) {
    res.status(403).json({ error: 'Usuário bloqueado pelo administrador.' });
    return;
  }

  req.authToken = token;
  req.user = {
    id: row.id,
    username: row.username,
    full_name: row.full_name,
    role: row.role,
    permissions: resolveEffectivePermissions(row.role, row.permissions_json),
    is_active: Boolean(row.is_active),
  };

  next();
}

// Public bootstrap (theme + company name/logo for login screen)
app.get('/api/settings/bootstrap', (_req, res) => {
  const db = getDb();
  const rows = db.prepare("SELECT key, value_json FROM app_settings WHERE key IN ('company', 'theme')").all() as Array<{
    key: string;
    value_json: string;
  }>;
  const result: Record<string, unknown> = {};
  for (const r of rows) {
    try {
      result[r.key] = JSON.parse(r.value_json);
    } catch {
      result[r.key] = {};
    }
  }
  res.json(result);
});

// Login / Logout / Me
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body as { username?: string; password?: string };
  if (!username || !password) {
    res.status(400).json({ error: 'Informe usuário e senha.' });
    return;
  }

  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?)').get(username.trim()) as
    | {
        id: number;
        username: string;
        full_name: string;
        password_hash: string;
        role: UserRole;
        permissions_json: string | null;
        is_active: number;
      }
    | undefined;

  if (!user || !verifyPassword(password, user.password_hash)) {
    res.status(401).json({ error: 'Usuário ou senha inválidos.' });
    return;
  }

  if (!user.is_active) {
    res.status(403).json({ error: 'Usuário bloqueado. Procure um administrador.' });
    return;
  }

  const token = generateSessionToken();
  const now = new Date();
  const expires = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  db.prepare('INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
    token,
    user.id,
    expires.toISOString(),
    now.toISOString()
  );

  writeSystemLog('INFO', `Login realizado: ${user.username}`);

  res.json({
    token,
    user: {
      id: user.id,
      username: user.username,
      full_name: user.full_name,
      role: user.role,
      permissions: resolveEffectivePermissions(user.role, user.permissions_json),
      is_active: true,
    },
  });
});

app.post('/api/auth/logout', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  if (req.authToken) {
    getDb().prepare('DELETE FROM sessions WHERE token = ?').run(req.authToken);
  }
  res.json({ ok: true });
});

app.get('/api/auth/me', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  res.json({ user: req.user });
});

// User Preferences (Columns order, visibility, presets)
app.get('/api/preferences/columns', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const row = db
    .prepare("SELECT value_json FROM user_preferences WHERE user_id = ? AND pref_key = 'table_columns'")
    .get(req.user!.id) as { value_json: string } | undefined;

  if (!row) {
    res.json({
      visibleColumns: DEFAULT_USER_COLUMNS,
      columnOrder: ALL_EQUIPMENT_COLUMNS.map((c) => c.key),
      presets: [],
    });
    return;
  }

  try {
    res.json(JSON.parse(row.value_json));
  } catch {
    res.json({
      visibleColumns: DEFAULT_USER_COLUMNS,
      columnOrder: ALL_EQUIPMENT_COLUMNS.map((c) => c.key),
      presets: [],
    });
  }
});

app.put('/api/preferences/columns', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  const { visibleColumns, columnOrder, presets } = req.body as {
    visibleColumns?: string[];
    columnOrder?: string[];
    presets?: Array<{ id: string; name: string; columns: string[] }>;
  };

  const payload = {
    visibleColumns: Array.isArray(visibleColumns) && visibleColumns.length > 0 ? visibleColumns : DEFAULT_USER_COLUMNS,
    columnOrder: Array.isArray(columnOrder) && columnOrder.length > 0 ? columnOrder : ALL_EQUIPMENT_COLUMNS.map((c) => c.key),
    presets: Array.isArray(presets) ? presets : [],
  };

  const now = new Date().toISOString();
  getDb()
    .prepare(`
      INSERT INTO user_preferences (user_id, pref_key, value_json, updated_at)
      VALUES (?, 'table_columns', ?, ?)
      ON CONFLICT(user_id, pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `)
    .run(req.user!.id, JSON.stringify(payload), now);

  res.json(payload);
});

// Equipments listing, KPIs & search
const ALLOWED_SORT_COLUMNS = new Set([
  'cdd',
  'rg',
  'logomarca',
  'modelo',
  'etiqueta',
  'status',
  'condicao',
  'data_estoque',
  'data_fabricacao',
  'patrimonio',
  'voltagem',
  'nf',
  'os',
  'hu',
  'endereco',
  'updated_at',
]);

app.get('/api/equipments', authenticateMiddleware, requirePermission('view_stock'), (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const q = String(req.query.q || '').trim();
  const cdd = String(req.query.cdd || '').trim();
  const status = String(req.query.status || '').trim();
  const condicao = String(req.query.condicao || '').trim();
  const logomarca = String(req.query.logomarca || '').trim();
  const tagFilter = String(req.query.tagFilter || '').trim();
  const scrapOnly = req.query.scrapOnly === '1' || req.query.scrapOnly === 'true';
  const pendingFiscalOnly = req.query.pendingFiscalOnly === '1' || req.query.pendingFiscalOnly === 'true';
  const sortRaw = String(req.query.sort || 'rg');
  const sort = ALLOWED_SORT_COLUMNS.has(sortRaw) ? sortRaw : 'rg';
  const dir = String(req.query.dir || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const fetchAll = req.query.all === '1' || req.query.all === 'true';
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = Math.min(200, Math.max(10, Number(req.query.pageSize || 50)));

  const whereParts: string[] = ['e.is_active = 1'];
  const params: unknown[] = [];

  if (q) {
    const normQ = q
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    const like = `%${normQ}%`;
    whereParts.push('(NORM_PT(e.rg) LIKE ? OR NORM_PT(e.etiqueta) LIKE ? OR NORM_PT(e.modelo) LIKE ? OR NORM_PT(e.logomarca) LIKE ? OR NORM_PT(e.patrimonio) LIKE ? OR NORM_PT(e.descricao) LIKE ? OR NORM_PT(e.nf) LIKE ? OR NORM_PT(e.os) LIKE ? OR NORM_PT(e.hu) LIKE ? OR NORM_PT(e.tag_comment) LIKE ?)');
    params.push(like, like, like, like, like, like, like, like, like, like);
  }
  if (cdd && cdd !== 'TODOS') {
    whereParts.push('NORM_PT(e.cdd) = NORM_PT(?)');
    params.push(cdd);
  }
  if (status && status !== 'TODOS') {
    whereParts.push('NORM_PT(e.status) = NORM_PT(?)');
    params.push(status);
  }
  if (condicao && condicao !== 'TODOS') {
    if (condicao === 'SEM_CONDICAO') {
      whereParts.push("TRIM(COALESCE(e.condicao, '')) = ''");
    } else {
      whereParts.push('NORM_PT(e.condicao) = NORM_PT(?)');
      params.push(condicao);
    }
  }
  if (logomarca && logomarca !== 'TODOS') {
    whereParts.push('NORM_PT(e.logomarca) = NORM_PT(?)');
    params.push(logomarca);
  }
  if (tagFilter && tagFilter !== 'TODOS') {
    if (tagFilter === 'MARCADOS') {
      whereParts.push("TRIM(COALESCE(e.tag_type, '')) != ''");
    } else if (tagFilter === 'SEM_MARCACAO') {
      whereParts.push("TRIM(COALESCE(e.tag_type, '')) = ''");
    } else {
      whereParts.push('e.tag_type = ?');
      params.push(tagFilter);
    }
  }
  if (scrapOnly) {
    whereParts.push(
      "(NORM_PT(e.status) LIKE '%descart%' OR NORM_PT(e.status) LIKE '%sucat%' OR NORM_PT(e.condicao) LIKE '%sucat%')"
    );
  }
  if (pendingFiscalOnly) {
    whereParts.push(`(
      NOT EXISTS (
        SELECT 1 FROM fiscal_records fr1
        WHERE fr1.equipment_rg = e.rg AND fr1.nf_type = 'RETORNO' AND fr1.status IN ('Conferida', 'Documento anexado', 'Emitida', 'Não se aplica')
      )
      OR NOT EXISTS (
        SELECT 1 FROM fiscal_records fr2
        WHERE fr2.equipment_rg = e.rg AND fr2.nf_type = 'ARMAZENAGEM' AND fr2.status IN ('Conferida', 'Documento anexado', 'Emitida', 'Não se aplica')
      )
    )`);
  }

  const whereSql = whereParts.join(' AND ');

  const totalRow = db.prepare(`SELECT COUNT(*) as total FROM equipments e WHERE ${whereSql}`).get(...params) as {
    total: number;
  };

  let itemsQuery = `
    SELECT e.*,
      (SELECT COUNT(*) FROM observations o WHERE o.equipment_rg = e.rg) as obs_count,
      (SELECT COUNT(*) FROM attachments a WHERE a.equipment_rg = e.rg) as attachment_count,
      (SELECT status FROM fiscal_records fr WHERE fr.equipment_rg = e.rg AND fr.nf_type = 'RETORNO' ORDER BY fr.id DESC LIMIT 1) as nf_retorno_status,
      (SELECT nf_number FROM fiscal_records fr WHERE fr.equipment_rg = e.rg AND fr.nf_type = 'RETORNO' ORDER BY fr.id DESC LIMIT 1) as nf_retorno_num,
      (SELECT status FROM fiscal_records fr WHERE fr.equipment_rg = e.rg AND fr.nf_type = 'ARMAZENAGEM' ORDER BY fr.id DESC LIMIT 1) as nf_armazenagem_status,
      (SELECT nf_number FROM fiscal_records fr WHERE fr.equipment_rg = e.rg AND fr.nf_type = 'ARMAZENAGEM' ORDER BY fr.id DESC LIMIT 1) as nf_armazenagem_num
    FROM equipments e
    WHERE ${whereSql}
    ORDER BY e.${sort} ${dir}, e.id ASC
  `;

  let items: unknown[];
  if (fetchAll) {
    items = db.prepare(itemsQuery).all(...params);
  } else {
    const offset = (page - 1) * pageSize;
    items = db.prepare(`${itemsQuery} LIMIT ? OFFSET ?`).all(...params, pageSize, offset);
  }

  // Global status KPI summary (active stock)
  const statusCounts = db
    .prepare('SELECT status, COUNT(*) as count FROM equipments WHERE is_active = 1 GROUP BY status ORDER BY count DESC')
    .all() as Array<{ status: string; count: number }>;

  const cddCounts = db
    .prepare('SELECT cdd, COUNT(*) as count FROM equipments WHERE is_active = 1 GROUP BY cdd ORDER BY cdd ASC')
    .all() as Array<{ cdd: string; count: number }>;

  const totalActive = (db.prepare('SELECT COUNT(*) as c FROM equipments WHERE is_active = 1').get() as { c: number }).c;

  res.json({
    items,
    total: totalRow.total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalRow.total / pageSize)),
    summary: {
      totalActive,
      statusCounts,
      cddCounts,
    },
  });
});

// Create single equipment
app.post('/api/equipments', authenticateMiddleware, requirePermission('edit_stock'), (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const body = req.body as Record<string, unknown>;
  const rg = String(body.rg || '').trim();
  if (!rg) {
    res.status(400).json({ error: 'O campo RG é obrigatório.' });
    return;
  }

  const existing = db.prepare('SELECT id, is_active FROM equipments WHERE rg = ?').get(rg) as
    | { id: number; is_active: number }
    | undefined;
  if (existing && existing.is_active === 1) {
    res.status(409).json({ error: `Já existe um equipamento ativo cadastrado com o RG ${rg}.` });
    return;
  }

  const now = new Date().toISOString();
  if (existing && existing.is_active === 0) {
    db.prepare(`
      UPDATE equipments SET
        cdd = ?, logomarca = ?, modelo = ?, etiqueta = ?, status = ?, condicao = ?,
        descricao = ?, endereco = ?, patrimonio = ?, voltagem = ?, nf = ?, os = ?, hu = ?,
        contrato = ?, sta = ?, data_estoque = ?, data_fabricacao = ?,
        custom_fields_json = ?, is_active = 1, updated_at = ?, updated_by = ?
      WHERE rg = ?
    `).run(
      String(body.cdd || ''),
      String(body.logomarca || ''),
      String(body.modelo || ''),
      String(body.etiqueta || ''),
      String(body.status || 'Disponível'),
      String(body.condicao || 'Em manutenção'),
      String(body.descricao || ''),
      String(body.endereco || ''),
      String(body.patrimonio || ''),
      String(body.voltagem || ''),
      String(body.nf || ''),
      String(body.os || ''),
      String(body.hu || ''),
      String(body.contrato || 'AMBEV'),
      String(body.sta || 'REFRIMAXX - BRASÍLIA'),
      String(body.data_estoque || now.slice(0, 10).split('-').reverse().join('/')),
      String(body.data_fabricacao || ''),
      JSON.stringify(body.custom_fields || {}),
      now,
      req.user!.full_name,
      rg
    );
  } else {
    db.prepare(`
      INSERT INTO equipments (
        rg, cdd, logomarca, modelo, etiqueta, status, condicao, sta, data_estoque, hu,
        contrato, nf, os, descricao, endereco, quantidade, reservado, saldo, data_fabricacao,
        patrimonio, voltagem, legenda, cliente_nacional, canal, conectividade,
        logsmart_raw_json, tec_overrides_json, locked_fields_json, custom_fields_json,
        is_active, created_at, updated_at, updated_by
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, 1, 0, 1, ?,
        ?, ?, ?, ?, ?, ?,
        '{}', '{}', '[]', ?,
        1, ?, ?, ?
      )
    `).run(
      rg,
      String(body.cdd || ''),
      String(body.logomarca || ''),
      String(body.modelo || ''),
      String(body.etiqueta || ''),
      String(body.status || 'Disponível'),
      String(body.condicao || 'Em manutenção'),
      String(body.sta || 'REFRIMAXX - BRASÍLIA'),
      String(body.data_estoque || now.slice(0, 10).split('-').reverse().join('/')),
      String(body.hu || ''),
      String(body.contrato || 'AMBEV'),
      String(body.nf || ''),
      String(body.os || ''),
      String(body.descricao || ''),
      String(body.endereco || ''),
      String(body.data_fabricacao || ''),
      String(body.patrimonio || ''),
      String(body.voltagem || ''),
      String(body.legenda || ''),
      String(body.cliente_nacional || 'Não'),
      String(body.canal || 'Off'),
      String(body.conectividade || 'Não'),
      JSON.stringify(body.custom_fields || {}),
      now,
      now,
      req.user!.full_name
    );
  }

  db.prepare(`
    INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
    VALUES (?, 'CADASTRO_MANUAL', 'Equipamento cadastrado manualmente no TEC', ?, ?, ?, ?)
  `).run(rg, JSON.stringify({ cdd: body.cdd, status: body.status }), req.user!.id, req.user!.full_name, now);

  broadcastSync('equipments', 'create', rg, req.user!.full_name);
  res.status(201).json({ rg });
});

// Single equipment technical sheet
app.get('/api/equipments/:rg', authenticateMiddleware, requirePermission('view_stock'), (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const rg = decodeURIComponent(String(req.params.rg));
  const equipment = db.prepare('SELECT * FROM equipments WHERE rg = ?').get(rg);
  if (!equipment) {
    res.status(404).json({ error: `Equipamento RG ${rg} não encontrado.` });
    return;
  }

  const observations = db
    .prepare('SELECT * FROM observations WHERE equipment_rg = ? ORDER BY created_at DESC, id DESC')
    .all(rg);
  const movements = db
    .prepare('SELECT * FROM movement_logs WHERE equipment_rg = ? ORDER BY created_at DESC, id DESC LIMIT 100')
    .all(rg);
  const attachments = db
    .prepare('SELECT * FROM attachments WHERE equipment_rg = ? ORDER BY created_at DESC, id DESC')
    .all(rg);
  const fiscalRecords = db
    .prepare('SELECT * FROM fiscal_records WHERE equipment_rg = ? ORDER BY nf_type ASC, created_at DESC')
    .all(rg);
  const inventoryHistory = db
    .prepare(`
      SELECT s.*, i.code as inventory_code, i.title as inventory_title, i.inventory_type
      FROM inventory_scans s
      JOIN inventories i ON i.id = s.inventory_id
      WHERE s.rg = ?
      ORDER BY s.scanned_at DESC
    `)
    .all(rg);

  res.json({
    equipment,
    observations,
    movements,
    attachments,
    fiscalRecords,
    inventoryHistory,
  });
});

// Update single equipment
const EDITABLE_EQUIP_FIELDS = [
  'cdd',
  'logomarca',
  'modelo',
  'etiqueta',
  'status',
  'condicao',
  'sta',
  'data_estoque',
  'hu',
  'contrato',
  'nf',
  'os',
  'descricao',
  'endereco',
  'quantidade',
  'reservado',
  'saldo',
  'data_fabricacao',
  'patrimonio',
  'voltagem',
  'legenda',
  'cliente_nacional',
  'canal',
  'conectividade',
  'tag_type',
  'tag_comment',
  'tag_highlight',
];

app.put('/api/equipments/:rg', authenticateMiddleware, requirePermission('edit_stock'), (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const rg = decodeURIComponent(String(req.params.rg));
  const existing = db.prepare('SELECT * FROM equipments WHERE rg = ?').get(rg) as Record<string, unknown> | undefined;
  if (!existing) {
    res.status(404).json({ error: `Equipamento RG ${rg} não encontrado.` });
    return;
  }

  const body = req.body as Record<string, unknown>;
  let overrides: Record<string, unknown> = {};
  let lockedFields: string[] = [];
  let customFields: Record<string, unknown> = {};
  try {
    overrides = JSON.parse(String(existing.tec_overrides_json || '{}'));
    lockedFields = JSON.parse(String(existing.locked_fields_json || '[]'));
    customFields = JSON.parse(String(existing.custom_fields_json || '{}'));
  } catch {
    // ignore parse failures
  }

  const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
  const setClauses: string[] = [];
  const params: unknown[] = [];

  for (const field of EDITABLE_EQUIP_FIELDS) {
    if (body[field] === undefined) continue;
    const prev = existing[field];
    const nextVal = body[field];
    if (String(prev ?? '') !== String(nextVal ?? '')) {
      changes.push({ field, from: prev, to: nextVal });
      setClauses.push(`${field} = ?`);
      params.push(nextVal);
      overrides[field] = nextVal;
      if (body.lockOverrides !== false && !lockedFields.includes(field)) {
        lockedFields.push(field);
      }
    }
  }

  if (body.custom_fields && typeof body.custom_fields === 'object') {
    customFields = { ...customFields, ...(body.custom_fields as Record<string, unknown>) };
    setClauses.push('custom_fields_json = ?');
    params.push(JSON.stringify(customFields));
  }

  if (Array.isArray(body.locked_fields)) {
    lockedFields = body.locked_fields.map(String);
  }

  const now = new Date().toISOString();
  setClauses.push('tec_overrides_json = ?', 'locked_fields_json = ?', 'updated_at = ?', 'updated_by = ?');
  params.push(JSON.stringify(overrides), JSON.stringify(lockedFields), now, req.user!.full_name, rg);

  db.prepare(`UPDATE equipments SET ${setClauses.join(', ')} WHERE rg = ?`).run(...params);

  if (changes.length > 0) {
    const summaryText = changes.map((c) => `${c.field}: "${c.from}" -> "${c.to}"`).join('; ');
    db.prepare(`
      INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
      VALUES (?, 'EDICAO_TEC', ?, ?, ?, ?, ?)
    `).run(rg, summaryText, JSON.stringify(changes), req.user!.id, req.user!.full_name, now);
  }

  broadcastSync('equipments', 'update', rg, req.user!.full_name);
  res.json({ ok: true, changes });
});

// Batch edit equipments
app.post('/api/equipments/batch-update', authenticateMiddleware, requirePermission('batch_edit'), (req: AuthenticatedRequest, res) => {
  const { rgs, updates, observation } = req.body as {
    rgs?: string[];
    updates?: Record<string, string>;
    observation?: string;
  };
  if (!Array.isArray(rgs) || rgs.length === 0) {
    res.status(400).json({ error: 'Selecione ao menos um equipamento.' });
    return;
  }

  const db = getDb();
  const now = new Date().toISOString();
  const allowedBatch = ['status', 'condicao', 'cdd', 'endereco', 'logomarca'];
  const fieldsToApply = Object.entries(updates || {}).filter(
    ([k, v]) => allowedBatch.includes(k) && v !== undefined && String(v).trim() !== ''
  );

  if (fieldsToApply.length === 0 && !observation?.trim()) {
    res.status(400).json({ error: 'Nenhuma alteração informada para edição em lote.' });
    return;
  }

  const tx = db.transaction(() => {
    for (const rg of rgs) {
      const existing = db.prepare('SELECT * FROM equipments WHERE rg = ? AND is_active = 1').get(rg) as
        | Record<string, unknown>
        | undefined;
      if (!existing) continue;

      if (fieldsToApply.length > 0) {
        let lockedFields: string[] = [];
        let overrides: Record<string, unknown> = {};
        try {
          lockedFields = JSON.parse(String(existing.locked_fields_json || '[]'));
          overrides = JSON.parse(String(existing.tec_overrides_json || '{}'));
        } catch {
          // ignore
        }
        const sets: string[] = [];
        const params: unknown[] = [];
        const desc: string[] = [];
        for (const [k, v] of fieldsToApply) {
          sets.push(`${k} = ?`);
          params.push(v);
          overrides[k] = v;
          if (!lockedFields.includes(k)) lockedFields.push(k);
          desc.push(`${k}: "${existing[k]}" -> "${v}"`);
        }
        sets.push('tec_overrides_json = ?', 'locked_fields_json = ?', 'updated_at = ?', 'updated_by = ?');
        params.push(JSON.stringify(overrides), JSON.stringify(lockedFields), now, req.user!.full_name, rg);
        db.prepare(`UPDATE equipments SET ${sets.join(', ')} WHERE rg = ?`).run(...params);

        db.prepare(`
          INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
          VALUES (?, 'EDICAO_LOTE', ?, ?, ?, ?, ?)
        `).run(rg, desc.join('; '), JSON.stringify(updates), req.user!.id, req.user!.full_name, now);
      }

      if (observation && observation.trim()) {
        db.prepare(`
          INSERT INTO observations (equipment_rg, content, author_id, author_name, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(rg, observation.trim(), req.user!.id, req.user!.full_name, now);
      }
    }
  });

  tx();
  broadcastSync('equipments', 'batch_update', rgs.length, req.user!.full_name);
  res.json({ ok: true, count: rgs.length });
});

// Batch mark / comment / color highlight equipments
app.post(
  '/api/equipments/batch-mark',
  authenticateMiddleware,
  requireAnyPermission(['edit_stock', 'batch_edit']),
  (req: AuthenticatedRequest, res) => {
    const { rgs, tag_type, tag_comment, tag_highlight } = req.body as {
      rgs?: string[];
      tag_type?: string;
      tag_comment?: string;
      tag_highlight?: boolean | number;
    };
    if (!Array.isArray(rgs) || rgs.length === 0) {
      res.status(400).json({ error: 'Selecione ao menos um equipamento.' });
      return;
    }

    const cleanTag = String(tag_type || '').trim();
    const cleanComment = cleanTag ? String(tag_comment || '').trim() : '';
    const highlightVal = cleanTag && (tag_highlight === true || tag_highlight === 1) ? 1 : 0;
    const now = new Date().toISOString();
    const db = getDb();

    const upd = db.prepare(`
      UPDATE equipments
      SET tag_type = ?, tag_comment = ?, tag_highlight = ?, updated_at = ?, updated_by = ?
      WHERE rg = ?
    `);
    const insLog = db.prepare(`
      INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
      VALUES (?, 'MARCACAO_LOTE', ?, ?, ?, ?, ?)
    `);

    const tx = db.transaction(() => {
      for (const rg of rgs) {
        upd.run(cleanTag, cleanComment, highlightVal, now, req.user!.full_name, rg);
        insLog.run(
          rg,
          cleanTag
            ? `Marcação aplicada: ${cleanTag}${cleanComment ? ` — ${cleanComment}` : ''}`
            : 'Marcação removida do equipamento',
          JSON.stringify({ tag_type: cleanTag, tag_comment: cleanComment, tag_highlight: highlightVal }),
          req.user!.id,
          req.user!.full_name,
          now
        );
      }
    });

    tx();
    broadcastSync('equipments', 'batch_mark', rgs.length, req.user!.full_name);
    res.json({ ok: true, count: rgs.length });
  }
);

// Batch delete equipments directly from stock dashboard
app.post(
  '/api/equipments/batch-delete',
  authenticateMiddleware,
  requireAnyPermission(['edit_stock', 'batch_edit']),
  (req: AuthenticatedRequest, res) => {
    const { rgs } = req.body as { rgs?: string[] };
    if (!Array.isArray(rgs) || rgs.length === 0) {
      res.status(400).json({ error: 'Selecione ao menos um equipamento para excluir.' });
      return;
    }

    const db = getDb();
    const now = new Date().toISOString();
    const delStmt = db.prepare('DELETE FROM equipments WHERE rg = ?');
    const logStmt = db.prepare(`
      INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
      VALUES (?, 'EXCLUSAO_LOTE', 'Equipamento excluído diretamente pelo painel de estoque', '{}', ?, ?, ?)
    `);

    let deletedCount = 0;
    const tx = db.transaction(() => {
      for (const rg of rgs) {
        const info = delStmt.run(rg);
        if (info.changes > 0) {
          deletedCount++;
          logStmt.run(rg, req.user!.id, req.user!.full_name, now);
        }
      }
    });

    tx();
    broadcastSync('equipments', 'batch_delete', deletedCount, req.user!.full_name);
    res.json({ ok: true, deletedCount });
  }
);

// Add unlimited observation
app.post('/api/equipments/:rg/observations', authenticateMiddleware, requirePermission('edit_stock'), (req: AuthenticatedRequest, res) => {
  const rg = decodeURIComponent(String(req.params.rg));
  const content = String(req.body?.content || '').trim();
  if (!content) {
    res.status(400).json({ error: 'Escreva o texto da observação.' });
    return;
  }

  const db = getDb();
  const now = new Date().toISOString();
  const info = db
    .prepare('INSERT INTO observations (equipment_rg, content, author_id, author_name, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(rg, content, req.user!.id, req.user!.full_name, now);

  db.prepare(`
    INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
    VALUES (?, 'OBSERVACAO', ?, '{}', ?, ?, ?)
  `).run(rg, `Observação adicionada: ${content.slice(0, 120)}`, req.user!.id, req.user!.full_name, now);

  broadcastSync('equipments', 'observation', rg, req.user!.full_name);
  res.status(201).json({
    id: Number(info.lastInsertRowid),
    equipment_rg: rg,
    content,
    author_name: req.user!.full_name,
    created_at: now,
  });
});

app.put('/api/observations/:id', authenticateMiddleware, requirePermission('edit_stock'), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  const content = String(req.body?.content || '').trim();
  if (!content) {
    res.status(400).json({ error: 'Escreva o texto da observação.' });
    return;
  }
  const db = getDb();
  const existing = db.prepare('SELECT * FROM observations WHERE id = ?').get(id) as
    | { equipment_rg: string; content: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Observação não encontrada.' });
    return;
  }
  const now = new Date().toISOString();
  db.prepare('UPDATE observations SET content = ? WHERE id = ?').run(content, id);
  db.prepare(`
    INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
    VALUES (?, 'OBSERVACAO_EDITADA', ?, '{}', ?, ?, ?)
  `).run(existing.equipment_rg, `Observação editada: ${content.slice(0, 120)}`, req.user!.id, req.user!.full_name, now);

  broadcastSync('equipments', 'observation_update', existing.equipment_rg, req.user!.full_name);
  res.json({ ok: true });
});

app.delete('/api/observations/:id', authenticateMiddleware, requirePermission('edit_stock'), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare('SELECT * FROM observations WHERE id = ?').get(id) as
    | { equipment_rg: string; content: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Observação não encontrada.' });
    return;
  }
  const now = new Date().toISOString();
  db.prepare('DELETE FROM observations WHERE id = ?').run(id);
  db.prepare(`
    INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
    VALUES (?, 'OBSERVACAO_EXCLUIDA', ?, '{}', ?, ?, ?)
  `).run(existing.equipment_rg, `Observação excluída: ${existing.content.slice(0, 100)}`, req.user!.id, req.user!.full_name, now);

  broadcastSync('equipments', 'observation_delete', existing.equipment_rg, req.user!.full_name);
  res.json({ ok: true });
});

// Attachments (JPG, JPEG, PNG, PDF, XML)
app.post(
  '/api/equipments/:rg/attachments',
  authenticateMiddleware,
  requirePermission('manage_attachments'),
  uploadMemory.array('files', 20),
  (req: AuthenticatedRequest, res) => {
    const rg = decodeURIComponent(String(req.params.rg));
    const category = String(req.body?.category || 'DOCUMENTO').toUpperCase();
    const files = (req.files as Express.Multer.File[]) || [];
    if (files.length === 0) {
      res.status(400).json({ error: 'Nenhum arquivo enviado.' });
      return;
    }

    const allowedExt = new Set(['.jpg', '.jpeg', '.png', '.pdf', '.xml']);
    const paths = ensureTecDirectories();
    const db = getDb();
    const now = new Date().toISOString();
    const saved: Array<Record<string, unknown>> = [];

    for (const file of files) {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!allowedExt.has(ext)) {
        res.status(400).json({ error: `Extensão não permitida (${file.originalname}). Aceitos: JPG, JPEG, PNG, PDF, XML.` });
        return;
      }

      const isPhoto = category === 'FOTO' || ['.jpg', '.jpeg', '.png'].includes(ext);
      const baseFolder = isPhoto ? paths.fotografias : paths.documentos;
      const folderPrefix = isPhoto ? 'fotografias' : 'documentos';
      const safeRg = rg.replace(/[^a-zA-Z0-9_-]/g, '_');
      const rgFolder = path.join(baseFolder, safeRg);
      fs.mkdirSync(rgFolder, { recursive: true });

      const storedName = `${Date.now()}_${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const absTarget = path.join(rgFolder, storedName);
      fs.writeFileSync(absTarget, file.buffer);

      const relPath = `${folderPrefix}/${safeRg}/${storedName}`;
      const info = db
        .prepare(`
          INSERT INTO attachments (equipment_rg, category, original_name, stored_name, rel_path, mime_type, size_bytes, uploaded_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          rg,
          category,
          file.originalname,
          storedName,
          relPath,
          file.mimetype || 'application/octet-stream',
          file.size,
          req.user!.full_name,
          now
        );

      saved.push({
        id: Number(info.lastInsertRowid),
        equipment_rg: rg,
        category,
        original_name: file.originalname,
        rel_path: relPath,
        mime_type: file.mimetype,
        size_bytes: file.size,
        uploaded_by: req.user!.full_name,
        created_at: now,
      });
    }

    db.prepare(`
      INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
      VALUES (?, 'ANEXO', ?, '{}', ?, ?, ?)
    `).run(rg, `${files.length} arquivo(s) anexado(s) (${category})`, req.user!.id, req.user!.full_name, now);

    broadcastSync('attachments', 'upload', rg, req.user!.full_name);
    res.status(201).json({ attachments: saved });
  }
);

app.get('/api/attachments/:id/file', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM attachments WHERE id = ?').get(Number(req.params.id)) as
    | {
        id: number;
        original_name: string;
        rel_path: string;
        mime_type: string;
      }
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'Arquivo não encontrado.' });
    return;
  }
  const paths = getTecPaths();
  const abs = resolveSafeSubpath(paths.root, row.rel_path);
  if (!fs.existsSync(abs)) {
    res.status(404).json({ error: 'Arquivo físico ausente no servidor.' });
    return;
  }

  const download = req.query.download === '1';
  res.setHeader('Content-Type', row.mime_type || 'application/octet-stream');
  res.setHeader(
    'Content-Disposition',
    `${download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(row.original_name)}"`
  );
  fs.createReadStream(abs).pipe(res);
});

app.delete('/api/attachments/:id', authenticateMiddleware, requirePermission('manage_attachments'), (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM attachments WHERE id = ?').get(id) as
    | { equipment_rg: string; rel_path: string; original_name: string }
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'Anexo não encontrado.' });
    return;
  }
  const paths = getTecPaths();
  try {
    const abs = resolveSafeSubpath(paths.root, row.rel_path);
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
  } catch {
    // ignore unlink issues
  }
  db.prepare('DELETE FROM attachments WHERE id = ?').run(id);
  broadcastSync('attachments', 'delete', row.equipment_rg, req.user!.full_name);
  res.json({ ok: true });
});

// Fiscal records (NF de Retorno & NF de Armazenagem)
app.post('/api/equipments/:rg/fiscal', authenticateMiddleware, requirePermission('manage_fiscal'), (req: AuthenticatedRequest, res) => {
  const rg = decodeURIComponent(String(req.params.rg));
  const { nf_type, nf_number, access_key, issue_date, status, notes, pdf_attachment_id, xml_attachment_id } = req.body as {
    nf_type: 'RETORNO' | 'ARMAZENAGEM';
    nf_number?: string;
    access_key?: string;
    issue_date?: string;
    status?: string;
    notes?: string;
    pdf_attachment_id?: number | null;
    xml_attachment_id?: number | null;
  };

  if (nf_type !== 'RETORNO' && nf_type !== 'ARMAZENAGEM') {
    res.status(400).json({ error: 'Tipo de NF inválido. Use RETORNO ou ARMAZENAGEM.' });
    return;
  }

  const db = getDb();
  const now = new Date().toISOString();
  const info = db
    .prepare(`
      INSERT INTO fiscal_records (
        equipment_rg, nf_type, nf_number, access_key, issue_date, status, notes,
        pdf_attachment_id, xml_attachment_id, updated_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      rg,
      nf_type,
      String(nf_number || '').trim(),
      String(access_key || '').trim(),
      String(issue_date || '').trim(),
      String(status || 'Pendente'),
      String(notes || '').trim(),
      pdf_attachment_id ?? null,
      xml_attachment_id ?? null,
      req.user!.full_name,
      now,
      now
    );

  db.prepare(`
    INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
    VALUES (?, 'FISCAL', ?, ?, ?, ?, ?)
  `).run(
    rg,
    `NF ${nf_type} #${nf_number || 'S/N'} (${status || 'Pendente'}) registrada`,
    JSON.stringify({ nf_type, nf_number, status }),
    req.user!.id,
    req.user!.full_name,
    now
  );

  broadcastSync('fiscal', 'create', rg, req.user!.full_name);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

app.put('/api/fiscal/:id', authenticateMiddleware, requirePermission('manage_fiscal'), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare('SELECT * FROM fiscal_records WHERE id = ?').get(id) as
    | { equipment_rg: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Registro fiscal não encontrado.' });
    return;
  }

  const { nf_number, access_key, issue_date, status, notes, pdf_attachment_id, xml_attachment_id } = req.body as Record<string, unknown>;
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE fiscal_records SET
      nf_number = COALESCE(?, nf_number),
      access_key = COALESCE(?, access_key),
      issue_date = COALESCE(?, issue_date),
      status = COALESCE(?, status),
      notes = COALESCE(?, notes),
      pdf_attachment_id = COALESCE(?, pdf_attachment_id),
      xml_attachment_id = COALESCE(?, xml_attachment_id),
      updated_by = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    nf_number !== undefined ? String(nf_number) : null,
    access_key !== undefined ? String(access_key) : null,
    issue_date !== undefined ? String(issue_date) : null,
    status !== undefined ? String(status) : null,
    notes !== undefined ? String(notes) : null,
    pdf_attachment_id !== undefined ? pdf_attachment_id : null,
    xml_attachment_id !== undefined ? xml_attachment_id : null,
    req.user!.full_name,
    now,
    id
  );

  broadcastSync('fiscal', 'update', existing.equipment_rg, req.user!.full_name);
  res.json({ ok: true });
});

app.delete('/api/fiscal/:id', authenticateMiddleware, requirePermission('manage_fiscal'), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  const db = getDb();
  const existing = db.prepare('SELECT equipment_rg FROM fiscal_records WHERE id = ?').get(id) as
    | { equipment_rg: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Registro fiscal não encontrado.' });
    return;
  }
  db.prepare('DELETE FROM fiscal_records WHERE id = ?').run(id);
  broadcastSync('fiscal', 'delete', existing.equipment_rg, req.user!.full_name);
  res.json({ ok: true });
});

// Log Smart Imports & Conference
app.get('/api/imports', authenticateMiddleware, requirePermission('view_stock'), (_req, res) => {
  const db = getDb();
  const now = new Date().toISOString();
  // Auto-heal versions that have zero pending diffs but remained EM_CONFERENCIA or PARCIAL
  db.prepare(`
    UPDATE import_versions
    SET status = 'APROVADA', approved_at = COALESCE(approved_at, ?)
    WHERE status != 'APROVADA'
      AND (SELECT COUNT(*) FROM import_diffs d WHERE d.version_id = import_versions.id AND d.resolution = 'PENDENTE') = 0
  `).run(now);

  const versions = db
    .prepare(`
      SELECT v.*,
        (SELECT COUNT(*) FROM import_diffs d WHERE d.version_id = v.id AND d.resolution = 'PENDENTE') as pending_count
      FROM import_versions v
      ORDER BY v.version_number DESC
    `)
    .all();
  res.json({ versions });
});

app.post(
  '/api/imports/upload',
  authenticateMiddleware,
  requirePermission('import_logsmart'),
  uploadMemory.single('file'),
  (req: AuthenticatedRequest, res) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'Selecione uma planilha .xlsx, .xls ou .csv do Log Smart.' });
      return;
    }

    try {
      const db = getDb();
      const result = createLogSmartImportVersion(db, file.buffer, file.originalname, req.user!.full_name);
      broadcastSync('imports', 'upload', result.versionId, req.user!.full_name);
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erro ao processar planilha.' });
    }
  }
);

app.get('/api/imports/:versionId/diffs', authenticateMiddleware, requirePermission('view_stock'), (req, res) => {
  const versionId = Number(req.params.versionId);
  const diffType = String(req.query.diffType || '').trim();
  const resolution = String(req.query.resolution || '').trim();
  const db = getDb();

  const version = db.prepare('SELECT * FROM import_versions WHERE id = ?').get(versionId);
  if (!version) {
    res.status(404).json({ error: 'Versão de importação não encontrada.' });
    return;
  }

  const where = ['version_id = ?'];
  const params: unknown[] = [versionId];
  if (diffType && diffType !== 'TODOS') {
    where.push('diff_type = ?');
    params.push(diffType);
  }
  if (resolution && resolution !== 'TODOS') {
    where.push('resolution = ?');
    params.push(resolution);
  }

  const diffs = db
    .prepare(`SELECT * FROM import_diffs WHERE ${where.join(' AND ')} ORDER BY id ASC`)
    .all(...params);

  res.json({ version, diffs });
});

app.post('/api/imports/diffs/:diffId/resolve', authenticateMiddleware, requirePermission('approve_import'), (req: AuthenticatedRequest, res) => {
  const diffId = Number(req.params.diffId);
  const { resolution } = req.body as {
    resolution: 'ACEITAR' | 'REJEITAR_MANTER_TEC' | 'CONFIRMAR_SAIDA' | 'MANTER_CADASTRO' | 'INVESTIGAR';
  };
  try {
    resolveImportDiff(getDb(), diffId, resolution, req.user!.id, req.user!.full_name);
    broadcastSync('imports', 'resolve', diffId, req.user!.full_name);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Falha ao aplicar decisão.' });
  }
});

app.post('/api/imports/:versionId/batch-resolve', authenticateMiddleware, requirePermission('approve_import'), (req: AuthenticatedRequest, res) => {
  const versionId = Number(req.params.versionId);
  const { diffIds, resolution } = req.body as {
    diffIds?: number[];
    resolution: 'ACEITAR' | 'REJEITAR_MANTER_TEC' | 'CONFIRMAR_SAIDA' | 'MANTER_CADASTRO' | 'INVESTIGAR';
  };
  const db = getDb();
  const ids =
    Array.isArray(diffIds) && diffIds.length > 0
      ? diffIds
      : (
          db
            .prepare("SELECT id FROM import_diffs WHERE version_id = ? AND resolution = 'PENDENTE'")
            .all(versionId) as Array<{ id: number }>
        ).map((r) => r.id);

  for (const id of ids) {
    resolveImportDiff(db, id, resolution, req.user!.id, req.user!.full_name);
  }

  broadcastSync('imports', 'batch_resolve', versionId, req.user!.full_name);
  res.json({ ok: true, count: ids.length });
});

app.post('/api/imports/:versionId/approve-all', authenticateMiddleware, requirePermission('approve_import'), (req: AuthenticatedRequest, res) => {
  const versionId = Number(req.params.versionId);
  const { absentAction } = (req.body || {}) as { absentAction?: 'MANTER_CADASTRO' | 'CONFIRMAR_SAIDA' };
  const resolvedCount = approveAllImportVersionDiffs(
    getDb(),
    versionId,
    absentAction === 'CONFIRMAR_SAIDA' ? 'CONFIRMAR_SAIDA' : 'MANTER_CADASTRO',
    req.user!.id,
    req.user!.full_name
  );
  broadcastSync('imports', 'approve_all', versionId, req.user!.full_name);
  broadcastSync('equipments', 'import_approve', versionId, req.user!.full_name);
  res.json({ ok: true, resolvedCount });
});

// Inventory module (Semanal / Trimestral / Especial)
app.get('/api/inventories', authenticateMiddleware, requirePermission('view_stock'), (_req, res) => {
  const db = getDb();
  const sessions = db
    .prepare(`
      SELECT i.*,
        (SELECT COUNT(DISTINCT s.rg) FROM inventory_scans s WHERE s.inventory_id = i.id AND s.scan_status = 'ENCONTRADO') as found_count,
        (SELECT COUNT(*) FROM inventory_scans s WHERE s.inventory_id = i.id AND s.scan_status = 'NAO_CADASTRADO') as unregistered_count,
        (SELECT COUNT(*) FROM inventory_scans s WHERE s.inventory_id = i.id) as total_scans
      FROM inventories i
      ORDER BY i.id DESC
    `)
    .all();
  res.json({ inventories: sessions });
});

app.post('/api/inventories', authenticateMiddleware, requirePermission('run_inventory'), (req: AuthenticatedRequest, res) => {
  const { title, inventory_type, cdd_filter, responsible_name, participants, notes } = req.body as {
    title?: string;
    inventory_type?: string;
    cdd_filter?: string;
    responsible_name?: string;
    participants?: string[];
    notes?: string;
  };
  const db = getDb();
  const cdd = cdd_filter && cdd_filter.trim() ? cdd_filter.trim() : 'TODOS';
  const expectedCount = (
    cdd === 'TODOS'
      ? db.prepare('SELECT COUNT(*) as c FROM equipments WHERE is_active = 1').get()
      : db.prepare('SELECT COUNT(*) as c FROM equipments WHERE is_active = 1 AND cdd = ?').get(cdd)
  ) as { c: number };

  const now = new Date();
  const code = `INV-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;

  const info = db
    .prepare(`
      INSERT INTO inventories (
        code, title, inventory_type, cdd_filter, status, responsible_name, participants_json,
        expected_count, notes, created_by, created_at
      ) VALUES (?, ?, ?, ?, 'ABERTO', ?, ?, ?, ?, ?, ?)
    `)
    .run(
      code,
      (title || `Inventário ${inventory_type || 'SEMANAL'}`).trim(),
      inventory_type || 'SEMANAL',
      cdd,
      (responsible_name || req.user!.full_name).trim(),
      JSON.stringify(Array.isArray(participants) && participants.length > 0 ? participants : [req.user!.full_name]),
      expectedCount.c,
      String(notes || '').trim(),
      req.user!.full_name,
      now.toISOString()
    );

  const id = Number(info.lastInsertRowid);
  broadcastSync('inventories', 'create', id, req.user!.full_name);
  res.status(201).json({ id, code });
});

app.get('/api/inventories/:id', authenticateMiddleware, requirePermission('view_stock'), (req, res) => {
  const id = Number(req.params.id);
  const db = getDb();
  const inv = db.prepare('SELECT * FROM inventories WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!inv) {
    res.status(404).json({ error: 'Inventário não encontrado.' });
    return;
  }

  const cddFilter = String(inv.cdd_filter || 'TODOS');
  const expectedEquipments = (
    cddFilter === 'TODOS'
      ? db.prepare('SELECT id, rg, cdd, logomarca, modelo, etiqueta, status, condicao FROM equipments WHERE is_active = 1 ORDER BY cdd, rg').all()
      : db
          .prepare('SELECT id, rg, cdd, logomarca, modelo, etiqueta, status, condicao FROM equipments WHERE is_active = 1 AND cdd = ? ORDER BY rg')
          .all(cddFilter)
  ) as Array<Record<string, unknown>>;

  const scans = db
    .prepare('SELECT * FROM inventory_scans WHERE inventory_id = ? ORDER BY scanned_at DESC, id DESC')
    .all(id) as Array<Record<string, unknown>>;

  const scannedRgSet = new Set<string>();
  const duplicateAttempts: string[] = [];
  for (const s of scans) {
    const rg = String(s.rg);
    if (scannedRgSet.has(rg)) duplicateAttempts.push(rg);
    scannedRgSet.add(rg);
  }

  const missingEquipments = expectedEquipments.filter((eq) => !scannedRgSet.has(String(eq.rg)));
  const foundEquipments = expectedEquipments.filter((eq) => scannedRgSet.has(String(eq.rg)));
  const unregisteredScans = scans.filter((s) => s.scan_status === 'NAO_CADASTRADO');

  res.json({
    inventory: inv,
    stats: {
      expected: expectedEquipments.length,
      found: foundEquipments.length,
      missing: missingEquipments.length,
      unregistered: unregisteredScans.length,
      duplicates: duplicateAttempts.length,
    },
    scans,
    missingEquipments,
    foundEquipments,
    unregisteredScans,
  });
});

app.put('/api/inventories/:id/status', authenticateMiddleware, requirePermission('run_inventory'), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  const { status } = req.body as { status: 'ABERTO' | 'PAUSADO' | 'EM_CONFERENCIA' | 'CONCLUIDO' };
  const db = getDb();
  const now = new Date().toISOString();

  if (status === 'PAUSADO') {
    db.prepare('UPDATE inventories SET status = ?, paused_at = ? WHERE id = ?').run(status, now, id);
  } else if (status === 'CONCLUIDO') {
    db.prepare('UPDATE inventories SET status = ?, closed_at = ? WHERE id = ?').run(status, now, id);
  } else {
    db.prepare('UPDATE inventories SET status = ? WHERE id = ?').run(status, id);
  }

  broadcastSync('inventories', 'status', id, req.user!.full_name);
  res.json({ ok: true });
});

app.post('/api/inventories/:id/scan', authenticateMiddleware, requirePermission('run_inventory'), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  const { rg, read_method, found_cdd, notes } = req.body as {
    rg?: string;
    read_method?: 'CODIGO_BARRAS' | 'OCR' | 'MANUAL';
    found_cdd?: string;
    notes?: string;
  };
  const cleanCode = String(rg || '').trim();
  if (!cleanCode) {
    res.status(400).json({ error: 'Informe o RG ou código de etiqueta lido.' });
    return;
  }

  const db = getDb();
  const inv = db.prepare('SELECT * FROM inventories WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!inv) {
    res.status(404).json({ error: 'Sessão de inventário não encontrada.' });
    return;
  }
  if (inv.status !== 'ABERTO') {
    res.status(400).json({ error: `Inventário está em status "${inv.status}". Reabra para continuar bipando.` });
    return;
  }

  // Lookup by RG or Etiqueta
  const eq = db
    .prepare('SELECT * FROM equipments WHERE is_active = 1 AND (rg = ? OR etiqueta = ?)')
    .get(cleanCode, cleanCode) as Record<string, unknown> | undefined;
  const resolvedRg = eq ? String(eq.rg) : cleanCode;

  const existingScan = db
    .prepare('SELECT * FROM inventory_scans WHERE inventory_id = ? AND rg = ?')
    .get(id, resolvedRg) as Record<string, unknown> | undefined;

  if (existingScan) {
    res.status(409).json({
      duplicate: true,
      error: `Equipamento RG ${resolvedRg} já foi bipado neste inventário por ${existingScan.scanned_by} em ${new Date(String(existingScan.scanned_at)).toLocaleString('pt-BR')}.`,
      existingScan,
      equipment: eq || null,
    });
    return;
  }

  const now = new Date().toISOString();
  const scanStatus = eq
    ? inv.cdd_filter !== 'TODOS' && String(eq.cdd) !== String(inv.cdd_filter)
      ? 'DIVERGENTE'
      : 'ENCONTRADO'
    : 'NAO_CADASTRADO';

  const info = db
    .prepare(`
      INSERT INTO inventory_scans (inventory_id, rg, scan_status, read_method, found_cdd, notes, scanned_by, scanned_at, resolved_action)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDENTE')
    `)
    .run(
      id,
      resolvedRg,
      scanStatus,
      read_method || 'MANUAL',
      found_cdd || (eq ? String(eq.cdd) : ''),
      String(notes || '').trim(),
      req.user!.full_name,
      now
    );

  if (eq) {
    db.prepare(`
      INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
      VALUES (?, 'INVENTARIO_LEITURA', ?, ?, ?, ?, ?)
    `).run(
      resolvedRg,
      `Confirmado no inventário ${inv.code} (${read_method || 'MANUAL'})`,
      JSON.stringify({ inventory_id: id, scanStatus }),
      req.user!.id,
      req.user!.full_name,
      now
    );
  }

  broadcastSync('inventories', 'scan', id, req.user!.full_name);
  res.status(201).json({
    scanId: Number(info.lastInsertRowid),
    rg: resolvedRg,
    scanStatus,
    equipment: eq || null,
  });
});

app.post('/api/inventories/:id/apply-conference', authenticateMiddleware, requirePermission('approve_inventory'), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  const { registerUnregistered, markMissingAsInvestigate } = req.body as {
    registerUnregistered?: boolean;
    markMissingAsInvestigate?: boolean;
  };
  const db = getDb();
  const inv = db.prepare('SELECT * FROM inventories WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!inv) {
    res.status(404).json({ error: 'Inventário não encontrado.' });
    return;
  }

  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    if (registerUnregistered) {
      const unreg = db
        .prepare("SELECT * FROM inventory_scans WHERE inventory_id = ? AND scan_status = 'NAO_CADASTRADO' AND resolved_action = 'PENDENTE'")
        .all(id) as Array<Record<string, unknown>>;
      for (const s of unreg) {
        const rg = String(s.rg);
        const exists = db.prepare('SELECT id FROM equipments WHERE rg = ?').get(rg);
        if (!exists) {
          db.prepare(`
            INSERT INTO equipments (rg, cdd, logomarca, modelo, etiqueta, status, condicao, is_active, created_at, updated_at, updated_by)
            VALUES (?, ?, 'NÃO INFORMADO', 'CADASTRADO VIA INVENTÁRIO', '', 'Disponível', 'Em manutenção', 1, ?, ?, ?)
          `).run(rg, String(s.found_cdd || inv.cdd_filter || 'CDD GAMA'), now, now, req.user!.full_name);
        }
        db.prepare("UPDATE inventory_scans SET resolved_action = 'CADASTRAR_NOVO' WHERE id = ?").run(s.id);
      }
    }

    if (markMissingAsInvestigate) {
      const cddFilter = String(inv.cdd_filter || 'TODOS');
      const expected = (
        cddFilter === 'TODOS'
          ? db.prepare('SELECT rg FROM equipments WHERE is_active = 1').all()
          : db.prepare('SELECT rg FROM equipments WHERE is_active = 1 AND cdd = ?').all(cddFilter)
      ) as Array<{ rg: string }>;
      const scannedSet = new Set(
        (db.prepare('SELECT rg FROM inventory_scans WHERE inventory_id = ?').all(id) as Array<{ rg: string }>).map((r) => r.rg)
      );
      for (const eq of expected) {
        if (!scannedSet.has(eq.rg)) {
          db.prepare(`
            INSERT INTO observations (equipment_rg, content, author_id, author_name, created_at)
            VALUES (?, ?, ?, ?, ?)
          `).run(eq.rg, `Divergência de inventário (${inv.code}): não localizado na contagem física.`, req.user!.id, req.user!.full_name, now);
        }
      }
    }

    db.prepare("UPDATE inventories SET status = 'CONCLUIDO', closed_at = ?, applied_to_stock = 1 WHERE id = ?").run(now, id);
  });

  tx();
  broadcastSync('inventories', 'conclude', id, req.user!.full_name);
  broadcastSync('equipments', 'inventory_conference', id, req.user!.full_name);
  res.json({ ok: true });
});

// Scanner quick lookup by RG / Etiqueta (works standalone or linked to inventory)
app.get('/api/scanner/lookup', authenticateMiddleware, requirePermission('view_stock'), (req, res) => {
  const code = String(req.query.code || '').trim();
  if (!code) {
    res.status(400).json({ error: 'Informe um código RG ou etiqueta.' });
    return;
  }
  const db = getDb();
  const eq = db
    .prepare('SELECT * FROM equipments WHERE is_active = 1 AND (rg = ? OR etiqueta = ?)')
    .get(code, code);
  res.json({ found: Boolean(eq), equipment: eq || null });
});

// Exit History (Histórico de Saídas)
app.get('/api/exits', authenticateMiddleware, requirePermission('view_stock'), (req, res) => {
  const q = String(req.query.q || '').trim();
  const db = getDb();
  if (q) {
    const like = `%${q}%`;
    const exits = db
      .prepare(`
        SELECT * FROM exit_history
        WHERE equipment_rg LIKE ? OR modelo LIKE ? OR logomarca LIKE ? OR responsible LIKE ? OR reason LIKE ?
        ORDER BY exit_date DESC, id DESC
      `)
      .all(like, like, like, like, like);
    res.json({ exits });
    return;
  }
  const exits = db.prepare('SELECT * FROM exit_history ORDER BY exit_date DESC, id DESC').all();
  res.json({ exits });
});

app.post('/api/equipments/:rg/exit', authenticateMiddleware, requirePermission('record_exit'), (req: AuthenticatedRequest, res) => {
  const rg = decodeURIComponent(String(req.params.rg));
  const { exit_date, responsible, reason, observations } = req.body as {
    exit_date?: string;
    responsible?: string;
    reason?: string;
    observations?: string;
  };
  if (!reason?.trim() || !responsible?.trim()) {
    res.status(400).json({ error: 'Informe responsável e motivo da saída.' });
    return;
  }

  const db = getDb();
  const eq = db.prepare('SELECT * FROM equipments WHERE rg = ? AND is_active = 1').get(rg) as
    | Record<string, unknown>
    | undefined;
  if (!eq) {
    res.status(404).json({ error: `Equipamento ativo RG ${rg} não encontrado.` });
    return;
  }

  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    db.prepare('UPDATE equipments SET is_active = 0, updated_at = ?, updated_by = ? WHERE rg = ?').run(
      now,
      req.user!.full_name,
      rg
    );
    db.prepare(`
      INSERT INTO exit_history (
        equipment_rg, cdd, logomarca, modelo, etiqueta, status_at_exit, condicao_at_exit,
        exit_date, responsible, reason, observations, snapshot_json, recorded_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rg,
      String(eq.cdd || ''),
      String(eq.logomarca || ''),
      String(eq.modelo || ''),
      String(eq.etiqueta || ''),
      String(eq.status || ''),
      String(eq.condicao || ''),
      exit_date || now.slice(0, 10),
      responsible.trim(),
      reason.trim(),
      String(observations || '').trim(),
      JSON.stringify(eq),
      req.user!.full_name,
      now
    );
    db.prepare(`
      INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
      VALUES (?, 'SAIDA_ESTOQUE', ?, ?, ?, ?, ?)
    `).run(
      rg,
      `Saída registrada por ${responsible.trim()} — Motivo: ${reason.trim()}`,
      JSON.stringify({ exit_date, responsible, reason }),
      req.user!.id,
      req.user!.full_name,
      now
    );
  });

  tx();
  broadcastSync('equipments', 'exit', rg, req.user!.full_name);
  broadcastSync('exits', 'create', rg, req.user!.full_name);
  res.json({ ok: true });
});

app.post('/api/exits/:id/restore', authenticateMiddleware, requirePermission('record_exit'), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  const db = getDb();
  const exitRow = db.prepare('SELECT * FROM exit_history WHERE id = ?').get(id) as
    | { equipment_rg: string }
    | undefined;
  if (!exitRow) {
    res.status(404).json({ error: 'Registro de saída não encontrado.' });
    return;
  }

  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    db.prepare('UPDATE equipments SET is_active = 1, updated_at = ?, updated_by = ? WHERE rg = ?').run(
      now,
      req.user!.full_name,
      exitRow.equipment_rg
    );
    db.prepare('DELETE FROM exit_history WHERE id = ?').run(id);
    db.prepare(`
      INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at)
      VALUES (?, 'RETORNO_ESTOQUE', 'Equipamento reativado ao estoque ativo a partir do Histórico de Saídas', '{}', ?, ?, ?)
    `).run(exitRow.equipment_rg, req.user!.id, req.user!.full_name, now);
  });

  tx();
  broadcastSync('equipments', 'restore_exit', exitRow.equipment_rg, req.user!.full_name);
  broadcastSync('exits', 'delete', id, req.user!.full_name);
  res.json({ ok: true });
});

// Catalogs (Status, Condição, Marca, CDD, Modelo, Campos Personalizados)
app.get('/api/catalogs', authenticateMiddleware, (_req, res) => {
  const db = getDb();
  syncEquipmentCatalogs(db);
  const rawCatalogs = db
    .prepare('SELECT * FROM catalogs WHERE is_active = 1 ORDER BY catalog_type ASC, sort_order ASC, name ASC')
    .all() as Array<{ catalog_type: string; name: string }>;

  const seen = new Set<string>();
  const catalogs = rawCatalogs.filter((c) => {
    const key = `${c.catalog_type}:${String(c.name || '').trim().toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  res.json({ catalogs });
});

app.post('/api/catalogs', authenticateMiddleware, requirePermission('manage_settings'), (req: AuthenticatedRequest, res) => {
  const { catalog_type, name, color, metadata } = req.body as {
    catalog_type: string;
    name: string;
    color?: string;
    metadata?: Record<string, unknown>;
  };
  if (!catalog_type || !name?.trim()) {
    res.status(400).json({ error: 'Informe tipo e nome do item.' });
    return;
  }
  const db = getDb();
  const info = db
    .prepare(`
      INSERT INTO catalogs (catalog_type, name, color, metadata_json, sort_order, is_active)
      VALUES (?, ?, ?, ?, 99, 1)
      ON CONFLICT(catalog_type, name) DO UPDATE SET color = excluded.color, metadata_json = excluded.metadata_json, is_active = 1
    `)
    .run(catalog_type, name.trim(), color || '#475569', JSON.stringify(metadata || {}));

  broadcastSync('catalogs', 'upsert', catalog_type, req.user!.full_name);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

app.put('/api/catalogs/:id', authenticateMiddleware, requirePermission('manage_settings'), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  const { name, color, metadata } = req.body as {
    name?: string;
    color?: string;
    metadata?: Record<string, unknown>;
  };
  const db = getDb();
  const existing = db.prepare('SELECT * FROM catalogs WHERE id = ?').get(id) as
    | { catalog_type: string; name: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Item de catálogo não encontrado.' });
    return;
  }
  db.prepare(`
    UPDATE catalogs SET
      name = COALESCE(?, name),
      color = COALESCE(?, color),
      metadata_json = COALESCE(?, metadata_json)
    WHERE id = ?
  `).run(name?.trim() || null, color || null, metadata ? JSON.stringify(metadata) : null, id);

  broadcastSync('catalogs', 'update', id, req.user!.full_name);
  res.json({ ok: true });
});

app.delete('/api/catalogs/:id', authenticateMiddleware, requirePermission('manage_settings'), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  getDb().prepare('UPDATE catalogs SET is_active = 0 WHERE id = ?').run(id);
  broadcastSync('catalogs', 'delete', id, req.user!.full_name);
  res.json({ ok: true });
});

// App Settings (Company, Theme, Inventory rules, Backup config)
app.get('/api/settings', authenticateMiddleware, (_req, res) => {
  const rows = getDb().prepare('SELECT * FROM app_settings').all() as Array<{
    key: string;
    value_json: string;
    updated_at: string;
  }>;
  const settings: Record<string, unknown> = {};
  for (const r of rows) {
    try {
      settings[r.key] = JSON.parse(r.value_json);
    } catch {
      settings[r.key] = {};
    }
  }
  res.json({ settings });
});

app.put('/api/settings/:key', authenticateMiddleware, requirePermission('manage_settings'), (req: AuthenticatedRequest, res) => {
  const key = String(req.params.key);
  const now = new Date().toISOString();
  getDb()
    .prepare(`
      INSERT INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `)
    .run(key, JSON.stringify(req.body), now);

  broadcastSync('settings', 'update', key, req.user!.full_name);
  res.json({ ok: true });
});

// Users & Permissions management
app.get('/api/users', authenticateMiddleware, requireAnyPermission(['manage_users', 'reset_user_passwords']), (_req, res) => {
  const users = getDb()
    .prepare('SELECT id, username, full_name, role, permissions_json, is_active, created_at, updated_at FROM users ORDER BY id ASC')
    .all() as Array<{
    id: number;
    username: string;
    full_name: string;
    role: UserRole;
    permissions_json: string | null;
    is_active: number;
    created_at: string;
    updated_at: string;
  }>;

  res.json({
    users: users.map((u) => ({
      ...u,
      is_active: Boolean(u.is_active),
      permissions: resolveEffectivePermissions(u.role, u.permissions_json),
    })),
    allPermissions: ALL_PERMISSIONS,
    roleDefaults: ROLE_DEFAULT_PERMISSIONS,
  });
});

app.post('/api/users', authenticateMiddleware, requirePermission('manage_users'), (req: AuthenticatedRequest, res) => {
  const { username, full_name, password, role, permissions } = req.body as {
    username?: string;
    full_name?: string;
    password?: string;
    role?: UserRole;
    permissions?: string[];
  };
  if (!username?.trim() || !full_name?.trim() || !password || password.length < 4) {
    res.status(400).json({ error: 'Informe usuário, nome completo e senha com ao menos 4 caracteres.' });
    return;
  }

  const db = getDb();
  const exists = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').get(username.trim());
  if (exists) {
    res.status(409).json({ error: 'Nome de usuário já cadastrado.' });
    return;
  }

  const now = new Date().toISOString();
  const info = db
    .prepare(`
      INSERT INTO users (username, full_name, password_hash, role, permissions_json, is_active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?)
    `)
    .run(
      username.trim(),
      full_name.trim(),
      hashPassword(password),
      role || 'OPERADOR',
      Array.isArray(permissions) ? JSON.stringify(permissions) : null,
      now,
      now
    );

  broadcastSync('users', 'create', Number(info.lastInsertRowid), req.user!.full_name);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

app.put('/api/users/:id/password', authenticateMiddleware, requireAnyPermission(['manage_users', 'reset_user_passwords']), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'ID de usuário inválido.' });
    return;
  }
  const { password } = req.body as { password?: unknown };
  if (typeof password !== 'string' || password.length < 4 || password.length > 128) {
    res.status(400).json({ error: 'A nova senha deve ter entre 4 e 128 caracteres.' });
    return;
  }

  const db = getDb();
  const target = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id) as
    | { id: number; username: string; role: UserRole }
    | undefined;
  if (!target) {
    res.status(404).json({ error: 'Usuário não encontrado.' });
    return;
  }

  if (target.role === 'ADMINISTRADOR' && req.user!.role !== 'ADMINISTRADOR') {
    res.status(403).json({ error: 'Apenas Administradores podem alterar a senha de um Administrador.' });
    return;
  }

  const now = new Date().toISOString();
  db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hashPassword(password), now, id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(id, req.authToken || '');

  broadcastSync('users', 'update', id, req.user!.full_name);
  res.json({ ok: true });
});

app.put('/api/users/:id', authenticateMiddleware, requirePermission('manage_users'), (req: AuthenticatedRequest, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'ID de usuário inválido.' });
    return;
  }
  const { full_name, password, role, permissions, is_active } = req.body as {
    full_name?: string;
    password?: string;
    role?: UserRole;
    permissions?: string[] | null;
    is_active?: boolean;
  };
  const db = getDb();
  const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(id) as
    | { id: number; role: UserRole }
    | undefined;
  if (!target) {
    res.status(404).json({ error: 'Usuário não encontrado.' });
    return;
  }
  if (target.role === 'ADMINISTRADOR' && req.user!.role !== 'ADMINISTRADOR') {
    res.status(403).json({ error: 'Apenas Administradores podem alterar contas de Administradores.' });
    return;
  }
  if (role === 'ADMINISTRADOR' && req.user!.role !== 'ADMINISTRADOR') {
    res.status(403).json({ error: 'Apenas Administradores podem atribuir o perfil Administrador.' });
    return;
  }

  const now = new Date().toISOString();

  if (id === req.user!.id && is_active === false) {
    res.status(400).json({ error: 'Você não pode bloquear o próprio usuário logado.' });
    return;
  }

  const sets: string[] = ['updated_at = ?'];
  const params: unknown[] = [now];
  if (full_name?.trim()) {
    sets.push('full_name = ?');
    params.push(full_name.trim());
  }
  if (role) {
    sets.push('role = ?');
    params.push(role);
  }
  if (permissions !== undefined) {
    sets.push('permissions_json = ?');
    params.push(Array.isArray(permissions) ? JSON.stringify(permissions) : null);
  }
  if (is_active !== undefined) {
    sets.push('is_active = ?');
    params.push(is_active ? 1 : 0);
  }
  if (typeof password === 'string' && password.length >= 4 && password.length <= 128) {
    sets.push('password_hash = ?');
    params.push(hashPassword(password));
  }
  params.push(id);

  db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...params);

  broadcastSync('users', 'update', id, req.user!.full_name);
  res.json({ ok: true });
});

// Network info & QR Code for Wi-Fi mobile access + Configurable paths & ports
app.get('/api/system/network-info', authenticateMiddleware, async (req: AuthenticatedRequest, res) => {
  const interfaces = os.networkInterfaces();
  const configuredPort = getConfiguredServerPort();
  const lanIps: Array<{ interface: string; ip: string; url: string; configuredUrl: string }> = [];

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        lanIps.push({
          interface: name,
          ip: addr.address,
          url: `http://${addr.address}:${PORT}`,
          configuredUrl: `http://${addr.address}:${configuredPort}`,
        });
      }
    }
  }

  const hostHeader = req.get('host');
  const protocol = req.protocol || 'http';
  const primaryUrl = lanIps[0]?.url || (hostHeader ? `${protocol}://${hostHeader}` : `http://localhost:${PORT}`);
  const configuredPrimaryUrl = lanIps[0]?.configuredUrl || `http://localhost:${configuredPort}`;
  const qrDataUrl = await QRCode.toDataURL(primaryUrl, { width: 220, margin: 1 });

  res.json({
    port: PORT,
    configuredPort,
    availablePorts: AVAILABLE_PORTS,
    primaryUrl,
    configuredPrimaryUrl,
    qrDataUrl,
    lanIps,
    paths: req.user?.role === 'ADMINISTRADOR' ? getTecPaths() : undefined,
  });
});

app.put('/api/system/port', authenticateMiddleware, requirePermission('manage_settings'), async (req, res) => {
  const portNum = Number((req.body as { port?: number | string })?.port);
  if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
    res.status(400).json({ error: 'Informe uma porta válida entre 1024 e 65535.' });
    return;
  }
  const paths = ensureTecDirectories();
  const cfgFile = path.join(paths.configuracoes, 'server_config.json');
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({ port: portNum, availablePorts: AVAILABLE_PORTS, updatedAt: new Date().toISOString() }, null, 2),
    'utf8'
  );
  writeSystemLog('INFO', `Porta padrão configurada alterada para ${portNum}`);
  res.json({ ok: true, configuredPort: portNum });
});

app.put('/api/system/paths', authenticateMiddleware, requireAdmin, (req, res) => {
  const { root } = req.body as { root?: string };
  if (!root?.trim()) {
    res.status(400).json({ error: 'Informe um diretório raiz válido.' });
    return;
  }
  const resolved = path.resolve(root.trim());
  ensureTecDirectories(resolved);
  fs.writeFileSync(path.resolve(process.cwd(), 'tec_paths.json'), JSON.stringify({ root: resolved }, null, 2), 'utf8');
  res.json({ ok: true, paths: getTecPaths(resolved) });
});

// Download complete Windows Python FastAPI + GitHub EXE kit (ADM only)
app.get('/api/system/download-windows-kit', authenticateMiddleware, requireAdmin, (_req, res) => {
  const zip = new AdmZip();
  const foldersToInclude = ['src', 'public', 'python_server', 'windows_scripts', 'docs', '.github', 'server'];
  for (const folder of foldersToInclude) {
    const abs = path.resolve(process.cwd(), folder);
    if (fs.existsSync(abs)) {
      zip.addLocalFolder(abs, folder, (filename) => !filename.includes('__pycache__') && !filename.endsWith('.pyc'));
    }
  }
  const rootFiles = ['package.json', 'server.ts', 'index.html', 'vite.config.ts', 'tsconfig.json', '.gitignore', '.env.example', 'metadata.json', 'README.md'];
  for (const rf of rootFiles) {
    const abs = path.resolve(process.cwd(), rf);
    if (fs.existsSync(abs)) {
      zip.addLocalFile(abs, '');
    }
  }
  const buf = zip.toBuffer();
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="ESTOQUE_TEC_MOVIMENTACAO_GitHub_EXE.zip"');
  res.send(buf);
});

// Backup & Restore routes
app.get('/api/backups', authenticateMiddleware, requirePermission('view_stock'), (_req, res) => {
  const rows = getDb().prepare('SELECT * FROM backup_history ORDER BY created_at DESC').all();
  res.json({ backups: rows });
});

app.post('/api/backups/create', authenticateMiddleware, requirePermission('manage_backups'), async (req: AuthenticatedRequest, res) => {
  try {
    const result = await createFullBackup(getDb(), 'MANUAL', req.user!.full_name, String(req.body?.notes || 'Backup manual'));
    broadcastSync('backups', 'create', result.filename, req.user!.full_name);
    res.status(201).json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Erro ao criar backup.' });
  }
});

app.get('/api/backups/:filename/download', authenticateMiddleware, requirePermission('manage_backups'), (req, res) => {
  const paths = getTecPaths();
  const filename = path.basename(String(req.params.filename));
  const abs = resolveSafeSubpath(paths.backups, filename);
  if (!fs.existsSync(abs)) {
    res.status(404).json({ error: 'Arquivo de backup não encontrado.' });
    return;
  }
  res.download(abs, filename);
});

app.post(
  '/api/backups/inspect',
  authenticateMiddleware,
  requirePermission('manage_backups'),
  uploadMemory.single('file'),
  (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'Envie um arquivo .zip de backup.' });
      return;
    }
    try {
      res.json(inspectBackupZip(req.file.buffer));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Backup inválido.' });
    }
  }
);

app.post(
  '/api/backups/restore',
  authenticateMiddleware,
  requirePermission('manage_backups'),
  uploadMemory.single('file'),
  async (req: AuthenticatedRequest, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'Envie o arquivo .zip para restaurar.' });
      return;
    }
    try {
      const result = await restoreFromBackupBuffer(req.file.buffer, req.user!.full_name);
      broadcastSync('backups', 'restore', 'full', req.user!.full_name);
      res.json({ ok: true, result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Falha na restauração do backup.' });
    }
  }
);

// ==================== OFICINA (OS) & INTEGRACAO COM ESTOQUE ====================

function sanitizeOficinaPart(value: string): string {
  return String(value || '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 80);
}

function getOficinaStateRows(db: ReturnType<typeof getDb>) {
  const rows = db.prepare('SELECT key, value_json, updated_at FROM oficina_state').all() as Array<{
    key: string;
    value_json: string;
    updated_at: string;
  }>;
  const map: Record<string, string> = {};
  for (const r of rows) {
    map[r.key] = r.value_json;
  }
  const safeParse = <T,>(raw: string | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  let initialized = safeParse<boolean>(map.initialized, false);
  let updatedAt = safeParse<number>(map.updatedAt, 0);
  let orders = safeParse<unknown[]>(map.orders, []);
  let parts = safeParse<string[]>(map.parts, []);
  let config = safeParse<Record<string, unknown> | null>(map.config, null);

  // Auto-detect legacy data/oficina-db.json if server oficina_state is not yet initialized
  if (!initialized) {
    const legacyCandidates = [
      path.join(getTecPaths().root, 'oficina-db.json'),
      path.resolve(process.cwd(), 'data', 'oficina-db.json'),
    ];
    for (const candidate of legacyCandidates) {
      if (fs.existsSync(candidate)) {
        try {
          const rawLegacy = JSON.parse(fs.readFileSync(candidate, 'utf8'));
          if (rawLegacy && typeof rawLegacy === 'object') {
            initialized = Boolean(rawLegacy.initialized ?? true);
            updatedAt = Number(rawLegacy.updatedAt || Date.now());
            orders = Array.isArray(rawLegacy.orders) ? rawLegacy.orders : [];
            parts = Array.isArray(rawLegacy.parts) ? rawLegacy.parts : [];
            config = rawLegacy.config && typeof rawLegacy.config === 'object' ? rawLegacy.config : null;
            const now = new Date().toISOString();
            const upsert = db.prepare(`
              INSERT INTO oficina_state (key, value_json, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            `);
            upsert.run('initialized', JSON.stringify(initialized), now);
            upsert.run('updatedAt', JSON.stringify(updatedAt), now);
            upsert.run('orders', JSON.stringify(orders), now);
            upsert.run('parts', JSON.stringify(parts), now);
            upsert.run('config', JSON.stringify(config), now);
            break;
          }
        } catch {
          // ignore unreadable legacy file
        }
      }
    }
  }

  return { initialized, updatedAt, orders, parts, config };
}

app.get('/api/oficina/state', authenticateMiddleware, requirePermission('view_stock'), (_req, res) => {
  const db = getDb();
  const state = getOficinaStateRows(db);
  const stockMaintenanceEquipments = db
    .prepare(`
      SELECT rg, cdd, logomarca, modelo, etiqueta, status, condicao, os, data_estoque, tag_comment, updated_at
      FROM equipments
      WHERE is_active = 1
        AND (NORM_PT(condicao) LIKE '%manutencao%' OR NORM_PT(status) LIKE '%manutencao%')
      ORDER BY updated_at DESC, rg ASC
    `)
    .all();

  const stockCatalogHints = {
    cdds: (db.prepare("SELECT DISTINCT TRIM(cdd) as v FROM equipments WHERE is_active = 1 AND TRIM(cdd) != ''").all() as Array<{ v: string }>).map((r) => r.v),
    marcas: (db.prepare("SELECT DISTINCT TRIM(logomarca) as v FROM equipments WHERE is_active = 1 AND TRIM(logomarca) != ''").all() as Array<{ v: string }>).map((r) => r.v),
    modelos: (db.prepare("SELECT DISTINCT TRIM(modelo) as v FROM equipments WHERE is_active = 1 AND TRIM(modelo) != ''").all() as Array<{ v: string }>).map((r) => r.v),
  };

  res.json({
    ...state,
    stockMaintenanceEquipments,
    stockCatalogHints,
  });
});

app.put(
  '/api/oficina/state',
  authenticateMiddleware,
  requireAnyPermission(['edit_stock', 'batch_edit', 'manage_scrap', 'run_inventory']),
  (req: AuthenticatedRequest, res) => {
    const body = req.body as {
      orders?: unknown[];
      parts?: string[];
      config?: Record<string, unknown> | null;
    };
    if (!body || !Array.isArray(body.orders) || !Array.isArray(body.parts)) {
      res.status(400).json({ error: 'Payload inválido para estado da Oficina.' });
      return;
    }

    const db = getDb();
    const now = new Date().toISOString();
    const nextUpdatedAt = Date.now();
    const upsert = db.prepare(`
      INSERT INTO oficina_state (key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `);
    const tx = db.transaction(() => {
      upsert.run('initialized', JSON.stringify(true), now);
      upsert.run('updatedAt', JSON.stringify(nextUpdatedAt), now);
      upsert.run('orders', JSON.stringify(body.orders), now);
      upsert.run('parts', JSON.stringify(body.parts), now);
      upsert.run('config', JSON.stringify(body.config ?? null), now);
    });
    tx();

    broadcastSync('oficina', 'update', 'state', req.user!.full_name);
    res.json({ ok: true, updatedAt: nextUpdatedAt });
  }
);

app.post(
  '/api/oficina/sync-stock-condition',
  authenticateMiddleware,
  requireAnyPermission(['edit_stock', 'manage_scrap']),
  (req: AuthenticatedRequest, res) => {
    const { rg, condicao, status, obs } = req.body as {
      rg?: string;
      condicao?: string;
      status?: string;
      obs?: string;
    };
    const cleanRg = String(rg || '').trim();
    if (!cleanRg || !condicao?.trim()) {
      res.status(400).json({ error: 'Informe RG e nova condição para atualizar o Estoque.' });
      return;
    }

    const db = getDb();
    const eq = db.prepare('SELECT rg, condicao, status FROM equipments WHERE rg = ? AND is_active = 1').get(cleanRg) as
      | { rg: string; condicao: string; status: string }
      | undefined;
    if (!eq) {
      res.status(404).json({ error: `Equipamento RG ${cleanRg} não encontrado no estoque ativo.` });
      return;
    }

    const now = new Date().toISOString();
    const nextStatus = status?.trim() || eq.status;
    db.prepare('UPDATE equipments SET condicao = ?, status = ?, updated_at = ?, updated_by = ? WHERE rg = ?').run(
      condicao.trim(),
      nextStatus,
      now,
      req.user!.full_name,
      cleanRg
    );
    syncEquipmentCatalogs(db);

    db.prepare(`
      INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_name, created_at)
      VALUES (?, 'OFICINA_RETORNO', ?, ?, ?, ?)
    `).run(
      cleanRg,
      `Oficina atualizou condição para "${condicao.trim()}"${obs ? ` · ${obs}` : ''}`,
      JSON.stringify({ previousCondicao: eq.condicao, condicao: condicao.trim(), previousStatus: eq.status, status: nextStatus }),
      req.user!.full_name,
      now
    );

    broadcastSync('equipments', 'update', cleanRg, req.user!.full_name);
    res.json({ ok: true, rg: cleanRg, condicao: condicao.trim(), status: nextStatus });
  }
);

app.get('/api/oficina/attachments/:orderId/:slot', authenticateMiddleware, requirePermission('view_stock'), (req, res) => {
  const orderId = String(req.params.orderId || '').trim();
  const slot = String(req.params.slot || '').trim();
  const db = getDb();
  const row = db
    .prepare('SELECT order_id, slot, file_name, mime_type, rel_path, uploaded_at FROM oficina_attachments WHERE order_id = ? AND slot = ?')
    .get(orderId, slot) as
    | { order_id: string; slot: string; file_name: string; mime_type: string; rel_path: string; uploaded_at: string }
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'Anexo da oficina não encontrado.' });
    return;
  }
  const paths = ensureTecDirectories();
  const abs = resolveSafeSubpath(paths.oficina_anexos, row.rel_path);
  if (!fs.existsSync(abs)) {
    res.status(404).json({ error: 'Arquivo físico do anexo não encontrado.' });
    return;
  }
  const buf = fs.readFileSync(abs);
  const dataUrl = `data:${row.mime_type || 'application/octet-stream'};base64,${buf.toString('base64')}`;
  res.json({
    ok: true,
    orderId: row.order_id,
    slot: row.slot,
    fileName: row.file_name,
    mimeType: row.mime_type,
    uploadedAt: row.uploaded_at,
    dataUrl,
  });
});

app.put(
  '/api/oficina/attachments/:orderId/:slot',
  authenticateMiddleware,
  requireAnyPermission(['edit_stock', 'manage_attachments', 'run_inventory']),
  (req: AuthenticatedRequest, res) => {
    const orderId = String(req.params.orderId || '').trim();
    const slot = String(req.params.slot || '').trim();
    const { fileName, mimeType, dataUrl } = req.body as {
      fileName?: string;
      mimeType?: string;
      dataUrl?: string;
    };
    if (!orderId || !slot || !dataUrl) {
      res.status(400).json({ error: 'Dados do anexo da oficina incompletos.' });
      return;
    }
    const commaIdx = dataUrl.indexOf(',');
    const base64Part = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    const buf = Buffer.from(base64Part, 'base64');
    if (buf.length > 25 * 1024 * 1024) {
      res.status(413).json({ error: 'Anexo excede o limite máximo de 25 MB.' });
      return;
    }

    const safeFileName = sanitizeOficinaPart(fileName || `${orderId}_${slot}.bin`) || `${Date.now()}.bin`;
    const storedRel = `${sanitizeOficinaPart(orderId)}_${sanitizeOficinaPart(slot)}_${safeFileName}`;
    const paths = ensureTecDirectories();
    const abs = resolveSafeSubpath(paths.oficina_anexos, storedRel);
    fs.writeFileSync(abs, buf);

    const now = new Date().toISOString();
    const db = getDb();
    db.prepare(`
      INSERT INTO oficina_attachments (order_id, slot, file_name, mime_type, size_bytes, rel_path, uploaded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(order_id, slot) DO UPDATE SET
        file_name = excluded.file_name,
        mime_type = excluded.mime_type,
        size_bytes = excluded.size_bytes,
        rel_path = excluded.rel_path,
        uploaded_at = excluded.uploaded_at
    `).run(orderId, slot, safeFileName, mimeType || 'application/octet-stream', buf.length, storedRel, now);

    broadcastSync('oficina', 'attachment', orderId, req.user!.full_name);
    res.json({ ok: true, fileName: safeFileName, size: buf.length });
  }
);

app.delete(
  '/api/oficina/attachments/order/:orderId',
  authenticateMiddleware,
  requireAnyPermission(['edit_stock', 'manage_attachments']),
  (req: AuthenticatedRequest, res) => {
    const orderId = String(req.params.orderId || '').trim();
    const db = getDb();
    const rows = db.prepare('SELECT rel_path FROM oficina_attachments WHERE order_id = ?').all(orderId) as Array<{ rel_path: string }>;
    const paths = ensureTecDirectories();
    for (const r of rows) {
      try {
        const abs = resolveSafeSubpath(paths.oficina_anexos, r.rel_path);
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      } catch {
        // ignore missing file
      }
    }
    db.prepare('DELETE FROM oficina_attachments WHERE order_id = ?').run(orderId);
    broadcastSync('oficina', 'attachment-delete', orderId, req.user!.full_name);
    res.json({ ok: true });
  }
);

app.delete(
  '/api/oficina/attachments/:orderId/:slot',
  authenticateMiddleware,
  requireAnyPermission(['edit_stock', 'manage_attachments']),
  (req: AuthenticatedRequest, res) => {
    const orderId = String(req.params.orderId || '').trim();
    const slot = String(req.params.slot || '').trim();
    const db = getDb();
    const row = db.prepare('SELECT rel_path FROM oficina_attachments WHERE order_id = ? AND slot = ?').get(orderId, slot) as
      | { rel_path: string }
      | undefined;
    if (row) {
      try {
        const abs = resolveSafeSubpath(ensureTecDirectories().oficina_anexos, row.rel_path);
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      } catch {
        // ignore missing file
      }
      db.prepare('DELETE FROM oficina_attachments WHERE order_id = ? AND slot = ?').run(orderId, slot);
    }
    broadcastSync('oficina', 'attachment-delete', orderId, req.user!.full_name);
    res.json({ ok: true });
  }
);

// Start daily automatic backup scheduler
startBackupScheduler();

// Vite middleware in dev / Static serving in production
async function bootstrapServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: process.env.DISABLE_HMR === 'true' ? false : { server },
        ...(process.env.DISABLE_HMR !== 'true' ? { hmr: { server } } : {}),
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[TEC] Porta ${PORT} já está em uso.`);
      process.exit(1);
    }
    throw err;
  });

  const shutdown = () => {
    wss.close();
    server.close(() => {
      process.exit(0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  server.listen(PORT, '0.0.0.0', () => {
    writeSystemLog('INFO', `Servidor ESTOQUE TEC. MOVIMENTAÇÃO iniciado na porta ${PORT}`);
    console.log(`[TEC] ESTOQUE TEC. MOVIMENTAÇÃO ativo em http://localhost:${PORT}`);
  });
}

bootstrapServer();
