"""Modbus TCP/RTU server engine using pymodbus 3.13 SimDevice API.

Creates a SimDevice with 4 separate blocks (coils, discrete inputs,
input registers, holding registers).  Uses the ``action`` callback to
detect external writes and push events to an asyncio.Queue for the
WebSocket layer.

Direct block manipulation is used to write read-only tables
(discrete inputs / input registers) from the UI/API side.
"""

from __future__ import annotations

import asyncio
import functools
import logging
from typing import Union

from pymodbus.server import ModbusSerialServer, ModbusTcpServer
from pymodbus.simulator import SimData, SimDevice
from pymodbus.simulator.simdata import DataType as PMDataType

from . import codec
from .models import (
    DataType,
    RegisterEntry,
    TableType,
)

log = logging.getLogger(__name__)

# FC → block key mapping (pymodbus convention)
_FC_READ = {
    TableType.COIL: 1,
    TableType.DISCRETE_INPUT: 2,
    TableType.HOLDING_REGISTER: 3,
    TableType.INPUT_REGISTER: 4,
}
_FC_TO_TABLE: dict[int, TableType] = {
    1: TableType.COIL, 5: TableType.COIL, 15: TableType.COIL,
    2: TableType.DISCRETE_INPUT,
    3: TableType.HOLDING_REGISTER, 6: TableType.HOLDING_REGISTER,
    16: TableType.HOLDING_REGISTER, 22: TableType.HOLDING_REGISTER,
    23: TableType.HOLDING_REGISTER,
    4: TableType.INPUT_REGISTER,
}


def _fc_to_table(fc: int) -> TableType | None:
    return _FC_TO_TABLE.get(fc)



