"""FastAPI REST + WebSocket for Modbus simulator.

Endpoints:
  GET/PUT  /api/config          — mode + connection settings
  GET      /api/registers       — all register entries with decoded + raw values
  POST     /api/registers       — add register entry
  PUT      /api/registers/{idx} — update register value/settings
  DELETE   /api/registers/{idx} — remove register entry
  WS       /api/ws              — stream value-change events
"""

import asyncio
import logging
from contextlib import asynccontextmanager
from typing import Any, Optional

from fastapi import APIRouter, FastAPI, File, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles

from . import codec
from .config_store import (
    PRESET_PROFILES, create_profile, delete_profile,
    get_active_profile_name, list_profiles,
    save_named_profile, save_profile, switch_profile,
)
from .models import ConnectionConfig, Mode, Profile, RegisterEntry
from .modbus_client import ModbusClientEngine
from .modbus_server import ModbusEngine

log = logging.getLogger(__name__)


# --- Shared state (set by create_app) ---

_server_engine: Optional[ModbusEngine] = None
_client_engine: Optional[ModbusClientEngine] = None
_profile: Optional[Profile] = None
_ws_clients: set = set()
_broadcast_task: Optional[asyncio.Task] = None


def _get_profile() -> Profile:
    assert _profile is not None
    return _profile


# --- App factory ---

def create_app(
    server_engine: ModbusEngine,
    client_engine: ModbusClientEngine,
    profile: Profile,
) -> FastAPI:
    global _server_engine, _client_engine, _profile  # noqa: PLW0603

    _server_engine = server_engine
    _client_engine = client_engine
    _profile = profile

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        global _broadcast_task  # noqa: PLW0603
        _broadcast_task = asyncio.create_task(_broadcast_loop())
        yield
        if _broadcast_task:
            _broadcast_task.cancel()

    app = FastAPI(title="Modbus Simulator", lifespan=lifespan)
    app.include_router(_build_router())
    from . import FRONTEND_DIR
    app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
    return app


# --- Helpers for dual-engine ---

async def _rebuild_engines() -> None:
    """Stop both engines, then start the one matching current mode."""
    p = _get_profile()
    assert _server_engine and _client_engine
    await _server_engine.stop()
    await _client_engine.stop()

    tcp = p.connection.tcp
    rtu = p.connection.rtu

    if p.mode == Mode.SERVER:
        if rtu.enabled and rtu.serial_port:
            await _server_engine.start_rtu(
                registers=p.registers,
                serial_port=rtu.serial_port,
                unit_id=p.connection.unit_id,
                baudrate=rtu.baud,
                parity=rtu.parity,
                bytesize=rtu.data_bits,
                stopbits=rtu.stop_bits,
            )
        elif tcp.enabled:
            await _server_engine.start(
                registers=p.registers,
                interface=tcp.interface,
                port=tcp.port,
                unit_id=p.connection.unit_id,
            )
    else:
        ct = p.connection.client_target
        if rtu.enabled and rtu.serial_port:
            await _client_engine.start_rtu(
                registers=p.registers,
                serial_port=rtu.serial_port,
                device_id=ct.unit_id,
                baudrate=rtu.baud,
                parity=rtu.parity,
                bytesize=rtu.data_bits,
                stopbits=rtu.stop_bits,
                poll_interval_ms=ct.poll_interval_ms,
                timeout_ms=ct.timeout_ms,
            )
        else:
            await _client_engine.start(
                registers=p.registers,
                host=ct.host,
                port=ct.port,
                device_id=ct.unit_id,
                poll_interval_ms=ct.poll_interval_ms,
                timeout_ms=ct.timeout_ms,
            )


def _active_is_server() -> bool:
    return _get_profile().mode == Mode.SERVER


def _check_overlap(entry: RegisterEntry, existing: list, exclude_idx: int = -1) -> str:
    rc = max(entry.register_count, 1)
    e_start = entry.pdu_address
    e_end = e_start + rc
    conflicts = []
    for i, other in enumerate(existing):
        if i == exclude_idx or other.table != entry.table or other.unit_id != entry.unit_id:
            continue
        o_rc = max(other.register_count, 1)
        o_start = other.pdu_address
        o_end = o_start + o_rc
        if e_start < o_end and e_end > o_start:
            conflicts.append(other.name)
    return ", ".join(conflicts[:3])


# --- Router ---

