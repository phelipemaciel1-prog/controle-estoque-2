import base64
import csv
import io
import json
import os
import re
import socket
import sqlite3
import threading
import unicodedata
import urllib.parse
import webbrowser
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, date, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

import openpyxl
try:
    import xlrd  # type: ignore
except Exception:
    xlrd = None
import qrcode
import uvicorn
from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from auth import ALL_PERMISSIONS, ROLE_DEFAULT_PERMISSIONS, generate_token, hash_password, resolve_permissions, verify_password
from database import ALL_EQUIPMENT_COLUMNS, DEFAULT_USER_COLUMNS, get_connection, get_db_path, init_db, sync_equipment_catalogs
from paths import ensure_tec_directories, get_app_base_dir, get_bundled_resource_dir, get_tec_paths

import argparse

AVAILABLE_PORTS = [3000, 5000, 8000, 8080, 8888]


def _get_configured_port() -> int:
    paths = ensure_tec_directories()
    cfg_file = Path(paths["configuracoes"]) / "server_config.json"
    if cfg_file.exists():
        try:
            data = json.loads(cfg_file.read_text(encoding="utf-8"))
            p = int(data.get("port", 3000))
            if 1024 <= p <= 65535:
                return p
        except Exception:
            pass
    return 3000


def _is_port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind(("0.0.0.0", port))
            return True
        except OSError:
            return False


def _resolve_startup_port() -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--port", type=int, default=None)
    args, _ = parser.parse_known_args()
    env_port = os.environ.get("TEC_PORT") or os.environ.get("PORT")
    preferred = args.port or (int(env_port) if env_port else _get_configured_port())
    for candidate in [preferred, *AVAILABLE_PORTS]:
        if 1024 <= candidate <= 65535 and _is_port_free(candidate):
            return candidate
    return preferred


PORT = _resolve_startup_port()

ensure_tec_directories()
init_db()

app = FastAPI(title="ESTOQUE TEC. MOVIMENTAÇÃO")


class SyncManager:
    def __init__(self) -> None:
        self.clients: Set[WebSocket] = set()

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self.clients.add(ws)
        await ws.send_text(json.dumps({"type": "connected", "timestamp": datetime.now(timezone.utc).isoformat()}))

    def disconnect(self, ws: WebSocket) -> None:
        self.clients.discard(ws)

    async def broadcast(self, domain: str, action: str, entity_id: Any = None, actor: str = "Sistema") -> None:
        payload = json.dumps({
            "type": "sync",
            "domain": domain,
            "action": action,
            "entityId": entity_id,
            "actor": actor,
            "timestamp": datetime.now(timezone.utc).isoformat(),
        })
        dead = []
        for c in list(self.clients):
            try:
                await c.send_text(payload)
            except Exception:
                dead.append(c)
        for d in dead:
            self.clients.discard(d)


ws_manager = SyncManager()


def get_current_user(request: Request) -> Dict[str, Any]:
    auth_header = request.headers.get("authorization", "")
    token = auth_header[7:].strip() if auth_header.startswith("Bearer ") else request.query_params.get("token", "").strip()
    if not token:
        raise HTTPException(status_code=401, detail="Autenticação necessária.")
    conn = get_connection()
    row = conn.execute(
        """
        SELECT s.token, s.expires_at, u.id, u.username, u.full_name, u.role, u.permissions_json, u.is_active
        FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?
        """,
        (token,),
    ).fetchone()
    conn.close()
    if not row:
        raise HTTPException(status_code=401, detail="Sessão inválida ou expirada.")
    if not row["is_active"]:
        raise HTTPException(status_code=403, detail="Usuário bloqueado.")
    return {
        "id": row["id"],
        "username": row["username"],
        "full_name": row["full_name"],
        "role": row["role"],
        "permissions": resolve_permissions(row["role"], row["permissions_json"]),
        "is_active": bool(row["is_active"]),
        "token": token,
    }


def require_perm(perm: str):
    def checker(user: Dict[str, Any] = Depends(get_current_user)):
        if user["role"] == "ADMINISTRADOR" or perm in user["permissions"]:
            return user
        raise HTTPException(status_code=403, detail=f"Permissão insuficiente ({perm}).")
    return checker


def require_any_perm(perms: List[str]):
    def checker(user: Dict[str, Any] = Depends(get_current_user)):
        if user["role"] == "ADMINISTRADOR" or any(p in user["permissions"] for p in perms):
            return user
        raise HTTPException(status_code=403, detail="Permissão insuficiente.")
    return checker


def require_admin(user: Dict[str, Any] = Depends(get_current_user)):
    if user["role"] != "ADMINISTRADOR":
        raise HTTPException(status_code=403, detail="Acesso restrito exclusivamente ao Administrador.")
    return user


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws_manager.connect(ws)
    try:
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        ws_manager.disconnect(ws)


@app.get("/api/settings/bootstrap")
def settings_bootstrap():
    conn = get_connection()
    rows = conn.execute("SELECT key, value_json FROM app_settings WHERE key IN ('company', 'theme')").fetchall()
    conn.close()
    return {r["key"]: json.loads(r["value_json"]) for r in rows}


@app.post("/api/auth/login")
async def login(payload: Dict[str, Any]):
    username = str(payload.get("username", "")).strip()
    password = str(payload.get("password", ""))
    conn = get_connection()
    user = conn.execute("SELECT * FROM users WHERE LOWER(username) = LOWER(?)", (username,)).fetchone()
    if not user or not verify_password(password, user["password_hash"]):
        conn.close()
        raise HTTPException(status_code=401, detail="Usuário ou senha inválidos.")
    if not user["is_active"]:
        conn.close()
        raise HTTPException(status_code=403, detail="Usuário bloqueado.")
    token = generate_token()
    now = datetime.now(timezone.utc)
    expires = now + timedelta(hours=24)
    conn.execute(
        "INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
        (token, user["id"], expires.isoformat(), now.isoformat()),
    )
    conn.commit()
    conn.close()
    return {
        "token": token,
        "user": {
            "id": user["id"],
            "username": user["username"],
            "full_name": user["full_name"],
            "role": user["role"],
            "permissions": resolve_permissions(user["role"], user["permissions_json"]),
            "is_active": True,
        },
    }


@app.post("/api/auth/logout")
def logout(user: Dict[str, Any] = Depends(get_current_user)):
    conn = get_connection()
    conn.execute("DELETE FROM sessions WHERE token = ?", (user["token"],))
    conn.commit()
    conn.close()
    return {"ok": True}


@app.get("/api/auth/me")
def me(user: Dict[str, Any] = Depends(get_current_user)):
    return {"user": user}


@app.get("/api/preferences/columns")
def get_col_prefs(user: Dict[str, Any] = Depends(get_current_user)):
    conn = get_connection()
    row = conn.execute(
        "SELECT value_json FROM user_preferences WHERE user_id = ? AND pref_key = 'table_columns'",
        (user["id"],),
    ).fetchone()
    conn.close()
    if not row:
        return {"visibleColumns": DEFAULT_USER_COLUMNS, "columnOrder": ALL_EQUIPMENT_COLUMNS, "presets": []}
    return json.loads(row["value_json"])


@app.put("/api/preferences/columns")
def put_col_prefs(payload: Dict[str, Any], user: Dict[str, Any] = Depends(get_current_user)):
    now = datetime.now(timezone.utc).isoformat()
    data = {
        "visibleColumns": payload.get("visibleColumns") or DEFAULT_USER_COLUMNS,
        "columnOrder": payload.get("columnOrder") or ALL_EQUIPMENT_COLUMNS,
        "presets": payload.get("presets") or [],
    }
    conn = get_connection()
    conn.execute(
        """
        INSERT INTO user_preferences (user_id, pref_key, value_json, updated_at) VALUES (?, 'table_columns', ?, ?)
        ON CONFLICT(user_id, pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        """,
        (user["id"], json.dumps(data), now),
    )
    conn.commit()
    conn.close()
    return data


