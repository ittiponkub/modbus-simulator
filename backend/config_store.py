"""Load/save profile.json with atomic writes and seed data from docs/07."""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path

from .models import (
    ByteOrder,
    ClientTarget,
    ConnectionConfig,
    DataType,
    Mode,
    Profile,
    RegisterEntry,
    RtuConfig,
    TableType,
    TcpConfig,
    WordOrder,
)

from . import CONFIG_DIR

PROFILES_INDEX = CONFIG_DIR / "profiles.json"

# Active profile name for this instance (in-memory, not shared)
_active_profile: str = "Default"


def _seed_registers() -> list[RegisterEntry]:
    """Default register map from docs/07."""
    return [
        # --- Coils (5) ---
        RegisterEntry(
            table=TableType.COIL, pdu_address=0, name="Coil.Pump1Run",
            data_type=DataType.BOOL, value=0, writable=True,
        ),
        RegisterEntry(
            table=TableType.COIL, pdu_address=1, name="Coil.Fan1Run",
            data_type=DataType.BOOL, value=1, writable=True,
        ),
        RegisterEntry(
            table=TableType.COIL, pdu_address=2, name="Coil.Valve1Open",
            data_type=DataType.BOOL, value=0, writable=True,
        ),
        RegisterEntry(
            table=TableType.COIL, pdu_address=3, name="Coil.AlarmReset",
            data_type=DataType.BOOL, value=0, writable=True,
        ),
        RegisterEntry(
            table=TableType.COIL, pdu_address=4, name="Coil.LightZone1",
            data_type=DataType.BOOL, value=1, writable=True,
        ),
        # --- Discrete Inputs (5) ---
        RegisterEntry(
            table=TableType.DISCRETE_INPUT, pdu_address=0, name="DI.Pump1Status",
            data_type=DataType.BOOL, value=1, writable=False,
        ),
        RegisterEntry(
            table=TableType.DISCRETE_INPUT, pdu_address=1, name="DI.Fan1Status",
            data_type=DataType.BOOL, value=1, writable=False,
        ),
        RegisterEntry(
            table=TableType.DISCRETE_INPUT, pdu_address=2, name="DI.FilterDirty",
            data_type=DataType.BOOL, value=0, writable=False,
        ),
        RegisterEntry(
            table=TableType.DISCRETE_INPUT, pdu_address=3, name="DI.HighTempAlarm",
            data_type=DataType.BOOL, value=0, writable=False,
        ),
        RegisterEntry(
            table=TableType.DISCRETE_INPUT, pdu_address=4, name="DI.DoorOpen",
            data_type=DataType.BOOL, value=0, writable=False,
        ),
        # --- Input Registers (5) ---
        RegisterEntry(
            table=TableType.INPUT_REGISTER, pdu_address=0, name="IR.TempSupply",
            data_type=DataType.FLOAT32, word_order=WordOrder.BIG, byte_order=ByteOrder.BIG,
            scale=1, offset=0, value=18.5, units="°C", writable=False,
        ),
        RegisterEntry(
            table=TableType.INPUT_REGISTER, pdu_address=2, name="IR.TempReturn",
            data_type=DataType.FLOAT32, word_order=WordOrder.BIG, byte_order=ByteOrder.BIG,
            scale=1, offset=0, value=23.2, units="°C", writable=False,
        ),
        RegisterEntry(
            table=TableType.INPUT_REGISTER, pdu_address=4, name="IR.Humidity",
            data_type=DataType.UINT16, scale=0.1, offset=0,
            value=55.0, units="%", writable=False,
        ),
        RegisterEntry(
            table=TableType.INPUT_REGISTER, pdu_address=5, name="IR.PowerkW",
            data_type=DataType.FLOAT32, word_order=WordOrder.BIG, byte_order=ByteOrder.BIG,
            scale=1, offset=0, value=142.6, units="kW", writable=False,
        ),
        RegisterEntry(
            table=TableType.INPUT_REGISTER, pdu_address=7, name="IR.EnergyTotal",
            data_type=DataType.UINT64, word_order=WordOrder.BIG, byte_order=ByteOrder.BIG,
            scale=1, offset=0, value=9876543210, units="kWh", writable=False,
        ),
        # --- Holding Registers (5) ---
        RegisterEntry(
            table=TableType.HOLDING_REGISTER, pdu_address=0, name="HR.SetpointTemp",
            data_type=DataType.FLOAT32, word_order=WordOrder.BIG, byte_order=ByteOrder.BIG,
            scale=1, offset=0, value=22.5, units="°C", writable=True,
        ),
        RegisterEntry(
            table=TableType.HOLDING_REGISTER, pdu_address=2, name="HR.SetpointHumidity",
            data_type=DataType.UINT16, scale=0.1, offset=0,
            value=50.0, units="%", writable=True,
        ),
        RegisterEntry(
            table=TableType.HOLDING_REGISTER, pdu_address=3, name="HR.FanSpeedCmd",
            data_type=DataType.UINT16, scale=1, offset=0,
            value=0, units="%", writable=True,
        ),
        RegisterEntry(
            table=TableType.HOLDING_REGISTER, pdu_address=4, name="HR.Mode",
            data_type=DataType.UINT16, scale=1, offset=0,
            value=1, units="", writable=True,
        ),
        RegisterEntry(
            table=TableType.HOLDING_REGISTER, pdu_address=5, name="HR.PowerThreshold",
            data_type=DataType.FLOAT64, word_order=WordOrder.BIG, byte_order=ByteOrder.BIG,
            scale=1, offset=0, value=1500.75, units="kW", writable=True,
        ),
    ]