def _build_router() -> APIRouter:
    r = APIRouter(prefix="/api")

    # -- engine control --

    @r.post("/engine/start")
    async def engine_start() -> dict[str, Any]:
        assert _server_engine and _client_engine
        if _active_is_server() and _server_engine.running:
            return {"status": "already_running"}
        if not _active_is_server() and _client_engine.running:
            return {"status": "already_running"}
        await _rebuild_engines()
        return {"status": "ok"}

    @r.post("/engine/stop")
    async def engine_stop() -> dict[str, Any]:
        assert _server_engine and _client_engine
        await _server_engine.stop()
        await _client_engine.stop()
        return {"status": "ok"}

    @r.get("/engine/status")
    async def engine_status() -> dict[str, Any]:
        assert _server_engine and _client_engine
        is_server = _active_is_server()
        running = _server_engine.running if is_server else _client_engine.running
        connected = True if (is_server and _server_engine.running) else _client_engine.connected
        tx = _server_engine.tx_count if is_server else _client_engine.tx_count
        rx = _server_engine.rx_count if is_server else _client_engine.rx_count
        clients = _server_engine.connected_clients if is_server else (1 if _client_engine.connected else 0)
        return {
            "mode": _get_profile().mode.value,
            "running": running,
            "connected": connected,
            "tx": tx,
            "rx": rx,
            "clients": clients,
        }

    @r.post("/shutdown")
    async def shutdown_app() -> dict[str, Any]:
        assert _server_engine and _client_engine
        await _server_engine.stop()
        await _client_engine.stop()
        import os, signal
        os.kill(os.getpid(), signal.SIGTERM)
        return {"status": "shutting_down"}

    # -- profiles --

    @r.get("/profiles")
    async def get_profiles() -> dict[str, Any]:
        active, names = list_profiles()
        return {"active": active, "profiles": names}

    @r.get("/profiles/presets")
    async def get_presets() -> list[str]:
        return list(PRESET_PROFILES.keys())

    @r.post("/profiles")
    async def new_profile(body: dict[str, Any]) -> dict[str, Any]:
        name = body.get("name", "").strip()
        preset = body.get("preset", "").strip()
        if not name:
            raise HTTPException(400, "Profile name required")
        try:
            create_profile(name, preset)
        except ValueError as e:
            raise HTTPException(409, str(e))
        return {"status": "ok", "name": name}

    @r.put("/profiles/switch")
    async def do_switch_profile(body: dict[str, Any]) -> dict[str, Any]:
        name = body.get("name", "").strip()
        if not name:
            raise HTTPException(400, "Profile name required")
        # Save current profile before switching
        save_profile(_get_profile())
        # Stop engines
        assert _server_engine and _client_engine
        await _server_engine.stop()
        await _client_engine.stop()
        # Switch
        try:
            new_profile = switch_profile(name)
        except ValueError as e:
            raise HTTPException(404, str(e))
        # Update shared profile reference
        global _profile  # noqa: PLW0603
        _profile = new_profile
        return {"status": "ok", "active": name}

    @r.put("/profiles/save")
    async def do_save_profile(body: dict[str, Any]) -> dict[str, Any]:
        name = body.get("name", "").strip()
        p = _get_profile()
        if not name:
            name = get_active_profile_name()
        try:
            save_named_profile(name, p)
        except ValueError as e:
            raise HTTPException(404, str(e))
        return {"status": "ok", "name": name}

    @r.delete("/profiles/{name}")
    async def do_delete_profile(name: str) -> dict[str, Any]:
        try:
            delete_profile(name)
        except ValueError as e:
            raise HTTPException(400, str(e))
        return {"status": "ok"}

    # -- config --

    @r.get("/config")
    async def get_config() -> dict[str, Any]:
        p = _get_profile()
        return {
            "mode": p.mode.value,
            "connection": p.connection.model_dump(mode="json"),
        }

    @r.put("/config")
    async def put_config(body: dict[str, Any]) -> dict[str, Any]:
        p = _get_profile()
        if "mode" in body:
            p.mode = Mode(body["mode"])
        if "connection" in body:
            p.connection = ConnectionConfig.model_validate(body["connection"])
        save_profile(p)
        # Stop current engine — user will press Start to apply new settings
        assert _server_engine and _client_engine
        await _server_engine.stop()
        await _client_engine.stop()
        return {"status": "ok", "mode": p.mode.value}

    # -- trend --

    @r.get("/trend/{name}")
    async def get_trend(name: str) -> list:
        assert _server_engine and _client_engine
        if _active_is_server():
            return _server_engine.get_trend(name)
        return _client_engine.get_trend(name)

    # -- serial ports --

    @r.get("/serial-ports")
    async def get_serial_ports() -> list[dict[str, str]]:
        from serial.tools import list_ports
        return [
            {"device": p.device, "description": p.description or p.device}
            for p in list_ports.comports()
        ]

    # -- registers --

    @r.get("/registers")
    async def get_registers() -> list[dict[str, Any]]:
        p = _get_profile()
        assert _server_engine and _client_engine
        result = []
        for i, entry in enumerate(p.registers):
            raw: list[int] = []
            val: Any = entry.value
            if _active_is_server() and _server_engine.running:
                raw = await _server_engine.read_register_raw(entry)
                val = await _server_engine.read_decoded_value(entry)
            d = entry.model_dump(mode="json")
            d["index"] = i
            d["value"] = codec.value_for_json(val, entry.data_type)
            d["raw_registers"] = [f"0x{r:04X}" for r in raw]
            d["data_model_address"] = entry.data_model_address
            d["register_count"] = entry.register_count
            result.append(d)
        return result

    @r.post("/registers", status_code=201)
    async def add_register(body: dict[str, Any]) -> dict[str, Any]:
        p = _get_profile()
        entry = RegisterEntry.model_validate(body)
        overlap = _check_overlap(entry, p.registers)
        p.registers.append(entry)
        save_profile(p)
        assert _server_engine
        if _active_is_server() and _server_engine.running:
            await _server_engine.write_register_from_ui(entry, entry.value)
        result: dict[str, Any] = {"status": "ok", "index": len(p.registers) - 1}
        if overlap:
            result["warning"] = f"Address overlap with: {overlap}"
        return result

    @r.put("/registers/{idx}")
    async def update_register(idx: int, body: dict[str, Any]) -> dict[str, Any]:
        p = _get_profile()
        if idx < 0 or idx >= len(p.registers):
            raise HTTPException(404, "Register not found")
        entry = p.registers[idx]
        for key, val in body.items():
            if hasattr(entry, key):
                setattr(entry, key, val)
        p.registers[idx] = RegisterEntry.model_validate(entry.model_dump())
        entry = p.registers[idx]
        save_profile(p)
        assert _server_engine and _client_engine
        if _active_is_server() and _server_engine.running:
            await _server_engine.write_register_from_ui(entry, entry.value)
        elif not _active_is_server() and _client_engine.running and entry.writable:
            await _client_engine.write_register_to_remote(entry, entry.value)
        return {"status": "ok", "index": idx}

    @r.delete("/registers/{idx}")
    async def delete_register(idx: int) -> dict[str, Any]:
        p = _get_profile()
        if idx < 0 or idx >= len(p.registers):
            raise HTTPException(404, "Register not found")
        removed = p.registers.pop(idx)
        save_profile(p)
        return {"status": "ok", "removed": removed.name}

    # -- CSV import/export --

    # -- CSV import/export --

    _TABLE_FRIENDLY = {
        "coil": "Coil", "discrete_input": "Discrete Input",
        "input_register": "Input Register", "holding_register": "Holding Register",
    }
    _TABLE_REVERSE = {v.lower(): k for k, v in _TABLE_FRIENDLY.items()}
    _TABLE_REVERSE.update({k: k for k in _TABLE_FRIENDLY})  # accept internal names too

    _ORDER_FRIENDLY = {
        "big-big": "Big-endian",
        "little-little": "Little-endian",
        "big-little": "Big-endian byte swap",
        "little-big": "Little-endian byte swap",
    }
    _ORDER_REVERSE = {v.lower(): k for k, v in _ORDER_FRIENDLY.items()}
    _ORDER_REVERSE.update({"abcd": "big-big", "dcba": "little-little",
                           "badc": "big-little", "cdab": "little-big"})

    @r.get("/registers/export-csv")
    async def export_csv():
        from fastapi.responses import Response
        import csv, io
        p = _get_profile()
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["Unit ID", "Table", "Address", "Data Model Address", "Name",
                     "Data Type", "Byte Order", "Scale", "Offset",
                     "Value", "Units", "Access"])
        for entry in p.registers:
            order_key = f"{entry.word_order.value}-{entry.byte_order.value}"
            w.writerow([
                entry.unit_id,
                _TABLE_FRIENDLY.get(entry.table.value, entry.table.value),
                entry.pdu_address,
                entry.data_model_address,
                entry.name,
                entry.data_type.value,
                _ORDER_FRIENDLY.get(order_key, "Big-endian"),
                entry.scale if entry.scale != 1.0 else "",
                entry.offset if entry.offset != 0.0 else "",
                entry.value,
                entry.units,
                "RW" if entry.writable else "RO",
            ])
        content = "﻿" + buf.getvalue()
        return Response(
            content=content.encode("utf-8"),
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": "attachment; filename=registers.csv"},
        )

    @r.post("/registers/import-csv")
    async def import_csv(file: UploadFile = File(...), mode: str = "overwrite") -> dict[str, Any]:
        import csv, io
        raw = (await file.read()).decode("utf-8-sig")
        reader = csv.DictReader(io.StringIO(raw))
        p = _get_profile()

        parsed: list[RegisterEntry] = []
        for row in reader:
            try:
                table_raw = (row.get("Table") or row.get("table", "")).strip()
                table = _TABLE_REVERSE.get(table_raw.lower(), table_raw)

                order_raw = (row.get("Byte Order") or row.get("byte_order")
                             or row.get("order_label") or "").strip()
                order_key = _ORDER_REVERSE.get(order_raw.lower(), "big-big")
                if "word_order" in row and "byte_order" in row and not order_raw:
                    wo = row["word_order"].strip()
                    bo = row["byte_order"].strip()
                    order_key = f"{wo}-{bo}"
                wo, bo = order_key.split("-")

                uid = int(row.get("Unit ID") or row.get("unit_id") or 1)
                address = int(row.get("Address") or row.get("pdu_address", 0))
                name = (row.get("Name") or row.get("name", "")).strip()
                data_type = (row.get("Data Type") or row.get("data_type", "uint16")).strip()
                scale = float(row.get("Scale") or row.get("scale") or 1)
                offset = float(row.get("Offset") or row.get("offset") or 0)
                value = (row.get("Value") or row.get("value", "0")).strip()
                units = (row.get("Units") or row.get("units", "")).strip()
                access_raw = (row.get("Access") or row.get("writable", "RW")).strip().upper()
                writable = access_raw in ("RW", "TRUE", "1", "YES")

                entry = RegisterEntry.model_validate({
                    "table": table, "pdu_address": address, "unit_id": uid, "name": name,
                    "data_type": data_type, "word_order": wo, "byte_order": bo,
                    "scale": scale, "offset": offset, "value": value,
                    "units": units, "writable": writable,
                })
                parsed.append(entry)
            except Exception as e:
                log.warning("Skipping CSV row: %s", e)

        def _key(e: RegisterEntry) -> str:
            return f"{e.table.value}:{e.pdu_address}"

        if mode == "replace":
            p.registers.clear()
            p.registers.extend(parsed)
        elif mode == "skip":
            existing = {_key(e) for e in p.registers}
            for entry in parsed:
                if _key(entry) not in existing:
                    p.registers.append(entry)
        else:  # overwrite (default)
            existing_map = {_key(e): i for i, e in enumerate(p.registers)}
            for entry in parsed:
                k = _key(entry)
                if k in existing_map:
                    p.registers[existing_map[k]] = entry
                else:
                    p.registers.append(entry)

        save_profile(p)
        return {"status": "ok", "imported": len(parsed), "mode": mode}

    # -- websocket --

    @r.websocket("/ws")
    async def websocket_endpoint(ws: WebSocket):
        await ws.accept()
        _ws_clients.add(ws)
        try:
            p = _get_profile()
            assert _server_engine
            snapshot = []
            for entry in p.registers:
                if _active_is_server() and _server_engine.running:
                    val = await _server_engine.read_decoded_value(entry)
                else:
                    val = entry.value
                snapshot.append({
                    "table": entry.table.value,
                    "pdu_address": entry.pdu_address,
                    "name": entry.name,
                    "value": codec.value_for_json(val, entry.data_type),
                    "data_type": entry.data_type.value,
                    "source": "snapshot",
                })
            await ws.send_json({"type": "snapshot", "data": snapshot})
            while True:
                await ws.receive_text()
        except WebSocketDisconnect:
            pass
        finally:
            _ws_clients.discard(ws)

    return r


# --- Broadcast loop ---

async def _broadcast_loop() -> None:
    """Read events from engine queues + log queues and broadcast to WS clients."""
    assert _server_engine and _client_engine

    async def _relay(queue: asyncio.Queue, msg_type: str) -> None:
        while True:
            event = await queue.get()
            msg = {"type": msg_type, "data": event}
            dead: list[WebSocket] = []
            for ws in _ws_clients:
                try:
                    await ws.send_json(msg)
                except Exception:
                    dead.append(ws)
            for ws in dead:
                _ws_clients.discard(ws)

    await asyncio.gather(
        _relay(_server_engine.event_queue, "update"),
        _relay(_client_engine.event_queue, "update"),
        _relay(_server_engine.log_queue, "log"),
        _relay(_client_engine.log_queue, "log"),
        return_exceptions=True,
    )