@app.get("/api/equipments")
def list_equipments(
    q: str = "",
    cdd: str = "TODOS",
    status: str = "TODOS",
    condicao: str = "TODOS",
    logomarca: str = "TODOS",
    tagFilter: str = "TODOS",
    scrapOnly: str = "0",
    pendingFiscalOnly: str = "0",
    sort: str = "rg",
    dir: str = "asc",
    all: str = "0",
    page: int = 1,
    pageSize: int = 50,
    _user: Dict[str, Any] = Depends(require_perm("view_stock")),
):
    allowed_sort = {
        "cdd", "rg", "logomarca", "modelo", "etiqueta", "status", "condicao",
        "data_estoque", "data_fabricacao", "patrimonio", "voltagem", "nf", "os", "hu", "endereco", "updated_at",
    }
    sort_col = sort if sort in allowed_sort else "rg"
    direction = "DESC" if dir.lower() == "desc" else "ASC"
    where = ["e.is_active = 1"]
    params: List[Any] = []
    if q.strip():
        from database import norm_pt_sql
        like = f"%{norm_pt_sql(q.strip())}%"
        where.append("(NORM_PT(e.rg) LIKE ? OR NORM_PT(e.etiqueta) LIKE ? OR NORM_PT(e.modelo) LIKE ? OR NORM_PT(e.logomarca) LIKE ? OR NORM_PT(e.patrimonio) LIKE ? OR NORM_PT(e.descricao) LIKE ? OR NORM_PT(e.nf) LIKE ? OR NORM_PT(e.os) LIKE ? OR NORM_PT(e.hu) LIKE ? OR NORM_PT(e.tag_comment) LIKE ?)")
        params.extend([like] * 10)
    if cdd and cdd != "TODOS":
        where.append("NORM_PT(e.cdd) = NORM_PT(?)")
        params.append(cdd)
    if status and status != "TODOS":
        where.append("NORM_PT(e.status) = NORM_PT(?)")
        params.append(status)
    if condicao and condicao != "TODOS":
        if condicao == "SEM_CONDICAO":
            where.append("TRIM(COALESCE(e.condicao, '')) = ''")
        else:
            where.append("NORM_PT(e.condicao) = NORM_PT(?)")
            params.append(condicao)
    if logomarca and logomarca != "TODOS":
        where.append("NORM_PT(e.logomarca) = NORM_PT(?)")
        params.append(logomarca)
    if tagFilter and tagFilter != "TODOS":
        if tagFilter == "MARCADOS":
            where.append("TRIM(COALESCE(e.tag_type, '')) != ''")
        elif tagFilter == "SEM_MARCACAO":
            where.append("TRIM(COALESCE(e.tag_type, '')) = ''")
        else:
            where.append("e.tag_type = ?")
            params.append(tagFilter)
    if scrapOnly in ("1", "true"):
        where.append("(NORM_PT(e.status) LIKE '%descart%' OR NORM_PT(e.status) LIKE '%sucat%' OR NORM_PT(e.condicao) LIKE '%sucat%')")
    if pendingFiscalOnly in ("1", "true"):
        where.append(
            "(NOT EXISTS (SELECT 1 FROM fiscal_records f1 WHERE f1.equipment_rg = e.rg AND f1.nf_type='RETORNO' AND f1.status IN ('Conferida','Documento anexado','Emitida','Não se aplica')) OR NOT EXISTS (SELECT 1 FROM fiscal_records f2 WHERE f2.equipment_rg = e.rg AND f2.nf_type='ARMAZENAGEM' AND f2.status IN ('Conferida','Documento anexado','Emitida','Não se aplica')))"
        )

    where_sql = " AND ".join(where)
    conn = get_connection()
    total = conn.execute(f"SELECT COUNT(*) FROM equipments e WHERE {where_sql}", params).fetchone()[0]

    base_sql = f"""
        SELECT e.*,
          (SELECT COUNT(*) FROM observations o WHERE o.equipment_rg = e.rg) as obs_count,
          (SELECT COUNT(*) FROM attachments a WHERE a.equipment_rg = e.rg) as attachment_count,
          (SELECT status FROM fiscal_records fr WHERE fr.equipment_rg = e.rg AND fr.nf_type = 'RETORNO' ORDER BY fr.id DESC LIMIT 1) as nf_retorno_status,
          (SELECT nf_number FROM fiscal_records fr WHERE fr.equipment_rg = e.rg AND fr.nf_type = 'RETORNO' ORDER BY fr.id DESC LIMIT 1) as nf_retorno_num,
          (SELECT status FROM fiscal_records fr WHERE fr.equipment_rg = e.rg AND fr.nf_type = 'ARMAZENAGEM' ORDER BY fr.id DESC LIMIT 1) as nf_armazenagem_status,
          (SELECT nf_number FROM fiscal_records fr WHERE fr.equipment_rg = e.rg AND fr.nf_type = 'ARMAZENAGEM' ORDER BY fr.id DESC LIMIT 1) as nf_armazenagem_num
        FROM equipments e WHERE {where_sql} ORDER BY e.{sort_col} {direction}, e.id ASC
    """
    if all in ("1", "true"):
        rows = [dict(r) for r in conn.execute(base_sql, params).fetchall()]
    else:
        offset = (max(1, page) - 1) * pageSize
        rows = [dict(r) for r in conn.execute(f"{base_sql} LIMIT ? OFFSET ?", [*params, pageSize, offset]).fetchall()]

    status_counts = [dict(r) for r in conn.execute("SELECT status, COUNT(*) as count FROM equipments WHERE is_active = 1 GROUP BY status ORDER BY count DESC").fetchall()]
    cdd_counts = [dict(r) for r in conn.execute("SELECT cdd, COUNT(*) as count FROM equipments WHERE is_active = 1 GROUP BY cdd ORDER BY cdd ASC").fetchall()]
    total_active = conn.execute("SELECT COUNT(*) FROM equipments WHERE is_active = 1").fetchone()[0]
    conn.close()

    return {
        "items": rows,
        "total": total,
        "page": page,
        "pageSize": pageSize,
        "totalPages": max(1, (total + pageSize - 1) // pageSize),
        "summary": {"totalActive": total_active, "statusCounts": status_counts, "cddCounts": cdd_counts},
    }


@app.post("/api/equipments", status_code=201)
async def create_equipment(payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("edit_stock"))):
    rg = str(payload.get("rg", "")).strip()
    if not rg:
        raise HTTPException(status_code=400, detail="RG é obrigatório.")
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    existing = conn.execute("SELECT id, is_active FROM equipments WHERE rg = ?", (rg,)).fetchone()
    if existing and existing["is_active"] == 1:
        conn.close()
        raise HTTPException(status_code=409, detail=f"RG {rg} já cadastrado.")
    if existing:
        conn.execute(
            "UPDATE equipments SET cdd=?, logomarca=?, modelo=?, etiqueta=?, status=?, condicao=?, descricao=?, voltagem=?, is_active=1, updated_at=?, updated_by=? WHERE rg=?",
            (payload.get("cdd", ""), payload.get("logomarca", ""), payload.get("modelo", ""), payload.get("etiqueta", ""), payload.get("status", "Disponível"), payload.get("condicao", ""), payload.get("descricao", ""), payload.get("voltagem", ""), now, user["full_name"], rg),
        )
    else:
        conn.execute(
            "INSERT INTO equipments (rg, cdd, logomarca, modelo, etiqueta, status, condicao, descricao, voltagem, cliente_nacional, canal, conectividade, is_active, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
            (rg, payload.get("cdd", ""), payload.get("logomarca", ""), payload.get("modelo", ""), payload.get("etiqueta", ""), payload.get("status", "Disponível"), payload.get("condicao", ""), payload.get("descricao", ""), payload.get("voltagem", ""), payload.get("cliente_nacional", "Não"), payload.get("canal", "Off"), payload.get("conectividade", "Não"), now, now, user["full_name"]),
        )
    conn.execute("INSERT INTO movement_logs (equipment_rg, action_type, summary, user_id, user_name, created_at) VALUES (?, 'CADASTRO_MANUAL', 'Equipamento cadastrado no TEC', ?, ?, ?)", (rg, user["id"], user["full_name"], now))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("equipments", "create", rg, user["full_name"])
    return {"rg": rg}


@app.get("/api/equipments/{rg:path}")
def get_equipment(rg: str, _user: Dict[str, Any] = Depends(require_perm("view_stock"))):
    decoded = urllib.parse.unquote(rg)
    conn = get_connection()
    eq = conn.execute("SELECT * FROM equipments WHERE rg = ?", (decoded,)).fetchone()
    if not eq:
        conn.close()
        raise HTTPException(status_code=404, detail="Equipamento não encontrado.")
    obs = [dict(r) for r in conn.execute("SELECT * FROM observations WHERE equipment_rg = ? ORDER BY created_at DESC", (decoded,)).fetchall()]
    movs = [dict(r) for r in conn.execute("SELECT * FROM movement_logs WHERE equipment_rg = ? ORDER BY created_at DESC LIMIT 100", (decoded,)).fetchall()]
    atts = [dict(r) for r in conn.execute("SELECT * FROM attachments WHERE equipment_rg = ? ORDER BY created_at DESC", (decoded,)).fetchall()]
    fis = [dict(r) for r in conn.execute("SELECT * FROM fiscal_records WHERE equipment_rg = ? ORDER BY nf_type ASC, created_at DESC", (decoded,)).fetchall()]
    conn.close()
    return {"equipment": dict(eq), "observations": obs, "movements": movs, "attachments": atts, "fiscalRecords": fis}


@app.put("/api/equipments/{rg:path}")
async def update_equipment(rg: str, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("edit_stock"))):
    decoded = urllib.parse.unquote(rg)
    conn = get_connection()
    eq = conn.execute("SELECT * FROM equipments WHERE rg = ?", (decoded,)).fetchone()
    if not eq:
        conn.close()
        raise HTTPException(status_code=404, detail="Equipamento não encontrado.")
    editable = [
        "cdd", "logomarca", "modelo", "etiqueta", "status", "condicao", "sta", "data_estoque", "hu", "contrato",
        "nf", "os", "descricao", "endereco", "data_fabricacao", "patrimonio", "voltagem", "legenda",
        "cliente_nacional", "canal", "conectividade", "tag_type", "tag_comment", "tag_highlight",
    ]
    sets, params = [], []
    for f in editable:
        if f in payload:
            sets.append(f"{f} = ?")
            params.append(payload[f])
    if "custom_fields" in payload:
        sets.append("custom_fields_json = ?")
        params.append(json.dumps(payload["custom_fields"]))
    now = datetime.now(timezone.utc).isoformat()
    sets.extend(["updated_at = ?", "updated_by = ?"])
    params.extend([now, user["full_name"], decoded])
    conn.execute(f"UPDATE equipments SET {', '.join(sets)} WHERE rg = ?", params)
    conn.execute("INSERT INTO movement_logs (equipment_rg, action_type, summary, user_id, user_name, created_at) VALUES (?, 'EDICAO_TEC', 'Ficha técnica atualizada no TEC', ?, ?, ?)", (decoded, user["id"], user["full_name"], now))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("equipments", "update", decoded, user["full_name"])
    return {"ok": True}


@app.post("/api/equipments/batch-update")
async def batch_update(payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("batch_edit"))):
    rgs = payload.get("rgs") or []
    updates = payload.get("updates") or {}
    obs = str(payload.get("observation") or "").strip()
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    for rg in rgs:
        sets, params = [], []
        for k in ("status", "condicao", "cdd"):
            if updates.get(k):
                sets.append(f"{k} = ?")
                params.append(updates[k])
        if sets:
            sets.extend(["updated_at = ?", "updated_by = ?"])
            params.extend([now, user["full_name"], rg])
            conn.execute(f"UPDATE equipments SET {', '.join(sets)} WHERE rg = ?", params)
        if obs:
            conn.execute("INSERT INTO observations (equipment_rg, content, author_id, author_name, created_at) VALUES (?, ?, ?, ?, ?)", (rg, obs, user["id"], user["full_name"], now))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("equipments", "batch_update", len(rgs), user["full_name"])
    return {"ok": True, "count": len(rgs)}


@app.post("/api/equipments/batch-mark")
async def batch_mark(payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_any_perm(["edit_stock", "batch_edit"]))):
    rgs = payload.get("rgs") or []
    if not rgs:
        raise HTTPException(status_code=400, detail="Selecione ao menos um equipamento.")
    clean_tag = str(payload.get("tag_type") or "").strip()
    clean_comment = str(payload.get("tag_comment") or "").strip() if clean_tag else ""
    highlight_val = 1 if (clean_tag and payload.get("tag_highlight") in (True, 1, "1")) else 0
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    for rg in rgs:
        conn.execute(
            "UPDATE equipments SET tag_type = ?, tag_comment = ?, tag_highlight = ?, updated_at = ?, updated_by = ? WHERE rg = ?",
            (clean_tag, clean_comment, highlight_val, now, user["full_name"], rg),
        )
        summary = f"Marcação aplicada: {clean_tag}" + (f" — {clean_comment}" if clean_comment else "") if clean_tag else "Marcação removida do equipamento"
        conn.execute(
            "INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at) VALUES (?, 'MARCACAO_LOTE', ?, ?, ?, ?, ?)",
            (rg, summary, json.dumps({"tag_type": clean_tag, "tag_comment": clean_comment, "tag_highlight": highlight_val}), user["id"], user["full_name"], now),
        )
    conn.commit()
    conn.close()
    await ws_manager.broadcast("equipments", "batch_mark", len(rgs), user["full_name"])
    return {"ok": True, "count": len(rgs)}


