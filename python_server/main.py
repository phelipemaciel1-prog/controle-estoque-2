import base64
import io
import json
import os
import socket
import sqlite3
import threading
import unicodedata
import urllib.parse
import webbrowser
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

import openpyxl
import qrcode
import uvicorn
from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from auth import ALL_PERMISSIONS, ROLE_DEFAULT_PERMISSIONS, generate_token, hash_password, resolve_permissions, verify_password
from database import ALL_EQUIPMENT_COLUMNS, DEFAULT_USER_COLUMNS, get_connection, get_db_path, init_db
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
        like = f"%{q.strip()}%"
        where.append("(e.rg LIKE ? OR e.etiqueta LIKE ? OR e.modelo LIKE ? OR e.logomarca LIKE ? OR e.patrimonio LIKE ? OR e.descricao LIKE ?)")
        params.extend([like] * 6)
    if cdd and cdd != "TODOS":
        where.append("e.cdd = ?")
        params.append(cdd)
    if status and status != "TODOS":
        where.append("e.status = ?")
        params.append(status)
    if condicao and condicao != "TODOS":
        where.append("e.condicao = ?")
        params.append(condicao)
    if logomarca and logomarca != "TODOS":
        where.append("e.logomarca = ?")
        params.append(logomarca)
    if scrapOnly in ("1", "true"):
        where.append("(LOWER(e.status) LIKE '%descart%' OR LOWER(e.status) LIKE '%sucat%' OR LOWER(e.condicao) LIKE '%sucat%')")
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
    editable = ["cdd", "logomarca", "modelo", "etiqueta", "status", "condicao", "sta", "data_estoque", "hu", "contrato", "nf", "os", "descricao", "endereco", "data_fabricacao", "patrimonio", "voltagem", "legenda", "cliente_nacional", "canal", "conectividade"]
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
    rows = [dict(r) for r in conn.execute("SELECT v.*, (SELECT COUNT(*) FROM import_diffs d WHERE d.version_id = v.id AND d.resolution = 'PENDENTE') as pending_count FROM import_versions v ORDER BY v.version_number DESC").fetchall()]
    conn.close()
    return {"versions": rows}


def _norm_header(h: str) -> str:
    s = unicodedata.normalize("NFD", str(h or ""))
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    return "".join(ch for ch in s.lower() if ch.isalnum())