def _default_profile() -> Profile:
    return Profile(
        mode=Mode.SERVER,
        connection=ConnectionConfig(
            tcp=TcpConfig(enabled=True, interface="127.0.0.1", port=502),
            rtu=RtuConfig(enabled=False),
            unit_id=1,
            client_target=ClientTarget(),
        ),
        registers=_seed_registers(),
    )


def _ahu_registers() -> list[RegisterEntry]:
    R = RegisterEntry
    T = TableType
    D = DataType
    W = WordOrder.BIG
    B = ByteOrder.BIG
    return [
        R(table=T.COIL, pdu_address=0, name="AHU.FanRun", data_type=D.BOOL, value=0, writable=True),
        R(table=T.COIL, pdu_address=1, name="AHU.CoolValve", data_type=D.BOOL, value=0, writable=True),
        R(table=T.COIL, pdu_address=2, name="AHU.HeatValve", data_type=D.BOOL, value=0, writable=True),
        R(table=T.COIL, pdu_address=3, name="AHU.DamperOpen", data_type=D.BOOL, value=1, writable=True),
        R(table=T.DISCRETE_INPUT, pdu_address=0, name="AHU.FanStatus", data_type=D.BOOL, value=1, writable=False),
        R(table=T.DISCRETE_INPUT, pdu_address=1, name="AHU.FilterAlarm", data_type=D.BOOL, value=0, writable=False),
        R(table=T.DISCRETE_INPUT, pdu_address=2, name="AHU.FreezeAlarm", data_type=D.BOOL, value=0, writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=0, name="AHU.SupplyTemp", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=14.5, units="°C", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=2, name="AHU.ReturnTemp", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=24.0, units="°C", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=4, name="AHU.SupplyHumidity", data_type=D.UINT16,
          scale=0.1, value=55.0, units="%RH", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=5, name="AHU.ReturnHumidity", data_type=D.UINT16,
          scale=0.1, value=60.0, units="%RH", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=6, name="AHU.CO2Level", data_type=D.UINT16,
          scale=1, value=450, units="ppm", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=7, name="AHU.FanSpeed", data_type=D.UINT16,
          scale=1, value=75, units="%", writable=False),
        R(table=T.HOLDING_REGISTER, pdu_address=0, name="AHU.TempSetpoint", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=24.0, units="°C", writable=True),
        R(table=T.HOLDING_REGISTER, pdu_address=2, name="AHU.HumidSetpoint", data_type=D.UINT16,
          scale=0.1, value=55.0, units="%RH", writable=True),
        R(table=T.HOLDING_REGISTER, pdu_address=3, name="AHU.FanSpeedCmd", data_type=D.UINT16,
          scale=1, value=75, units="%", writable=True),
        R(table=T.HOLDING_REGISTER, pdu_address=4, name="AHU.Mode", data_type=D.UINT16,
          scale=1, value=3, units="", writable=True),
        R(table=T.HOLDING_REGISTER, pdu_address=5, name="AHU.DamperPos", data_type=D.UINT16,
          scale=0.1, value=30.0, units="%", writable=True),
    ]