@app.post("/api/equipments/batch-delete")
async def batch_delete(payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_any_perm(["edit_stock", "batch_edit"]))):
    rgs = payload.get("rgs") or []
    if not rgs:
        raise HTTPException(status_code=400, detail="Selecione ao menos um equipamento para excluir.")
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    deleted_count = 0
    for rg in rgs:
        cur = conn.execute("DELETE FROM equipments WHERE rg = ?", (rg,))
        if cur.rowcount > 0:
            deleted_count += 1
            conn.execute(
                "INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_id, user_name, created_at) VALUES (?, 'EXCLUSAO_LOTE', 'Equipamento excluído diretamente pelo painel de estoque', '{}', ?, ?, ?)",
                (rg, user["id"], user["full_name"], now),
            )
    conn.commit()
    conn.close()
    await ws_manager.broadcast("equipments", "batch_delete", deleted_count, user["full_name"])
    return {"ok": True, "deletedCount": deleted_count}


@app.post("/api/equipments/{rg:path}/observations", status_code=201)
async def add_observation(rg: str, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("edit_stock"))):
    decoded = urllib.parse.unquote(rg)
    content = str(payload.get("content", "")).strip()
    if not content:
        raise HTTPException(status_code=400, detail="Texto obrigatório.")
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    conn.execute("INSERT INTO observations (equipment_rg, content, author_id, author_name, created_at) VALUES (?, ?, ?, ?, ?)", (decoded, content, user["id"], user["full_name"], now))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("equipments", "observation", decoded, user["full_name"])
    return {"ok": True}


@app.put("/api/observations/{obs_id}")
async def update_observation(obs_id: int, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("edit_stock"))):
    content = str(payload.get("content", "")).strip()
    if not content:
        raise HTTPException(status_code=400, detail="Texto obrigatório.")
    conn = get_connection()
    row = conn.execute("SELECT equipment_rg FROM observations WHERE id = ?", (obs_id,)).fetchone()
    if not row:
        conn.close()
        raise HTTPException(status_code=404, detail="Observação não encontrada.")
    now = datetime.now(timezone.utc).isoformat()
    conn.execute("UPDATE observations SET content = ? WHERE id = ?", (content, obs_id))
    conn.execute("INSERT INTO movement_logs (equipment_rg, action_type, summary, user_id, user_name, created_at) VALUES (?, 'OBSERVACAO_EDITADA', ?, ?, ?, ?)", (row["equipment_rg"], f"Observação editada: {content[:120]}", user["id"], user["full_name"], now))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("equipments", "observation_update", row["equipment_rg"], user["full_name"])
    return {"ok": True}


@app.delete("/api/observations/{obs_id}")
async def delete_observation(obs_id: int, user: Dict[str, Any] = Depends(require_perm("edit_stock"))):
    conn = get_connection()
    row = conn.execute("SELECT equipment_rg, content FROM observations WHERE id = ?", (obs_id,)).fetchone()
    if not row:
        conn.close()
        raise HTTPException(status_code=404, detail="Observação não encontrada.")
    now = datetime.now(timezone.utc).isoformat()
    conn.execute("DELETE FROM observations WHERE id = ?", (obs_id,))
    conn.execute("INSERT INTO movement_logs (equipment_rg, action_type, summary, user_id, user_name, created_at) VALUES (?, 'OBSERVACAO_EXCLUIDA', ?, ?, ?, ?)", (row["equipment_rg"], f"Observação excluída: {row['content'][:100]}", user["id"], user["full_name"], now))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("equipments", "observation_delete", row["equipment_rg"], user["full_name"])
    return {"ok": True}


@app.post("/api/equipments/{rg:path}/attachments", status_code=201)
async def upload_attachments(
    rg: str,
    category: str = Form("DOCUMENTO"),
    files: List[UploadFile] = File(...),
    user: Dict[str, Any] = Depends(require_perm("manage_attachments")),
):
    decoded = urllib.parse.unquote(rg)
    paths = ensure_tec_directories()
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    saved = []
    for f in files:
        data = await f.read()
        ext = Path(f.filename or "file").suffix.lower()
        is_photo = category.upper() == "FOTO" or ext in (".jpg", ".jpeg", ".png")
        base_folder = Path(paths["fotografias"] if is_photo else paths["documentos"])
        prefix = "fotografias" if is_photo else "documentos"
        safe_rg = "".join(c if c.isalnum() or c in "-_" else "_" for c in decoded)
        rg_dir = base_folder / safe_rg
        rg_dir.mkdir(parents=True, exist_ok=True)
        stored_name = f"{int(datetime.now().timestamp()*1000)}_{f.filename}"
        (rg_dir / stored_name).write_bytes(data)
        rel_path = f"{prefix}/{safe_rg}/{stored_name}"
        cur = conn.execute(
            "INSERT INTO attachments (equipment_rg, category, original_name, stored_name, rel_path, mime_type, size_bytes, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (decoded, category.upper(), f.filename, stored_name, rel_path, f.content_type or "application/octet-stream", len(data), user["full_name"], now),
        )
        saved.append({"id": cur.lastrowid, "original_name": f.filename, "rel_path": rel_path})
    conn.commit()
    conn.close()
    await ws_manager.broadcast("attachments", "upload", decoded, user["full_name"])
    return {"attachments": saved}


@app.get("/api/attachments/{att_id}/file")
def get_attachment_file(att_id: int, download: str = "0", _user: Dict[str, Any] = Depends(get_current_user)):
    conn = get_connection()
    row = conn.execute("SELECT * FROM attachments WHERE id = ?", (att_id,)).fetchone()
    conn.close()
    if not row:
        raise HTTPException(status_code=404, detail="Arquivo não encontrado.")
    abs_path = Path(get_tec_paths()["root"]) / row["rel_path"]
    if not abs_path.exists():
        raise HTTPException(status_code=404, detail="Arquivo físico ausente.")
    disp = "attachment" if download == "1" else "inline"
    return FileResponse(str(abs_path), media_type=row["mime_type"], headers={"Content-Disposition": f'{disp}; filename="{row["original_name"]}"'})


@app.delete("/api/attachments/{att_id}")
async def delete_attachment(att_id: int, user: Dict[str, Any] = Depends(require_perm("manage_attachments"))):
    conn = get_connection()
    row = conn.execute("SELECT * FROM attachments WHERE id = ?", (att_id,)).fetchone()
    if row:
        p = Path(get_tec_paths()["root"]) / row["rel_path"]
        if p.exists():
            p.unlink()
        conn.execute("DELETE FROM attachments WHERE id = ?", (att_id,))
        conn.commit()
    conn.close()
    await ws_manager.broadcast("attachments", "delete", att_id, user["full_name"])
    return {"ok": True}


@app.post("/api/equipments/{rg:path}/fiscal", status_code=201)
async def add_fiscal(rg: str, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("manage_fiscal"))):
    decoded = urllib.parse.unquote(rg)
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    cur = conn.execute(
        "INSERT INTO fiscal_records (equipment_rg, nf_type, nf_number, access_key, issue_date, status, notes, pdf_attachment_id, xml_attachment_id, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (decoded, payload["nf_type"], payload.get("nf_number", ""), payload.get("access_key", ""), payload.get("issue_date", ""), payload.get("status", "Pendente"), payload.get("notes", ""), payload.get("pdf_attachment_id"), payload.get("xml_attachment_id"), user["full_name"], now, now),
    )
    conn.commit()
    conn.close()
    await ws_manager.broadcast("fiscal", "create", decoded, user["full_name"])
    return {"id": cur.lastrowid}


@app.put("/api/fiscal/{fid}")
async def update_fiscal(fid: int, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("manage_fiscal"))):
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    conn.execute("UPDATE fiscal_records SET status = COALESCE(?, status), updated_by = ?, updated_at = ? WHERE id = ?", (payload.get("status"), user["full_name"], now, fid))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("fiscal", "update", fid, user["full_name"])
    return {"ok": True}


@app.delete("/api/fiscal/{fid}")
async def delete_fiscal(fid: int, user: Dict[str, Any] = Depends(require_perm("manage_fiscal"))):
    conn = get_connection()
    conn.execute("DELETE FROM fiscal_records WHERE id = ?", (fid,))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("fiscal", "delete", fid, user["full_name"])
    return {"ok": True}


@app.get("/api/imports")
def list_imports(_user: Dict[str, Any] = Depends(require_perm("view_stock"))):
    conn = get_connection()
    now = datetime.now(timezone.utc).isoformat()
    conn.execute(
        """
        UPDATE import_versions
        SET status = 'APROVADA', approved_at = COALESCE(approved_at, ?)
        WHERE status != 'APROVADA'
          AND (SELECT COUNT(*) FROM import_diffs d WHERE d.version_id = import_versions.id AND d.resolution = 'PENDENTE') = 0
        """,
        (now,),
    )
    conn.commit()
    rows = [
        dict(r)
        for r in conn.execute(
            "SELECT v.*, (SELECT COUNT(*) FROM import_diffs d WHERE d.version_id = v.id AND d.resolution = 'PENDENTE') as pending_count FROM import_versions v ORDER BY v.version_number DESC"
        ).fetchall()
    ]
    conn.close()
    return {"versions": rows}


def _norm_header(h: str) -> str:
    s = unicodedata.normalize("NFD", str(h or ""))
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    return "".join(ch for ch in s.lower() if ch.isalnum())


def _clean_cell(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, (datetime, date)):
        return val.strftime("%d/%m/%Y")
    if isinstance(val, float):
        if val.is_integer():
            return str(int(val))
        return re.sub(r"\.0+$", "", str(val))
    if isinstance(val, int):
        return str(val)
    s = str(val).replace("\u00a0", " ").replace("\ufeff", "").replace("\u200b", "").strip()
    while s.startswith("'"):
        s = s[1:].strip()
    if re.match(r"^\d+\.0+$", s):
        s = re.sub(r"\.0+$", "", s)
    return s


def _clean_compare(val: Any) -> str:
    return re.sub(r"\s+", " ", _clean_cell(val))


def _norm_rg_exact(rg: str) -> str:
    return re.sub(r"\s+", "", _clean_cell(rg)).upper()


def _norm_rg_loose(rg: str) -> str:
    alnum = re.sub(r"[^a-zA-Z0-9]", "", _clean_cell(rg)).upper()
    return alnum.lstrip("0") or alnum