@app.post("/api/imports/upload", status_code=201)
async def upload_import(file: UploadFile = File(...), user: Dict[str, Any] = Depends(require_perm("import_logsmart"))):
    content = await file.read()
    wb = openpyxl.load_workbook(io.BytesIO(content), data_only=True)
    ws = wb.active
    rows_iter = list(ws.iter_rows(values_only=True))
    if len(rows_iter) < 2:
        raise HTTPException(status_code=400, detail="Planilha vazia.")
    headers = [str(h or "") for h in rows_iter[0]]
    col_map = {
        "sta": "sta", "cdd": "cdd", "dataestoque": "data_estoque", "hu": "hu", "contrato": "contrato",
        "rg": "rg", "nf": "nf", "os": "os", "equipamento": "modelo", "modelo": "modelo",
        "descricao": "descricao", "endereco": "endereco", "status": "status", "condicao": "condicao",
        "datafabricacao": "data_fabricacao", "logomarca": "logomarca", "etiqueta": "etiqueta",
        "patrimonio": "patrimonio", "voltagem": "voltagem", "legenda": "legenda",
        "clientenacional": "cliente_nacional", "cliente": "cliente_nacional", "canal": "canal", "conectividade": "conectividade",
    }
    parsed: Dict[str, Dict[str, Any]] = {}
    for row in rows_iter[1:]:
        item: Dict[str, Any] = {"raw": {}}
        for idx, val in enumerate(row):
            h = headers[idx] if idx < len(headers) else f"col_{idx}"
            sval = "" if val is None else str(val).strip()
            item["raw"][h] = sval
            mapped = col_map.get(_norm_header(h))
            if mapped:
                item[mapped] = sval
        rg = item.get("rg", "").strip()
        if rg:
            parsed[rg] = item

    conn = get_connection()
    max_v = conn.execute("SELECT COALESCE(MAX(version_number), 0) FROM import_versions").fetchone()[0]
    next_v = max_v + 1
    now = datetime.now(timezone.utc).isoformat()
    active_map = {r["rg"]: dict(r) for r in conn.execute("SELECT * FROM equipments WHERE is_active = 1").fetchall()}

    diffs = []
    novos = ausentes = alterados = 0
    for rg, inc in parsed.items():
        if rg not in active_map:
            novos += 1
            diffs.append((rg, "NOVO", "[]", "{}", json.dumps(inc)))
        else:
            ex = active_map[rg]
            changed = []
            for f in ("cdd", "logomarca", "modelo", "etiqueta", "status", "condicao", "descricao", "endereco", "patrimonio"):
                nv = str(inc.get(f, "")).strip()
                ov = str(ex.get(f, "")).strip()
                if nv and nv != ov:
                    changed.append({"field": f, "label": f.upper(), "previousValue": ov, "newValue": nv, "tecCurrentValue": ov, "isLockedInTec": False})
            if changed:
                alterados += 1
                diffs.append((rg, "ALTERADO", json.dumps(changed), json.dumps(ex), json.dumps(inc)))
    for rg, ex in active_map.items():
        if rg not in parsed:
            ausentes += 1
            diffs.append((rg, "AUSENTE", "[]", json.dumps(ex), "{}"))

    summary = {"novos": novos, "ausentes": ausentes, "alterados": alterados}
    status_ver = "APROVADA" if not diffs else "EM_CONFERENCIA"
    cur = conn.execute(
        "INSERT INTO import_versions (version_number, filename, stored_path, total_rows, status, summary_json, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (next_v, file.filename, file.filename, len(parsed), status_ver, json.dumps(summary), user["full_name"], now),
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
    return {"versionId": ver_id, "versionNumber": next_v, "totalRows": len(parsed), "summary": summary}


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
    if dt == "NOVO" and resolution == "ACEITAR":
        conn.execute(
            "INSERT OR IGNORE INTO equipments (rg, cdd, logomarca, modelo, etiqueta, status, condicao, is_active, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
            (rg, nd.get("cdd", ""), nd.get("logomarca", ""), nd.get("modelo", ""), nd.get("etiqueta", ""), nd.get("status", "Disponível"), nd.get("condicao", ""), now, now, actor_name),
        )
    elif dt == "ALTERADO" and resolution == "ACEITAR":
        changed = json.loads(diff["changed_fields_json"] or "[]")
        for ch in changed:
            conn.execute(f"UPDATE equipments SET {ch['field']} = ?, updated_at = ?, updated_by = ? WHERE rg = ?", (ch["newValue"], now, actor_name, rg))
    elif dt == "AUSENTE" and resolution == "CONFIRMAR_SAIDA":
        ex = conn.execute("SELECT * FROM equipments WHERE rg = ?", (rg,)).fetchone()
        if ex:
            conn.execute("UPDATE equipments SET is_active = 0, updated_at = ?, updated_by = ? WHERE rg = ?", (now, actor_name, rg))
            conn.execute(
                "INSERT INTO exit_history (equipment_rg, cdd, logomarca, modelo, etiqueta, exit_date, responsible, reason, observations, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'Saída confirmada via planilha', '', ?, ?)",
                (rg, ex["cdd"], ex["logomarca"], ex["modelo"], ex["etiqueta"], now[:10], actor_name, actor_name, now),
            )
    conn.execute("UPDATE import_diffs SET resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ?", (resolution, actor_name, now, diff_id))


@app.post("/api/imports/diffs/{diff_id}/resolve")
async def resolve_diff(diff_id: int, payload: Dict[str, Any], user: Dict[str, Any] = Depends(require_perm("approve_import"))):
    conn = get_connection()
    _apply_diff_resolution(conn, diff_id, payload["resolution"], user["full_name"])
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
    conn.commit()
    conn.close()
    await ws_manager.broadcast("imports", "batch_resolve", ver_id, user["full_name"])
    return {"ok": True, "count": len(ids)}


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
    rows = [dict(r) for r in conn.execute("SELECT * FROM catalogs WHERE is_active = 1 ORDER BY catalog_type, sort_order, name").fetchall()]
    conn.close()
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
    now = datetime.now(timezone.utc).isoformat()
    conn = get_connection()
    cur = conn.execute(
        "INSERT INTO users (username, full_name, password_hash, role, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
        (payload["username"].strip(), payload["full_name"].strip(), hash_password(payload["password"]), payload.get("role", "OPERADOR"), now, now),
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
        for folder in ("fotografias", "documentos", "planilhas", "inventarios", "relatorios", "configuracoes"):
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
            if top in ("fotografias", "documentos", "planilhas", "inventarios", "relatorios", "configuracoes"):
                target = Path(paths["root"]) / member.filename
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(zf.read(member.filename))
    await ws_manager.broadcast("backups", "restore", "full", user["full_name"])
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