def _chiller_registers() -> list[RegisterEntry]:
    R = RegisterEntry
    T = TableType
    D = DataType
    W = WordOrder.BIG
    B = ByteOrder.BIG
    return [
        R(table=T.COIL, pdu_address=0, name="CH.CompressorRun", data_type=D.BOOL, value=1, writable=True),
        R(table=T.COIL, pdu_address=1, name="CH.ChillerEnable", data_type=D.BOOL, value=1, writable=True),
        R(table=T.COIL, pdu_address=2, name="CH.PumpCHWRun", data_type=D.BOOL, value=1, writable=True),
        R(table=T.COIL, pdu_address=3, name="CH.PumpCWRun", data_type=D.BOOL, value=1, writable=True),
        R(table=T.COIL, pdu_address=4, name="CH.CoolingTowerFan", data_type=D.BOOL, value=1, writable=True),
        R(table=T.DISCRETE_INPUT, pdu_address=0, name="CH.CompressorStatus", data_type=D.BOOL, value=1, writable=False),
        R(table=T.DISCRETE_INPUT, pdu_address=1, name="CH.HighPressAlarm", data_type=D.BOOL, value=0, writable=False),
        R(table=T.DISCRETE_INPUT, pdu_address=2, name="CH.LowPressAlarm", data_type=D.BOOL, value=0, writable=False),
        R(table=T.DISCRETE_INPUT, pdu_address=3, name="CH.FlowSwitch", data_type=D.BOOL, value=1, writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=0, name="CH.CHWSupplyTemp", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=7.0, units="°C", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=2, name="CH.CHWReturnTemp", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=12.5, units="°C", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=4, name="CH.CWSupplyTemp", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=32.0, units="°C", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=6, name="CH.CWReturnTemp", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=37.0, units="°C", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=8, name="CH.PowerkW", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=350.0, units="kW", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=10, name="CH.FlowRate", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=120.5, units="m3/h", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=12, name="CH.EnergyTotal", data_type=D.UINT64,
          word_order=W, byte_order=B, scale=1, value=12345678900, units="kWh", writable=False),
        R(table=T.HOLDING_REGISTER, pdu_address=0, name="CH.CHWSetpoint", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=7.0, units="°C", writable=True),
        R(table=T.HOLDING_REGISTER, pdu_address=2, name="CH.LoadLimit", data_type=D.UINT16,
          scale=1, value=100, units="%", writable=True),
        R(table=T.HOLDING_REGISTER, pdu_address=3, name="CH.Mode", data_type=D.UINT16,
          scale=1, value=1, units="", writable=True),
    ]


def _power_meter_registers() -> list[RegisterEntry]:
    R = RegisterEntry
    T = TableType
    D = DataType
    W = WordOrder.BIG
    B = ByteOrder.BIG
    return [
        R(table=T.INPUT_REGISTER, pdu_address=0, name="PM.VoltageL1", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=230.5, units="V", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=2, name="PM.VoltageL2", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=231.2, units="V", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=4, name="PM.VoltageL3", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=229.8, units="V", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=6, name="PM.CurrentL1", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=45.2, units="A", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=8, name="PM.CurrentL2", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=43.8, units="A", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=10, name="PM.CurrentL3", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=44.5, units="A", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=12, name="PM.PowerTotal", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=28.5, units="kW", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=14, name="PM.ReactivePower", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=8.2, units="kVAR", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=16, name="PM.PowerFactor", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=0.96, units="", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=18, name="PM.Frequency", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=50.0, units="Hz", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=20, name="PM.EnergyTotal", data_type=D.UINT64,
          word_order=W, byte_order=B, scale=1, value=9876543210, units="kWh", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=24, name="PM.EnergyReactive", data_type=D.UINT64,
          word_order=W, byte_order=B, scale=1, value=1234567890, units="kVARh", writable=False),
        R(table=T.INPUT_REGISTER, pdu_address=28, name="PM.MaxDemand", data_type=D.FLOAT32,
          word_order=W, byte_order=B, scale=1, value=35.0, units="kW", writable=False),
        R(table=T.HOLDING_REGISTER, pdu_address=0, name="PM.CTRatio", data_type=D.UINT16,
          scale=1, value=100, units="", writable=True),
        R(table=T.HOLDING_REGISTER, pdu_address=1, name="PM.PTRatio", data_type=D.UINT16,
          scale=1, value=1, units="", writable=True),
        R(table=T.HOLDING_REGISTER, pdu_address=2, name="PM.DemandPeriod", data_type=D.UINT16,
          scale=1, value=15, units="min", writable=True),
    ]