class _HtmlTableParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.rows: List[List[str]] = []
        self._in_row = False
        self._in_cell = False
        self._curr_row: List[str] = []
        self._curr_cell: List[str] = []

    def handle_starttag(self, tag: str, attrs: Any) -> None:
        t = tag.lower()
        if t == "tr":
            self._in_row = True
            self._curr_row = []
        elif t in ("td", "th") and self._in_row:
            self._in_cell = True
            self._curr_cell = []

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("td", "th") and self._in_cell:
            self._curr_row.append("".join(self._curr_cell).strip())
            self._in_cell = False
        elif t == "tr" and self._in_row:
            if any(c.strip() for c in self._curr_row):
                self.rows.append(self._curr_row)
            self._in_row = False

    def handle_data(self, data: str) -> None:
        if self._in_cell:
            self._curr_cell.append(data)


def _extract_matrix_from_upload(content: bytes, filename: str) -> List[List[Any]]:
    ext = Path(filename or "").suffix.lower()
    head = content[:64].lstrip()

    # 1. HTML table disguised as .xls (very common in Log Smart / ERP exports)
    head_lower = content[:1024].lower()
    if b"<table" in head_lower or b"<html" in head_lower:
        parser = _HtmlTableParser()
        decoded = None
        for enc in ("utf-8-sig", "latin-1", "cp1252"):
            try:
                decoded = content.decode(enc)
                break
            except Exception:
                continue
        if decoded:
            parser.feed(decoded)
            if len(parser.rows) >= 2:
                return parser.rows

    # 2. SpreadsheetML XML (.xls XML 2003)
    if b"<workbook" in head_lower or (head.startswith(b"<?xml") and b"<row" in content[:4096].lower()):
        try:
            root = ET.fromstring(content.decode("utf-8-sig", errors="ignore"))
            rows_xml: List[List[str]] = []
            for row_el in root.iter():
                if row_el.tag.lower().endswith("row"):
                    r_vals: List[str] = []
                    for cell_el in row_el:
                        if cell_el.tag.lower().endswith("cell"):
                            txt = "".join(cell_el.itertext()).strip()
                            r_vals.append(txt)
                    if any(v for v in r_vals):
                        rows_xml.append(r_vals)
            if len(rows_xml) >= 2:
                return rows_xml
        except Exception:
            pass

    # 3. Binary .xls (OLE2 compound doc)
    if (ext == ".xls" or content[:4] == b"\xd0\xcf\x11\xe0") and xlrd is not None:
        try:
            book = xlrd.open_workbook(file_contents=content)
            sheet = book.sheet_by_index(0)
            matrix: List[List[Any]] = []
            for r in range(sheet.nrows):
                row_vals: List[Any] = []
                for c in range(sheet.ncols):
                    cell = sheet.cell(r, c)
                    if cell.ctype == xlrd.XL_CELL_DATE:
                        dt_tuple = xlrd.xldate_as_tuple(cell.value, book.datemode)
                        row_vals.append(f"{dt_tuple[2]:02d}/{dt_tuple[1]:02d}/{dt_tuple[0]:04d}")
                    elif cell.ctype == xlrd.XL_CELL_NUMBER and float(cell.value).is_integer():
                        row_vals.append(int(cell.value))
                    else:
                        row_vals.append(cell.value)
                matrix.append(row_vals)
            return matrix
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Erro ao ler arquivo .xls: {exc}")

    # 4. CSV
    if ext == ".csv":
        text = content.decode("utf-8-sig", errors="replace")
        delim = ";" if text.count(";") > text.count(",") else ","
        return list(csv.reader(io.StringIO(text), delimiter=delim))

    # 5. XLSX (ZIP)
    try:
        wb = openpyxl.load_workbook(io.BytesIO(content), data_only=True)
        ws = wb.active
        return [list(r) for r in ws.iter_rows(values_only=True)]
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Não foi possível ler a planilha ({ext or 'arquivo'}): {exc}")


@app.post("/api/imports/upload", status_code=201)
async def upload_import(file: UploadFile = File(...), user: Dict[str, Any] = Depends(require_perm("import_logsmart"))):
    content = await file.read()
    rows_iter = _extract_matrix_from_upload(content, file.filename or "")
    if len(rows_iter) < 2:
        raise HTTPException(status_code=400, detail="Planilha vazia ou sem dados válidos.")

    col_map = {
        "sta": "sta", "cdd": "cdd", "dataestoque": "data_estoque", "dataentradaestoque": "data_estoque",
        "hu": "hu", "contrato": "contrato", "rg": "rg", "nf": "nf", "nflogsmart": "nf", "os": "os",
        "equipamento": "modelo", "modelo": "modelo", "descricao": "descricao", "endereco": "endereco",
        "quantidade": "quantidade", "reservado": "reservado", "saldo": "saldo",
        "status": "status", "condicao": "condicao", "datafabricacao": "data_fabricacao",
        "logomarca": "logomarca", "marca": "logomarca", "etiqueta": "etiqueta",
        "patrimonio": "patrimonio", "voltagem": "voltagem", "legenda": "legenda",
        "clientenacional": "cliente_nacional", "cliente": "cliente_nacional",
        "canal": "canal", "conectividade": "conectividade",
    }

    # Auto-detect header row in first 25 rows
    header_idx = 0
    fallback_idx = -1
    for i in range(min(25, len(rows_iter))):
        has_rg = False
        known = 0
        for c in rows_iter[i]:
            k = _norm_header(_clean_cell(c))
            if k == "rg":
                has_rg = True
            if k in col_map:
                known += 1
        if has_rg and known >= 2:
            header_idx = i
            break
        if has_rg and fallback_idx < 0:
            fallback_idx = i
    else:
        if fallback_idx >= 0:
            header_idx = fallback_idx

    headers = [_clean_cell(h) or f"col_{idx}" for idx, h in enumerate(rows_iter[header_idx])]
    parsed: Dict[str, Dict[str, Any]] = {}
    for row in rows_iter[header_idx + 1:]:
        item: Dict[str, Any] = {"raw": {}}
        for idx, val in enumerate(row):
            h = headers[idx] if idx < len(headers) else f"col_{idx}"
            sval = _clean_cell(val)
            item["raw"][h] = sval
            mapped = col_map.get(_norm_header(h))
            if mapped:
                item[mapped] = sval
        rg = _clean_cell(item.get("rg", ""))
        if not rg or _norm_header(rg) == "rg":
            continue
        item["rg"] = rg
        parsed[rg] = item

    if not parsed:
        raise HTTPException(status_code=400, detail="Nenhum registro com coluna RG válida foi encontrado na planilha.")

    conn = get_connection()
    max_v = conn.execute("SELECT COALESCE(MAX(version_number), 0) FROM import_versions").fetchone()[0]
    next_v = max_v + 1
    now = datetime.now(timezone.utc).isoformat()
    active_rows = [dict(r) for r in conn.execute("SELECT * FROM equipments WHERE is_active = 1").fetchall()]

    exact_map: Dict[str, Dict[str, Any]] = {}
    loose_map: Dict[str, Optional[Dict[str, Any]]] = {}
    for eq in active_rows:
        db_rg = str(eq["rg"])
        exact_map[db_rg] = eq
        exact_map[_norm_rg_exact(db_rg)] = eq
        loose = _norm_rg_loose(db_rg)
        if loose:
            loose_map[loose] = None if loose in loose_map else eq

    comparable_fields = [
        ("cdd", "CDD"), ("logomarca", "Logomarca"), ("modelo", "Modelo"), ("etiqueta", "Etiqueta"),
        ("status", "Status"), ("condicao", "Condição"), ("sta", "STA"), ("data_estoque", "Data Estoque"),
        ("hu", "HU"), ("contrato", "Contrato"), ("nf", "NF"), ("os", "OS"), ("descricao", "Descrição"),
        ("endereco", "Endereço"), ("data_fabricacao", "Data Fabricação"), ("patrimonio", "Patrimônio"),
        ("voltagem", "Voltagem"), ("legenda", "Legenda"), ("cliente_nacional", "Cliente Nacional"),
        ("canal", "Canal"), ("conectividade", "Conectividade"),
    ]

    diffs = []
    seen_db_rgs: Set[str] = set()
    novos = ausentes = alterados = sem_mudanca = 0
    for rg, inc in parsed.items():
        ex = exact_map.get(rg) or exact_map.get(_norm_rg_exact(rg))
        if not ex:
            cand = loose_map.get(_norm_rg_loose(rg))
            if cand:
                ex = cand
        if not ex:
            novos += 1
            diffs.append((rg, "NOVO", "[]", "{}", json.dumps(inc)))
            continue

        canonical_rg = str(ex["rg"])
        seen_db_rgs.add(canonical_rg)
        changed = []
        for f, lbl in comparable_fields:
            if f not in inc:
                continue
            nv = _clean_compare(inc.get(f, ""))
            ov = _clean_compare(ex.get(f, ""))
            if nv != ov:
                changed.append({"field": f, "label": lbl, "previousValue": ov, "newValue": nv, "tecCurrentValue": ov, "isLockedInTec": False})
        if changed:
            alterados += 1
            diffs.append((canonical_rg, "ALTERADO", json.dumps(changed), json.dumps(ex), json.dumps({**inc, "rg": canonical_rg})))
        else:
            sem_mudanca += 1

    for ex in active_rows:
        db_rg = str(ex["rg"])
        if db_rg not in seen_db_rgs:
            ausentes += 1
            diffs.append((db_rg, "AUSENTE", "[]", json.dumps(ex), "{}"))

    summary = {"novos": novos, "ausentes": ausentes, "alterados": alterados, "sem_mudanca": sem_mudanca}
    status_ver = "APROVADA" if not diffs else "EM_CONFERENCIA"
    approved_at = now if not diffs else None
    cur = conn.execute(
        "INSERT INTO import_versions (version_number, filename, stored_path, total_rows, status, summary_json, uploaded_by, created_at, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (next_v, file.filename, file.filename, len(parsed), status_ver, json.dumps(summary), user["full_name"], now, approved_at),
    )
    ver_id = cur.lastrowid
    for rg, dt, cf, pd, nd in diffs:
        conn.execute(
            "INSERT INTO import_diffs (version_id, rg, diff_type, changed_fields_json, previous_data_json, new_data_json, resolution) VALUES (?, ?, ?, ?, ?, ?, 'PENDENTE')",
            (ver_id, rg, dt, cf, pd, nd),
        )
    conn.commit()
    conn.close()
    await ws_manager.broadcast("imports", "upload", ver_id, user["full_name"])
    return {"versionId": ver_id, "versionNumber": next_v, "totalRows": len(parsed), "status": status_ver, "summary": summary}


@app.get("/api/imports/{ver_id}/diffs")
def get_diffs(ver_id: int, diffType: str = "TODOS", resolution: str = "TODOS", _user: Dict[str, Any] = Depends(require_perm("view_stock"))):
    conn = get_connection()
    where = ["version_id = ?"]
    params: List[Any] = [ver_id]
    if diffType and diffType != "TODOS":
        where.append("diff_type = ?")
        params.append(diffType)
    if resolution and resolution != "TODOS":
        where.append("resolution = ?")
        params.append(resolution)
    diffs = [dict(r) for r in conn.execute(f"SELECT * FROM import_diffs WHERE {' AND '.join(where)} ORDER BY id ASC", params).fetchall()]
    conn.close()
    return {"diffs": diffs}