class ModbusEngine:
    """Manages the pymodbus server lifecycle and register I/O."""

    def __init__(self, event_queue: asyncio.Queue | None = None):
        self._server: ModbusTcpServer | ModbusSerialServer | None = None
        self._serve_task: asyncio.Task | None = None
        self._event_queue = event_queue or asyncio.Queue()
        self._log_queue: asyncio.Queue = asyncio.Queue(maxsize=500)
        self._registers: list[RegisterEntry] = []
        self._unit_id: int = 1
        self._populating: bool = False
        self.tx_count: int = 0
        self.rx_count: int = 0
        self._pkt_counter: int = 0
        self._trend: dict[str, list] = {}
        self._connected_clients: int = 0

    @property
    def log_queue(self) -> asyncio.Queue:
        return self._log_queue

    @property
    def connected_clients(self) -> int:
        return self._connected_clients

    def record_trend(self, name: str, value: object) -> None:
        import time
        buf = self._trend.setdefault(name, [])
        buf.append({"t": time.time(), "v": value})
        if len(buf) > 300:
            del buf[:-300]

    def get_trend(self, name: str) -> list:
        return list(self._trend.get(name, []))

    def _trace_connect(self, connected: bool) -> None:
        if connected:
            self._connected_clients += 1
        else:
            self._connected_clients = max(0, self._connected_clients - 1)

    def _trace_packet(self, sending: bool, data: bytes) -> bytes:
        """Capture raw MBAP frames for hex log."""
        self._pkt_counter += 1
        direction = "Tx" if sending else "Rx"
        hex_str = data.hex(" ").upper()
        entry = {
            "pkt": True,
            "id": f"{self._pkt_counter:06d}",
            "dir": direction,
            "hex": hex_str,
            "len": len(data),
        }
        try:
            self._log_queue.put_nowait(entry)
        except asyncio.QueueFull:
            try:
                self._log_queue.get_nowait()
                self._log_queue.put_nowait(entry)
            except Exception:
                pass
        if sending:
            self.tx_count += 1
        else:
            self.rx_count += 1
        return data

    # --- public properties ---

    @property
    def event_queue(self) -> asyncio.Queue:
        return self._event_queue

    @property
    def running(self) -> bool:
        return self._server is not None and self._serve_task is not None

    # --- start / stop ---

    async def start(
        self,
        registers: list[RegisterEntry],
        interface: str = "0.0.0.0",
        port: int = 502,
        unit_id: int = 1,
    ) -> None:
        await self.stop()
        self._registers = list(registers)
        self._unit_id = unit_id

        devices = self._build_devices(registers)
        self._server = ModbusTcpServer(
            context=devices,
            address=(interface, port),
            trace_packet=self._trace_packet,
            trace_connect=self._trace_connect,
        )
        self._serve_task = asyncio.create_task(self._server.serve_forever())

        await asyncio.sleep(0.05)
        self._populating = True
        await self._populate_registers(registers)
        self._populating = False

        uids = sorted(set(r.unit_id for r in registers))
        log.info("Modbus TCP server started on %s:%d  units=%s", interface, port, uids)

    async def start_rtu(
        self,
        registers: list[RegisterEntry],
        serial_port: str,
        unit_id: int = 1,
        baudrate: int = 9600,
        parity: str = "N",
        bytesize: int = 8,
        stopbits: int = 1,
    ) -> None:
        await self.stop()
        self._registers = list(registers)
        self._unit_id = unit_id

        devices = self._build_devices(registers)
        self._server = ModbusSerialServer(
            context=devices,
            port=serial_port,
            baudrate=baudrate,
            parity=parity,
            bytesize=bytesize,
            stopbits=stopbits,
            trace_packet=self._trace_packet,
        )
        self._serve_task = asyncio.create_task(self._server.serve_forever())

        await asyncio.sleep(0.05)
        self._populating = True
        await self._populate_registers(registers)
        self._populating = False

        uids = sorted(set(r.unit_id for r in registers))
        log.info("Modbus RTU server started on %s  baud=%d  units=%s", serial_port, baudrate, uids)

    async def stop(self) -> None:
        if self._server:
            await self._server.shutdown()
        if self._serve_task and not self._serve_task.done():
            self._serve_task.cancel()
            try:
                await self._serve_task
            except asyncio.CancelledError:
                pass
        self._server = None
        self._serve_task = None

    # --- read / write from API/UI side ---

    async def read_register_raw(self, entry: RegisterEntry) -> list[int]:
        """Read raw 16-bit register values for an entry."""
        if not self._server:
            return []
        ctx = self._server.context
        fc = _FC_READ[entry.table]
        count = entry.register_count if entry.register_count > 0 else 1
        result = await ctx.async_getValues(entry.unit_id, fc, entry.pdu_address, count)
        if isinstance(result, list):
            return result
        return []

    async def write_register_from_ui(
        self,
        entry: RegisterEntry,
        value: Union[int, float, str, bool],
    ) -> None:
        """Write a decoded value into the datastore (called from UI/API)."""
        if not self._server:
            return

        if entry.table in (TableType.COIL, TableType.DISCRETE_INPUT):
            await self._write_bit(entry, value)
        else:
            await self._write_regs(entry, value)

        self._push_event(entry, value, source="ui")

    async def read_decoded_value(self, entry: RegisterEntry) -> Union[int, float, str, bool]:
        """Read and decode the current value of a register entry."""
        if entry.data_type == DataType.BOOL:
            raw = await self.read_register_raw(entry)
            return bool(raw[0]) if raw else False

        raw = await self.read_register_raw(entry)
        if not raw:
            return 0
        return codec.decode(
            raw,
            entry.data_type,
            entry.word_order,
            entry.byte_order,
            entry.scale,
            entry.offset,
        )

    # --- action callback (external master writes) ---

    async def _on_action(
        self,
        device_uid: int,
        function_code: int,
        start_address: int,
        address: int,
        count: int,
        current_registers: list[int],
        set_values: list[int] | list[bool] | None,
    ) -> None:
        if set_values is None or self._populating:
            return
        table = _fc_to_table(function_code)
        if table is None:
            return
        for entry in self._registers:
            if entry.table != table or entry.unit_id != device_uid:
                continue
            rc = max(entry.register_count, 1)
            entry_end = entry.pdu_address + rc
            if not (entry.pdu_address < address + count and entry_end > address):
                continue
            offset = entry.pdu_address - address
            if entry.data_type == DataType.BOOL:
                if 0 <= offset < len(set_values):
                    val: Union[int, float, str, bool] = bool(set_values[offset])
                else:
                    continue
            else:
                if offset < 0 or offset + rc > len(set_values):
                    continue
                raw_regs = list(set_values[offset : offset + rc])
                val = codec.decode(
                    raw_regs, entry.data_type,
                    entry.word_order, entry.byte_order,
                    entry.scale, entry.offset,
                )
            self._push_event(entry, val, source="master")

    # --- internal helpers ---

    def _build_devices(self, registers: list[RegisterEntry]) -> list[SimDevice]:
        uid_groups: dict[int, list[RegisterEntry]] = {}
        for r in registers:
            uid_groups.setdefault(r.unit_id, []).append(r)
        if not uid_groups:
            uid_groups[self._unit_id] = []
        devices = []
        for uid, regs in uid_groups.items():
            co_size = self._calc_block_size(regs, TableType.COIL)
            di_size = self._calc_block_size(regs, TableType.DISCRETE_INPUT)
            ir_size = self._calc_block_size(regs, TableType.INPUT_REGISTER)
            hr_size = self._calc_block_size(regs, TableType.HOLDING_REGISTER)
            devices.append(SimDevice(
                id=uid,
                simdata=(
                    [SimData(address=0, count=co_size, values=False, datatype=PMDataType.BITS)],
                    [SimData(address=0, count=di_size, values=False, datatype=PMDataType.BITS)],
                    [SimData(address=0, count=ir_size, values=0, datatype=PMDataType.REGISTERS)],
                    [SimData(address=0, count=hr_size, values=0, datatype=PMDataType.REGISTERS)],
                ),
                action=functools.partial(self._on_action, uid),
            ))
        return devices

    @staticmethod
    def _calc_block_size(registers: list[RegisterEntry], table: TableType) -> int:
        max_addr = 0
        for r in registers:
            if r.table == table:
                rc = r.register_count if r.register_count > 0 else 1
                end = r.pdu_address + rc
                if end > max_addr:
                    max_addr = end
        return max(max_addr + 16, 32)

    async def _populate_registers(self, registers: list[RegisterEntry]) -> None:
        for entry in registers:
            try:
                if entry.table in (TableType.COIL, TableType.DISCRETE_INPUT):
                    await self._write_bit(entry, entry.value)
                else:
                    await self._write_regs(entry, entry.value)
            except Exception:
                log.exception("Failed to populate %s", entry.name)

    async def _write_bit(self, entry: RegisterEntry, value: Union[int, float, str, bool]) -> None:
        """Write a single bit (coil/discrete input) to the datastore."""
        if not self._server:
            return
        ctx = self._server.context
        bval = bool(int(value)) if not isinstance(value, bool) else value

        if entry.table == TableType.COIL:
            await ctx.async_setValues(entry.unit_id, 5, entry.pdu_address, [bval])
        else:
            # Discrete inputs: write directly to block array (bit-addressed)
            dev = ctx.devices[entry.unit_id]
            regs = dev.block["d"][2]
            reg_idx = entry.pdu_address // 16
            bit_mask = 1 << (entry.pdu_address % 16)
            if reg_idx < len(regs):
                if bval:
                    regs[reg_idx] = regs[reg_idx] | bit_mask
                else:
                    regs[reg_idx] = regs[reg_idx] & ~bit_mask

    async def _write_regs(self, entry: RegisterEntry, value: Union[int, float, str, bool]) -> None:
        """Write encoded registers for a register-type entry."""
        if not self._server:
            return
        ctx = self._server.context
        encoded = codec.encode(
            value,
            entry.data_type,
            entry.word_order,
            entry.byte_order,
            entry.scale,
            entry.offset,
        )

        if entry.table == TableType.HOLDING_REGISTER:
            await ctx.async_setValues(entry.unit_id, 16, entry.pdu_address, encoded)
        else:
            # Input registers: write directly to block array
            dev = ctx.devices[entry.unit_id]
            regs = dev.block["i"][2]
            for i, val in enumerate(encoded):
                idx = entry.pdu_address + i
                if idx < len(regs):
                    regs[idx] = val

    def _push_event(
        self,
        entry: RegisterEntry,
        value: Union[int, float, str, bool],
        source: str,
    ) -> None:
        json_val = codec.value_for_json(value, entry.data_type)
        self.record_trend(entry.name, json_val)
        event = {
            "table": entry.table.value,
            "pdu_address": entry.pdu_address,
            "unit_id": entry.unit_id,
            "name": entry.name,
            "value": json_val,
            "data_type": entry.data_type.value,
            "source": source,
        }
        try:
            self._event_queue.put_nowait(event)
        except asyncio.QueueFull:
            log.warning("Event queue full, dropping event for %s", entry.name)