PRESET_PROFILES: dict[str, callable] = {
    "AHU": _ahu_registers,
    "Chiller": _chiller_registers,
    "Power Meter": _power_meter_registers,
}


def load_profile() -> Profile:
    global _active_profile
    idx = _load_index()
    _active_profile = idx["active"]
    path = _profile_path(_active_profile)
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
        return Profile.model_validate(data)
    profile = _default_profile()
    save_profile(profile)
    return profile


def save_profile(profile: Profile) -> None:
    _write_json(_profile_path(_active_profile), profile.model_dump(mode="json"))


def get_active_profile_name() -> str:
    return _active_profile


def _write_json(path: Path, data: dict) -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(dir=str(CONFIG_DIR), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        os.replace(tmp_path, str(path))
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


# --- Multi-profile ---

def _load_index() -> dict:
    if PROFILES_INDEX.exists():
        return json.loads(PROFILES_INDEX.read_text(encoding="utf-8"))
    return {"active": "Default", "profiles": ["Default"]}


def _save_index(index: dict) -> None:
    _write_json(PROFILES_INDEX, index)


def _profile_path(name: str) -> Path:
    safe = "".join(c if c.isalnum() or c in " _-" else "_" for c in name)
    return CONFIG_DIR / f"profile_{safe}.json"


def list_profiles() -> tuple[str, list[str]]:
    idx = _load_index()
    return idx["active"], idx["profiles"]


def switch_profile(name: str) -> Profile:
    global _active_profile
    idx = _load_index()
    if name not in idx["profiles"]:
        raise ValueError(f"Profile '{name}' not found")
    _active_profile = name
    idx["active"] = name
    _save_index(idx)
    target_path = _profile_path(name)
    if target_path.exists():
        data = json.loads(target_path.read_text(encoding="utf-8"))
        return Profile.model_validate(data)
    profile = _default_profile()
    save_profile(profile)
    return profile


def create_profile(name: str, preset: str = "") -> None:
    idx = _load_index()
    if name in idx["profiles"]:
        raise ValueError(f"Profile '{name}' already exists")
    idx["profiles"].append(name)
    if preset and preset in PRESET_PROFILES:
        p = Profile(
            mode=Mode.SERVER,
            connection=ConnectionConfig(
                tcp=TcpConfig(enabled=True, interface="127.0.0.1", port=502),
                rtu=RtuConfig(enabled=False),
                unit_id=1,
                client_target=ClientTarget(),
            ),
            registers=PRESET_PROFILES[preset](),
        )
    else:
        p = _default_profile()
    _write_json(_profile_path(name), p.model_dump(mode="json"))
    _save_index(idx)


def delete_profile(name: str) -> None:
    idx = _load_index()
    if name not in idx["profiles"]:
        raise ValueError(f"Profile '{name}' not found")
    if len(idx["profiles"]) <= 1:
        raise ValueError("Cannot delete the last profile")
    idx["profiles"].remove(name)
    path = _profile_path(name)
    if path.exists():
        path.unlink()
    if idx["active"] == name:
        idx["active"] = idx["profiles"][0]
    _save_index(idx)


def save_named_profile(name: str, profile: Profile) -> None:
    idx = _load_index()
    if name not in idx["profiles"]:
        raise ValueError(f"Profile '{name}' not found")
    _write_json(_profile_path(name), profile.model_dump(mode="json"))