def _apply_diff_resolution(conn: sqlite3.Connection, diff_id: int, resolution: str, actor_name: str):
    diff = conn.execute("SELECT * FROM import_diffs WHERE id = ?", (diff_id,)).fetchone()
    if not diff:
        return
    now = datetime.now(timezone.utc).isoformat()
    rg = diff["rg"]
    dt = diff["diff_type"]
    nd = json.loads(diff["new_data_json"] or "{}")
    allowed_fields = {
        "cdd", "logomarca", "modelo", "etiqueta", "status", "condicao", "sta", "data_estoque",
        "hu", "contrato", "nf", "os", "descricao", "endereco", "data_fabricacao", "patrimonio",
        "voltagem", "legenda", "cliente_nacional", "canal", "conectividade",
    }
    if dt == "NOVO" and resolution == "ACEITAR":
        existing = conn.execute("SELECT id FROM equipments WHERE rg = ?", (rg,)).fetchone()
        if existing:
            conn.execute(
                """
                UPDATE equipments SET
                  cdd=?, logomarca=?, modelo=?, etiqueta=?, status=?, condicao=?, sta=?, data_estoque=?,
                  hu=?, contrato=?, nf=?, os=?, descricao=?, endereco=?, data_fabricacao=?, patrimonio=?,
                  voltagem=?, legenda=?, cliente_nacional=?, canal=?, conectividade=?, logsmart_raw_json=?,
                  source_version_id=?, is_active=1, updated_at=?, updated_by=?
                WHERE rg=?
                """,
                (
                    nd.get("cdd", ""), nd.get("logomarca", ""), nd.get("modelo", ""), nd.get("etiqueta", ""),
                    nd.get("status", "Disponível"), nd.get("condicao", ""), nd.get("sta", ""), nd.get("data_estoque", ""),
                    nd.get("hu", ""), nd.get("contrato", ""), nd.get("nf", ""), nd.get("os", ""),
                    nd.get("descricao", ""), nd.get("endereco", ""), nd.get("data_fabricacao", ""), nd.get("patrimonio", ""),
                    nd.get("voltagem", ""), nd.get("legenda", ""), nd.get("cliente_nacional", ""), nd.get("canal", ""),
                    nd.get("conectividade", ""), json.dumps(nd.get("raw", {})), diff["version_id"], now, actor_name, rg,
                ),
            )
        else:
            conn.execute(
                """
                INSERT INTO equipments (
                  rg, cdd, logomarca, modelo, etiqueta, status, condicao, sta, data_estoque, hu,
                  contrato, nf, os, descricao, endereco, data_fabricacao, patrimonio, voltagem,
                  legenda, cliente_nacional, canal, conectividade, logsmart_raw_json, source_version_id,
                  is_active, created_at, updated_at, updated_by
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
                """,
                (
                    rg, nd.get("cdd", ""), nd.get("logomarca", ""), nd.get("modelo", ""), nd.get("etiqueta", ""),
                    nd.get("status", "Disponível"), nd.get("condicao", ""), nd.get("sta", ""), nd.get("data_estoque", ""),
                    nd.get("hu", ""), nd.get("contrato", ""), nd.get("nf", ""), nd.get("os", ""),
                    nd.get("descricao", ""), nd.get("endereco", ""), nd.get("data_fabricacao", ""), nd.get("patrimonio", ""),
                    nd.get("voltagem", ""), nd.get("legenda", ""), nd.get("cliente_nacional", ""), nd.get("canal", ""),
                    nd.get("conectividade", ""), json.dumps(nd.get("raw", {})), diff["version_id"], now, now, actor_name,
                ),
            )
    elif dt == "ALTERADO" and resolution == "ACEITAR":
        changed = json.loads(diff["changed_fields_json"] or "[]")
        sets, params = [], []
        for ch in changed:
            fld = ch.get("field")
            if fld in allowed_fields:
                sets.append(f"{fld} = ?")
                params.append(ch.get("newValue", ""))
        sets.extend(["logsmart_raw_json = ?", "source_version_id = ?", "updated_at = ?", "updated_by = ?"])
        params.extend([json.dumps(nd.get("raw", {})), diff["version_id"], now, actor_name, rg])
        conn.execute(f"UPDATE equipments SET {', '.join(sets)} WHERE rg = ?", params)
    elif dt == "AUSENTE" and resolution == "CONFIRMAR_SAIDA":
        ex = conn.execute("SELECT * FROM equipments WHERE rg = ?", (rg,)).fetchone()
        if ex:
            conn.execute("UPDATE equipments SET is_active = 0, updated_at = ?, updated_by = ? WHERE rg = ?", (now, actor_name, rg))
            conn.execute(
                "INSERT INTO exit_history (equipment_rg, cdd, logomarca, modelo, etiqueta, exit_date, responsible, reason, observations, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'Saída confirmada via planilha', '', ?, ?)",
                (rg, ex["cdd"], ex["logomarca"], ex["modelo"], ex["etiqueta"], now[:10], actor_name, actor_name, now),
            )
    conn.execute("UPDATE import_diffs SET resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ?", (resolution, actor_name, now, diff_id))
    pending_count = conn.execute(
        "SELECT COUNT(*) FROM import_diffs WHERE version_id = ? AND resolution = 'PENDENTE'",
        (diff["version_id"],),
    ).fetchone()[0]
    conn.execute(
        "UPDATE import_versions SET status = ?, approved_at = ? WHERE id = ?",
        ("APROVADA" if pending_count == 0 else "PARCIAL", now if pending_count == 0 else None, diff["version_id"]),
    )


@app.post("/api/imports/diffs/{diff_id}/resolve")
async def resolve_diff(diff_id: int, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("approve_import"))):
    conn = get_connection()
    _apply_diff_resolution(conn, diff_id, payload["resolution"], user["full_name"])
    sync_equipment_catalogs(conn)
    conn.commit()
    conn.close()
    await ws_manager.broadcast("imports", "resolve", diff_id, user["full_name"])
    return {"ok": True}


@app.post("/api/imports/{ver_id}/batch-resolve")
async def batch_resolve_diffs(ver_id: int, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("approve_import"))):
    conn = get_connection()
    ids = payload.get("diffIds") or [r["id"] for r in conn.execute("SELECT id FROM import_diffs WHERE version_id = ? AND resolution = 'PENDENTE'", (ver_id,)).fetchall()]
    for did in ids:
        _apply_diff_resolution(conn, did, payload["resolution"], user["full_name"])
    sync_equipment_catalogs(conn)
    conn.commit()
    conn.close()
    await ws_manager.broadcast("imports", "batch_resolve", ver_id, user["full_name"])
    return {"ok": True, "count": len(ids)}


@app.post("/api/imports/{ver_id}/approve-all")
async def approve_all_diffs(ver_id: int, payload: Dict[str, Any] = None, user: Dict[str, Any] = Depends(require_perm("approve_import"))):
    absent_action = "CONFIRMAR_SAIDA" if (payload or {}).get("absentAction") == "CONFIRMAR_SAIDA" else "MANTER_CADASTRO"
    conn = get_connection()
    pending = conn.execute(
        "SELECT id, diff_type FROM import_diffs WHERE version_id = ? AND resolution = 'PENDENTE'",
        (ver_id,),
    ).fetchall()
    for row in pending:
        res = absent_action if row["diff_type"] == "AUSENTE" else "ACEITAR"
        _apply_diff_resolution(conn, row["id"], res, user["full_name"])
    now = datetime.now(timezone.utc).isoformat()
    conn.execute(
        "UPDATE import_versions SET status = 'APROVADA', approved_at = COALESCE(approved_at, ?) WHERE id = ?",
        (now, ver_id),
    )
    sync_equipment_catalogs(conn)
    conn.commit()
    conn.close()
    await ws_manager.broadcast("imports", "approve_all", ver_id, user["full_name"])
    await ws_manager.broadcast("equipments", "import_approve", ver_id, user["full_name"])
    return {"ok": True, "resolvedCount": len(pending)}


@app.get("/api/inventories")
def list_inventories(_user: Dict[str, Any] = Depends(require_perm("view_stock"))):
    conn = get_connection()
    rows = [
        dict(r)
        for r in conn.execute(
            "SELECT i.*, (SELECT COUNT(DISTINCT s.rg) FROM inventory_scans s WHERE s.inventory_id = i.id AND s.scan_status = 'ENCONTRADO') as found_count, (SELECT COUNT(*) FROM inventory_scans s WHERE s.inventory_id = i.id AND s.scan_status = 'NAO_CADASTRADO') as unregistered_count FROM inventories i ORDER BY i.id DESC"
        ).fetchall()
    ]
    conn.close()
    return {"inventories": rows}


@app.post("/api/inventories", status_code=201)
async def create_inventory(payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("run_inventory"))):
    cdd = payload.get("cdd_filter") or "TODOS"
    conn = get_connection()
    expected = conn.execute(
        "SELECT COUNT(*) FROM equipments WHERE is_active = 1" + ("" if cdd == "TODOS" else " AND cdd = ?"),
        () if cdd == "TODOS" else (cdd,),
    ).fetchone()[0]
    now = datetime.now(timezone.utc)
    code = f"INV-{now.strftime('%Y%m%d-%H%M%S')}"
    cur = conn.execute(
        "INSERT INTO inventories (code, title, inventory_type, cdd_filter, status, responsible_name, expected_count, created_by, created_at) VALUES (?, ?, ?, ?, 'ABERTO', ?, ?, ?, ?)",
        (code, payload.get("title") or "Inventário TEC", payload.get("inventory_type", "SEMANAL"), cdd, payload.get("responsible_name") or user["full_name"], expected, user["full_name"], now.isoformat()),
    )
    conn.commit()
    inv_id = cur.lastrowid
    conn.close()
    await ws_manager.broadcast("inventories", "create", inv_id, user["full_name"])
    return {"id": inv_id, "code": code}


@app.get("/api/inventories/{inv_id}")
def get_inventory(inv_id: int, _user: Dict[str, Any] = Depends(require_perm("view_stock"))):
    conn = get_connection()
    inv = conn.execute("SELECT * FROM inventories WHERE id = ?", (inv_id,)).fetchone()
    if not inv:
        conn.close()
        raise HTTPException(status_code=404, detail="Inventário não encontrado.")
    cdd = inv["cdd_filter"]
    expected = [
        dict(r)
        for r in conn.execute(
            "SELECT id, rg, cdd, logomarca, modelo, etiqueta, status, condicao FROM equipments WHERE is_active = 1" + ("" if cdd == "TODOS" else " AND cdd = ?"),
            () if cdd == "TODOS" else (cdd,),
        ).fetchall()
    ]
    scans = [dict(r) for r in conn.execute("SELECT * FROM inventory_scans WHERE inventory_id = ? ORDER BY scanned_at DESC", (inv_id,)).fetchall()]
    conn.close()
    scanned_rgs = {s["rg"] for s in scans}
    missing = [e for e in expected if e["rg"] not in scanned_rgs]
    found = [e for e in expected if e["rg"] in scanned_rgs]
    unreg = [s for s in scans if s["scan_status"] == "NAO_CADASTRADO"]
    return {
        "inventory": dict(inv),
        "stats": {"expected": len(expected), "found": len(found), "missing": len(missing), "unregistered": len(unreg), "duplicates": 0},
        "scans": scans,
        "missingEquipments": missing,
        "foundEquipments": found,
        "unregisteredScans": unreg,
    }


@app.put("/api/inventories/{inv_id}/status")
async def update_inv_status(inv_id: int, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("run_inventory"))):
    conn = get_connection()
    conn.execute("UPDATE inventories SET status = ? WHERE id = ?", (payload["status"], inv_id))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("inventories", "status", inv_id, user["full_name"])
    return {"ok": True}


@app.post("/api/inventories/{inv_id}/scan", status_code=201)
async def scan_inventory(inv_id: int, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("run_inventory"))):
    code = str(payload.get("rg", "")).strip()
    conn = get_connection()
    eq = conn.execute("SELECT * FROM equipments WHERE is_active = 1 AND (rg = ? OR etiqueta = ?)", (code, code)).fetchone()
    resolved_rg = eq["rg"] if eq else code
    dup = conn.execute("SELECT * FROM inventory_scans WHERE inventory_id = ? AND rg = ?", (inv_id, resolved_rg)).fetchone()
    if dup:
        conn.close()
        raise HTTPException(status_code=409, detail=f"RG {resolved_rg} já bipado por {dup['scanned_by']}.")
    scan_status = "ENCONTRADO" if eq else "NAO_CADASTRADO"
    now = datetime.now(timezone.utc).isoformat()
    cur = conn.execute(
        "INSERT INTO inventory_scans (inventory_id, rg, scan_status, read_method, found_cdd, scanned_by, scanned_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (inv_id, resolved_rg, scan_status, payload.get("read_method", "MANUAL"), eq["cdd"] if eq else "", user["full_name"], now),
    )
    conn.commit()
    conn.close()
    await ws_manager.broadcast("inventories", "scan", inv_id, user["full_name"])
    return {"scanId": cur.lastrowid, "rg": resolved_rg, "scanStatus": scan_status}


@app.post("/api/inventories/{inv_id}/apply-conference")
async def apply_inv_conference(inv_id: int, user: Dict[str, Any] = Depends(require_perm("approve_inventory"))):
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    conn.execute("UPDATE inventories SET status = 'CONCLUIDO', closed_at = ?, applied_to_stock = 1 WHERE id = ?", (now, inv_id))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("inventories", "conclude", inv_id, user["full_name"])
    return {"ok": True}


@app.get("/api/scanner/lookup")
def scanner_lookup(code: str = "", _user: Dict[str, Any] = Depends(require_perm("view_stock"))):
    conn = get_connection()
    eq = conn.execute("SELECT * FROM equipments WHERE is_active = 1 AND (rg = ? OR etiqueta = ?)", (code.strip(), code.strip())).fetchone()
    conn.close()
    return {"found": bool(eq), "equipment": dict(eq) if eq else None}


@app.get("/api/exits")
def list_exits(q: str = "", _user: Dict[str, Any] = Depends(require_perm("view_stock"))):
    conn = get_connection()
    if q.strip():
        like = f"%{q.strip()}%"
        rows = [dict(r) for r in conn.execute("SELECT * FROM exit_history WHERE equipment_rg LIKE ? OR modelo LIKE ? OR responsible LIKE ? OR reason LIKE ? ORDER BY exit_date DESC", (like, like, like, like)).fetchall()]
    else:
        rows = [dict(r) for r in conn.execute("SELECT * FROM exit_history ORDER BY exit_date DESC").fetchall()]
    conn.close()
    return {"exits": rows}


@app.post("/api/equipments/{rg:path}/exit")
async def record_exit(rg: str, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("record_exit"))):
    decoded = urllib.parse.unquote(rg)
    conn = get_connection()
    eq = conn.execute("SELECT * FROM equipments WHERE rg = ? AND is_active = 1", (decoded,)).fetchone()
    if not eq:
        conn.close()
        raise HTTPException(status_code=404, detail="Equipamento não encontrado.")
    now = datetime.now(timezone.utc).isoformat()
    conn.execute("UPDATE equipments SET is_active = 0, updated_at = ?, updated_by = ? WHERE rg = ?", (now, user["full_name"], decoded))
    conn.execute(
        "INSERT INTO exit_history (equipment_rg, cdd, logomarca, modelo, etiqueta, exit_date, responsible, reason, observations, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (decoded, eq["cdd"], eq["logomarca"], eq["modelo"], eq["etiqueta"], payload.get("exit_date", now[:10]), payload.get("responsible", user["full_name"]), payload.get("reason", ""), payload.get("observations", ""), user["full_name"], now),
    )
    conn.commit()
    conn.close()
    await ws_manager.broadcast("exits", "create", decoded, user["full_name"])
    return {"ok": True}


@app.post("/api/exits/{eid}/restore")
async def restore_exit(eid: int, user: Dict[str, Any] = Depends(require_perm("record_exit"))):
    conn = get_connection()
    row = conn.execute("SELECT equipment_rg FROM exit_history WHERE id = ?", (eid,)).fetchone()
    if row:
        now = datetime.now(timezone.utc).isoformat()
        conn.execute("UPDATE equipments SET is_active = 1, updated_at = ?, updated_by = ? WHERE rg = ?", (now, user["full_name"], row["equipment_rg"]))
        conn.execute("DELETE FROM exit_history WHERE id = ?", (eid,))
        conn.commit()
    conn.close()
    await ws_manager.broadcast("exits", "restore", eid, user["full_name"])
    return {"ok": True}


@app.get("/api/catalogs")
def get_catalogs(_user: Dict[str, Any] = Depends(get_current_user)):
    conn = get_connection()
    sync_equipment_catalogs(conn)
    conn.commit()
    raw_rows = [dict(r) for r in conn.execute("SELECT * FROM catalogs WHERE is_active = 1 ORDER BY catalog_type, sort_order, name").fetchall()]
    conn.close()
    seen: Set[str] = set()
    rows = []
    for c in raw_rows:
        key = f"{c['catalog_type']}:{str(c['name'] or '').strip().lower()}"
        if key in seen:
            continue
        seen.add(key)
        rows.append(c)
    return {"catalogs": rows}


@app.post("/api/catalogs", status_code=201)
async def upsert_catalog(payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("manage_settings"))):
    conn = get_connection()
    conn.execute(
        "INSERT INTO catalogs (catalog_type, name, color) VALUES (?, ?, ?) ON CONFLICT(catalog_type, name) DO UPDATE SET color = excluded.color, is_active = 1",
        (payload["catalog_type"], payload["name"], payload.get("color", "#475569")),
    )
    conn.commit()
    conn.close()
    await ws_manager.broadcast("catalogs", "upsert", payload["name"], user["full_name"])
    return {"ok": True}


@app.delete("/api/catalogs/{cid}")
async def delete_catalog(cid: int, user: Dict[str, Any] = Depends(require_perm("manage_settings"))):
    conn = get_connection()
    conn.execute("UPDATE catalogs SET is_active = 0 WHERE id = ?", (cid,))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("catalogs", "delete", cid, user["full_name"])
    return {"ok": True}


@app.get("/api/settings")
def get_settings(_user: Dict[str, Any] = Depends(get_current_user)):
    conn = get_connection()
    rows = conn.execute("SELECT key, value_json FROM app_settings").fetchall()
    conn.close()
    return {"settings": {r["key"]: json.loads(r["value_json"]) for r in rows}}


@app.put("/api/settings/{key}")
async def put_setting(key: str, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("manage_settings"))):
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    conn.execute(
        "INSERT INTO app_settings VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        (key, json.dumps(payload), now),
    )
    conn.commit()
    conn.close()
    await ws_manager.broadcast("settings", "update", key, user["full_name"])
    return {"ok": True}


@app.get("/api/users")
def list_users(_user: Dict[str, Any] = Depends(require_any_perm(["manage_users", "reset_user_passwords"]))):
    conn = get_connection()
    rows = conn.execute("SELECT id, username, full_name, role, permissions_json, is_active FROM users ORDER BY id").fetchall()
    conn.close()
    return {
        "users": [
            {
                "id": r["id"],
                "username": r["username"],
                "full_name": r["full_name"],
                "role": r["role"],
                "is_active": bool(r["is_active"]),
                "permissions": resolve_permissions(r["role"], r["permissions_json"]),
            }
            for r in rows
        ],
        "allPermissions": ALL_PERMISSIONS,
        "roleDefaults": ROLE_DEFAULT_PERMISSIONS,
    }


@app.post("/api/users", status_code=201)
async def create_user(payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("manage_users"))):
    uname = str(payload.get("username", "")).strip()
    fname = str(payload.get("full_name", "")).strip()
    pw = str(payload.get("password", ""))
    if not uname or not fname or len(pw) < 4:
        raise HTTPException(status_code=400, detail="Informe usuário, nome completo e senha com ao menos 4 caracteres.")
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    exists = conn.execute("SELECT id FROM users WHERE LOWER(username) = LOWER(?)", (uname,)).fetchone()
    if exists:
        conn.close()
        raise HTTPException(status_code=409, detail="Nome de usuário já cadastrado.")
    perms = payload.get("permissions")
    perms_json = json.dumps(perms) if isinstance(perms, list) else None
    cur = conn.execute(
        "INSERT INTO users (username, full_name, password_hash, role, permissions_json, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
        (uname, fname, hash_password(pw), payload.get("role", "OPERADOR"), perms_json, now, now),
    )
    conn.commit()
    uid = cur.lastrowid
    conn.close()
    await ws_manager.broadcast("users", "create", uid, user["full_name"])
    return {"id": uid}


@app.put("/api/users/{uid}/password")
async def update_user_password(
    uid: int,
    payload: Dict[str, Any],
    user: Dict[str, Any] = Depends(require_any_perm(["manage_users", "reset_user_passwords"])),
):
    new_pw = payload.get("password")
    if not isinstance(new_pw, str) or len(new_pw) < 4 or len(new_pw) > 128:
        raise HTTPException(status_code=400, detail="A nova senha deve ter entre 4 e 128 caracteres.")
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    target = conn.execute("SELECT id, role FROM users WHERE id = ?", (uid,)).fetchone()
    if not target:
        conn.close()
        raise HTTPException(status_code=404, detail="Usuário não encontrado.")
    if target["role"] == "ADMINISTRADOR" and user["role"] != "ADMINISTRADOR":
        conn.close()
        raise HTTPException(status_code=403, detail="Apenas Administradores podem alterar a senha de um Administrador.")
    conn.execute("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", (hash_password(new_pw), now, uid))
    conn.execute("DELETE FROM sessions WHERE user_id = ? AND token != ?", (uid, user.get("token", "")))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("users", "update", uid, user["full_name"])
    return {"ok": True}


@app.put("/api/users/{uid}")
async def update_user(uid: int, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("manage_users"))):
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    target = conn.execute("SELECT id, role FROM users WHERE id = ?", (uid,)).fetchone()
    if not target:
        conn.close()
        raise HTTPException(status_code=404, detail="Usuário não encontrado.")
    if target["role"] == "ADMINISTRADOR" and user["role"] != "ADMINISTRADOR":
        conn.close()
        raise HTTPException(status_code=403, detail="Apenas Administradores podem alterar contas de Administradores.")
    if payload.get("role") == "ADMINISTRADOR" and user["role"] != "ADMINISTRADOR":
        conn.close()
        raise HTTPException(status_code=403, detail="Apenas Administradores podem atribuir o perfil Administrador.")
    if uid == user["id"] and payload.get("is_active") is False:
        conn.close()
        raise HTTPException(status_code=400, detail="Você não pode bloquear o próprio usuário logado.")
    sets = ["updated_at = ?"]
    params: List[Any] = [now]
    if isinstance(payload.get("full_name"), str) and payload["full_name"].strip():
        sets.append("full_name = ?")
        params.append(payload["full_name"].strip())
    if payload.get("role"):
        sets.append("role = ?")
        params.append(payload["role"])
    if "permissions" in payload:
        perms = payload["permissions"]
        sets.append("permissions_json = ?")
        params.append(json.dumps(perms) if isinstance(perms, list) else None)
    if "is_active" in payload:
        sets.append("is_active = ?")
        params.append(1 if payload["is_active"] else 0)
    pw = payload.get("password")
    if isinstance(pw, str) and 4 <= len(pw) <= 128:
        sets.append("password_hash = ?")
        params.append(hash_password(pw))
    params.append(uid)
    conn.execute(f"UPDATE users SET {', '.join(sets)} WHERE id = ?", tuple(params))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("users", "update", uid, user["full_name"])
    return {"ok": True}


@app.get("/api/system/network-info")
def network_info(user: Dict[str, Any] = Depends(get_current_user)):
    configured_port = _get_configured_port()
    lan_ips = []
    try:
        hostname = socket.gethostname()
        for ip in socket.gethostbyname_ex(hostname)[2]:
            if not ip.startswith("127."):
                lan_ips.append({
                    "interface": "Rede Local",
                    "ip": ip,
                    "url": f"http://{ip}:{PORT}",
                    "configuredUrl": f"http://{ip}:{configured_port}",
                })
    except Exception:
        pass
    primary = lan_ips[0]["url"] if lan_ips else f"http://localhost:{PORT}"
    configured_primary = lan_ips[0]["configuredUrl"] if lan_ips else f"http://localhost:{configured_port}"
    img = qrcode.make(primary)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    qr_data = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
    return {
        "port": PORT,
        "configuredPort": configured_port,
        "availablePorts": AVAILABLE_PORTS,
        "primaryUrl": primary,
        "configuredPrimaryUrl": configured_primary,
        "qrDataUrl": qr_data,
        "lanIps": lan_ips,
        "paths": get_tec_paths() if user["role"] == "ADMINISTRADOR" else None,
    }


@app.put("/api/system/port")
def update_port(payload: Dict[str, Any], _user: Dict[str, Any] = Depends(require_perm("manage_settings"))):
    try:
        port_num = int(payload.get("port", 3000))
    except Exception:
        raise HTTPException(status_code=400, detail="Porta inválida.")
    if port_num < 1024 or port_num > 65535:
        raise HTTPException(status_code=400, detail="Informe uma porta entre 1024 e 65535.")
    paths = ensure_tec_directories()
    cfg_file = Path(paths["configuracoes"]) / "server_config.json"
    cfg_file.write_text(
        json.dumps({"port": port_num, "availablePorts": AVAILABLE_PORTS, "updatedAt": datetime.now(timezone.utc).isoformat()}, indent=2),
        encoding="utf-8",
    )
    return {"ok": True, "configuredPort": port_num}


@app.put("/api/system/paths")
def update_paths(payload: Dict[str, Any], _user: Dict[str, Any] = Depends(require_admin)):
    root = str(payload.get("root", "")).strip()
    if not root:
        raise HTTPException(status_code=400, detail="Caminho inválido.")
    paths = ensure_tec_directories(root)
    (get_app_base_dir() / "tec_paths.json").write_text(json.dumps({"root": paths["root"]}, indent=2), encoding="utf-8")
    return {"ok": True, "paths": paths}


@app.get("/api/backups")
def list_backups(_user: Dict[str, Any] = Depends(require_perm("view_stock"))):
    conn = get_connection()
    rows = [dict(r) for r in conn.execute("SELECT * FROM backup_history ORDER BY created_at DESC").fetchall()]
    conn.close()
    return {"backups": rows}


@app.post("/api/backups/create", status_code=201)
async def create_backup(payload: Dict[str, Any] = None, user: Dict[str, Any] = Depends(require_perm("manage_backups"))):
    paths = ensure_tec_directories()
    stamp = datetime.now().strftime("%Y-%m-%d_%H-%M-%S")
    fname = f"tec_backup_{stamp}.zip"
    zip_path = Path(paths["backups"]) / fname
    db_path = get_db_path()
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.write(db_path, "banco_de_dados/tec_estoque.db")
        for folder in ("fotografias", "documentos", "planilhas", "inventarios", "relatorios", "configuracoes", "oficina_anexos"):
            fdir = Path(paths["root"]) / folder
            if fdir.exists():
                for file in fdir.rglob("*"):
                    if file.is_file():
                        zf.write(file, f"{folder}/{file.relative_to(fdir)}")
        manifest = {"app": "ESTOQUE TEC. MOVIMENTAÇÃO", "createdAt": datetime.now(timezone.utc).isoformat(), "createdBy": user["full_name"]}
        zf.writestr("manifest.json", json.dumps(manifest, indent=2))
    size = zip_path.stat().st_size
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    conn.execute("INSERT INTO backup_history (filename, rel_path, size_bytes, backup_type, created_by, created_at, notes) VALUES (?, ?, ?, 'MANUAL', ?, ?, ?)", (fname, fname, size, user["full_name"], now, (payload or {}).get("notes", "")))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("backups", "create", fname, user["full_name"])
    return {"filename": fname, "sizeBytes": size, "createdAt": now}


@app.get("/api/backups/{filename}/download")
def download_backup(filename: str, _user: Dict[str, Any] = Depends(require_perm("manage_backups"))):
    abs_path = Path(get_tec_paths()["backups"]) / Path(filename).name
    if not abs_path.exists():
        raise HTTPException(status_code=404, detail="Backup não encontrado.")
    return FileResponse(str(abs_path), media_type="application/zip", filename=abs_path.name)


@app.post("/api/backups/inspect")
async def inspect_backup(file: UploadFile = File(...), _user: Dict[str, Any] = Depends(require_perm("manage_backups"))):
    raw = await file.read()
    with zipfile.ZipFile(io.BytesIO(raw), "r") as zf:
        names = zf.namelist()
        if "banco_de_dados/tec_estoque.db" not in names:
            raise HTTPException(status_code=400, detail="Backup inválido.")
        manifest = json.loads(zf.read("manifest.json").decode("utf-8")) if "manifest.json" in names else {}
        return {"valid": True, "totalEntries": len(names), "manifest": manifest}


@app.post("/api/backups/restore")
async def restore_backup(file: UploadFile = File(...), user: Dict[str, Any] = Depends(require_perm("manage_backups"))):
    raw = await file.read()
    paths = ensure_tec_directories()
    db_path = get_db_path()
    with zipfile.ZipFile(io.BytesIO(raw), "r") as zf:
        db_path.write_bytes(zf.read("banco_de_dados/tec_estoque.db"))
        for member in zf.infolist():
            if member.is_dir():
                continue
            top = member.filename.split("/")[0]
            if top in ("fotografias", "documentos", "planilhas", "inventarios", "relatorios", "configuracoes", "oficina_anexos"):
                target = Path(paths["root"]) / member.filename
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(zf.read(member.filename))
    await ws_manager.broadcast("backups", "restore", "full", user["full_name"])
    return {"ok": True}


# ==================== OFICINA (OS) & INTEGRACAO COM ESTOQUE ====================

def _sanitize_oficina_part(value: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]", "_", str(value or ""))
    return cleaned[:80]


def _resolve_oficina_file(rel_path: str) -> Path:
    base = Path(ensure_tec_directories()["oficina_anexos"]).resolve()
    target = (base / Path(rel_path).name).resolve()
    if target != base and base not in target.parents:
        raise HTTPException(status_code=400, detail="Caminho de anexo inválido.")
    return target


@app.get("/api/oficina/state")
def get_oficina_state(_user: Dict[str, Any] = Depends(require_perm("view_stock"))):
    conn = get_connection()
    rows = conn.execute("SELECT key, value_json FROM oficina_state").fetchall()
    data_map = {r["key"]: r["value_json"] for r in rows}

    def safe_load(raw: Optional[str], fallback: Any) -> Any:
        if not raw:
            return fallback
        try:
            return json.loads(raw)
        except Exception:
            return fallback

    initialized = bool(safe_load(data_map.get("initialized"), False))
    updated_at = int(safe_load(data_map.get("updatedAt"), 0) or 0)
    orders = safe_load(data_map.get("orders"), [])
    parts = safe_load(data_map.get("parts"), [])
    config = safe_load(data_map.get("config"), None)

    if not initialized:
        paths = ensure_tec_directories()
        for candidate in (Path(paths["root"]) / "oficina-db.json", Path("data") / "oficina-db.json"):
            if candidate.exists():
                try:
                    raw_legacy = json.loads(candidate.read_text(encoding="utf-8"))
                    if isinstance(raw_legacy, dict):
                        initialized = bool(raw_legacy.get("initialized", True))
                        updated_at = int(raw_legacy.get("updatedAt") or int(datetime.now(timezone.utc).timestamp() * 1000))
                        orders = raw_legacy.get("orders") if isinstance(raw_legacy.get("orders"), list) else []
                        parts = raw_legacy.get("parts") if isinstance(raw_legacy.get("parts"), list) else []
                        config = raw_legacy.get("config") if isinstance(raw_legacy.get("config"), dict) else None
                        now = datetime.now(timezone.utc).isoformat()
                        for k, v in (
                            ("initialized", initialized),
                            ("updatedAt", updated_at),
                            ("orders", orders),
                            ("parts", parts),
                            ("config", config),
                        ):
                            conn.execute(
                                """
                                INSERT INTO oficina_state (key, value_json, updated_at) VALUES (?, ?, ?)
                                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
                                """,
                                (k, json.dumps(v), now),
                            )
                        conn.commit()
                        break
                except Exception:
                    pass

    maint_rows = conn.execute(
        """
        SELECT rg, cdd, logomarca, modelo, etiqueta, status, condicao, os, data_estoque, tag_comment, updated_at
        FROM equipments
        WHERE is_active = 1
          AND (NORM_PT(condicao) LIKE '%manutencao%' OR NORM_PT(status) LIKE '%manutencao%')
        ORDER BY updated_at DESC, rg ASC
        """
    ).fetchall()
    cdds = [r[0] for r in conn.execute("SELECT DISTINCT TRIM(cdd) FROM equipments WHERE is_active = 1 AND TRIM(cdd) != ''").fetchall()]
    marcas = [r[0] for r in conn.execute("SELECT DISTINCT TRIM(logomarca) FROM equipments WHERE is_active = 1 AND TRIM(logomarca) != ''").fetchall()]
    modelos = [r[0] for r in conn.execute("SELECT DISTINCT TRIM(modelo) FROM equipments WHERE is_active = 1 AND TRIM(modelo) != ''").fetchall()]
    conn.close()

    return {
        "initialized": initialized,
        "updatedAt": updated_at,
        "orders": orders,
        "parts": parts,
        "config": config,
        "stockMaintenanceEquipments": [dict(r) for r in maint_rows],
        "stockCatalogHints": {"cdds": cdds, "marcas": marcas, "modelos": modelos},
    }


@app.put("/api/oficina/state")
async def save_oficina_state(
    payload: Dict[str, Any],
    user: Dict[str, Any] = Depends(require_any_perm(["edit_stock", "batch_edit", "manage_scrap", "run_inventory"])),
):
    orders = payload.get("orders")
    parts = payload.get("parts")
    if not isinstance(orders, list) or not isinstance(parts, list):
        raise HTTPException(status_code=400, detail="Payload inválido para estado da Oficina.")
    now = datetime.now(timezone.utc).isoformat()
    next_updated_at = int(datetime.now(timezone.utc).timestamp() * 1000)
    conn = get_connection()
    for k, v in (
        ("initialized", True),
        ("updatedAt", next_updated_at),
        ("orders", orders),
        ("parts", parts),
        ("config", payload.get("config")),
    ):
        conn.execute(
            """
            INSERT INTO oficina_state (key, value_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            """,
            (k, json.dumps(v), now),
        )
    conn.commit()
    conn.close()
    await ws_manager.broadcast("oficina", "update", "state", user["full_name"])
    return {"ok": True, "updatedAt": next_updated_at}


@app.post("/api/oficina/sync-stock-condition")
async def sync_stock_condition_from_oficina(
    payload: Dict[str, Any],
    user: Dict[str, Any] = Depends(require_any_perm(["edit_stock", "manage_scrap"])),
):
    clean_rg = str(payload.get("rg") or "").strip()
    condicao = str(payload.get("condicao") or "").strip()
    status = str(payload.get("status") or "").strip()
    obs = str(payload.get("obs") or "").strip()
    if not clean_rg or not condicao:
        raise HTTPException(status_code=400, detail="Informe RG e nova condição para atualizar o Estoque.")
    conn = get_connection()
    eq = conn.execute("SELECT rg, condicao, status FROM equipments WHERE rg = ? AND is_active = 1", (clean_rg,)).fetchone()
    if not eq:
        conn.close()
        raise HTTPException(status_code=404, detail=f"Equipamento RG {clean_rg} não encontrado no estoque ativo.")
    now = datetime.now(timezone.utc).isoformat()
    next_status = status or eq["status"]
    conn.execute(
        "UPDATE equipments SET condicao = ?, status = ?, updated_at = ?, updated_by = ? WHERE rg = ?",
        (condicao, next_status, now, user["full_name"], clean_rg),
    )
    sync_equipment_catalogs(conn)
    conn.execute(
        """
        INSERT INTO movement_logs (equipment_rg, action_type, summary, details_json, user_name, created_at)
        VALUES (?, 'OFICINA_RETORNO', ?, ?, ?, ?)
        """,
        (
            clean_rg,
            f'Oficina atualizou condição para "{condicao}"' + (f" · {obs}" if obs else ""),
            json.dumps({"previousCondicao": eq["condicao"], "condicao": condicao, "previousStatus": eq["status"], "status": next_status}),
            user["full_name"],
            now,
        ),
    )
    conn.commit()
    conn.close()
    await ws_manager.broadcast("equipments", "update", clean_rg, user["full_name"])
    return {"ok": True, "rg": clean_rg, "condicao": condicao, "status": next_status}


@app.get("/api/oficina/attachments/{order_id}/{slot}")
def get_oficina_attachment(
    order_id: str,
    slot: str,
    _user: Dict[str, Any] = Depends(require_perm("view_stock")),
):
    conn = get_connection()
    row = conn.execute(
        "SELECT order_id, slot, file_name, mime_type, rel_path, uploaded_at FROM oficina_attachments WHERE order_id = ? AND slot = ?",
        (order_id.strip(), slot.strip()),
    ).fetchone()
    conn.close()
    if not row:
        raise HTTPException(status_code=404, detail="Anexo da oficina não encontrado.")
    abs_path = _resolve_oficina_file(row["rel_path"])
    if not abs_path.exists():
        raise HTTPException(status_code=404, detail="Arquivo físico do anexo não encontrado.")
    raw = abs_path.read_bytes()
    b64 = base64.b64encode(raw).decode("ascii")
    mime = row["mime_type"] or "application/octet-stream"
    return {
        "ok": True,
        "orderId": row["order_id"],
        "slot": row["slot"],
        "fileName": row["file_name"],
        "mimeType": mime,
        "uploadedAt": row["uploaded_at"],
        "dataUrl": f"data:{mime};base64,{b64}",
    }


@app.put("/api/oficina/attachments/{order_id}/{slot}")
async def put_oficina_attachment(
    order_id: str,
    slot: str,
    payload: Dict[str, Any],
    user: Dict[str, Any] = Depends(require_any_perm(["edit_stock", "manage_attachments", "run_inventory"])),
):
    data_url = str(payload.get("dataUrl") or "")
    if not order_id.strip() or not slot.strip() or not data_url:
        raise HTTPException(status_code=400, detail="Dados do anexo da oficina incompletos.")
    b64_part = data_url.split(",", 1)[1] if "," in data_url else data_url
    try:
        raw = base64.b64decode(b64_part)
    except Exception:
        raise HTTPException(status_code=400, detail="Conteúdo base64 do anexo inválido.")
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Anexo excede o limite máximo de 25 MB.")
    safe_name = _sanitize_oficina_part(payload.get("fileName") or f"{order_id}_{slot}.bin") or "anexo.bin"
    stored_rel = f"{_sanitize_oficina_part(order_id)}_{_sanitize_oficina_part(slot)}_{safe_name}"
    abs_path = _resolve_oficina_file(stored_rel)
    abs_path.write_bytes(raw)
    now = datetime.now(timezone.utc).isoformat()
    mime = str(payload.get("mimeType") or "application/octet-stream")
    conn = get_connection()
    conn.execute(
        """
        INSERT INTO oficina_attachments (order_id, slot, file_name, mime_type, size_bytes, rel_path, uploaded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(order_id, slot) DO UPDATE SET
          file_name = excluded.file_name,
          mime_type = excluded.mime_type,
          size_bytes = excluded.size_bytes,
          rel_path = excluded.rel_path,
          uploaded_at = excluded.uploaded_at
        """,
        (order_id.strip(), slot.strip(), safe_name, mime, len(raw), stored_rel, now),
    )
    conn.commit()
    conn.close()
    await ws_manager.broadcast("oficina", "attachment", order_id.strip(), user["full_name"])
    return {"ok": True, "fileName": safe_name, "size": len(raw)}


@app.delete("/api/oficina/attachments/order/{order_id}")
async def delete_oficina_order_attachments(
    order_id: str,
    user: Dict[str, Any] = Depends(require_any_perm(["edit_stock", "manage_attachments"])),
):
    conn = get_connection()
    rows = conn.execute("SELECT rel_path FROM oficina_attachments WHERE order_id = ?", (order_id.strip(),)).fetchall()
    for r in rows:
        try:
            abs_path = _resolve_oficina_file(r["rel_path"])
            if abs_path.exists():
                abs_path.unlink()
        except Exception:
            pass
    conn.execute("DELETE FROM oficina_attachments WHERE order_id = ?", (order_id.strip(),))
    conn.commit()
    conn.close()
    await ws_manager.broadcast("oficina", "attachment-delete", order_id.strip(), user["full_name"])
    return {"ok": True}


@app.delete("/api/oficina/attachments/{order_id}/{slot}")
async def delete_oficina_attachment(
    order_id: str,
    slot: str,
    user: Dict[str, Any] = Depends(require_any_perm(["edit_stock", "manage_attachments"])),
):
    conn = get_connection()
    row = conn.execute(
        "SELECT rel_path FROM oficina_attachments WHERE order_id = ? AND slot = ?",
        (order_id.strip(), slot.strip()),
    ).fetchone()
    if row:
        try:
            abs_path = _resolve_oficina_file(row["rel_path"])
            if abs_path.exists():
                abs_path.unlink()
        except Exception:
            pass
        conn.execute("DELETE FROM oficina_attachments WHERE order_id = ? AND slot = ?", (order_id.strip(), slot.strip()))
        conn.commit()
    conn.close()
    await ws_manager.broadcast("oficina", "attachment-delete", order_id.strip(), user["full_name"])
    return {"ok": True}


# Serve Vite production bundle
dist_dir = get_bundled_resource_dir() / "dist"
if dist_dir.exists():
    app.mount("/", StaticFiles(directory=str(dist_dir), html=True), name="static")


def open_browser_later():
    threading.Timer(1.5, lambda: webbrowser.open(f"http://localhost:{PORT}")).start()


if __name__ == "__main__":
    if os.environ.get("TEC_NO_BROWSER") != "1":
        open_browser_later()
    uvicorn.run(app, host="0.0.0.0", port=PORT)
