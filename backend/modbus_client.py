"""Modbus Client/Master engine — polls a remote device and writes values.

Uses AsyncModbusTcpClient from pymodbus 3.13.
Decoded values are pushed to an asyncio.Queue for WebSocket broadcast.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Union

from pymodbus.client import AsyncModbusSerialClient, AsyncModbusTcpClient

from . import codec
from .models import (
    DataType,
    RegisterEntry,
    TableType,
)

log = logging.getLogger(__name__)

# Read FC per table
_READ_METHOD = {
    TableType.COIL: "read_coils",
    TableType.DISCRETE_INPUT: "read_discrete_inputs",
    TableType.INPUT_REGISTER: "read_input_registers",
    TableType.HOLDING_REGISTER: "read_holding_registers",
}


class ModbusClientEngine:
    """Manages connection to a remote Modbus device, polling, and writes."""

    def __init__(self, event_queue: asyncio.Queue | None = None):
        self._client: AsyncModbusTcpClient | AsyncModbusSerialClient | None = None
        self._poll_task: asyncio.Task | None = None
        self._event_queue = event_queue or asyncio.Queue()
        self._registers: list[RegisterEntry] = []
        self._device_id: int = 1
        self._poll_interval: float = 1.0
        self._connected: bool = False
        self._last_values: dict[str, object] = {}
        self.tx_count: int = 0
        self.rx_count: int = 0
        self._log_queue: asyncio.Queue = asyncio.Queue(maxsize=500)
        self._trend: dict[str, list] = {}
        self._pkt_counter: int = 0

    @property
    def log_queue(self) -> asyncio.Queue:
        return self._log_queue

    def record_trend(self, name: str, value: object) -> None:
        import time
        buf = self._trend.setdefault(name, [])
        buf.append({"t": time.time(), "v": value})
        if len(buf) > 300:
            del buf[:-300]

    def get_trend(self, name: str) -> list:
        return list(self._trend.get(name, []))

    def _trace_packet(self, sending: bool, data: bytes) -> bytes:
        self._pkt_counter += 1
        direction = "Tx" if sending else "Rx"
        entry = {
            "pkt": True,
            "id": f"{self._pkt_counter:06d}",
            "dir": direction,
            "hex": data.hex(" ").upper(),
            "len": len(data),
        }
        if sending:
            self.tx_count += 1
        else:
            self.rx_count += 1
        self._push_log(entry)
        return data

    @property
    def event_queue(self) -> asyncio.Queue:
        return self._event_queue

    @property
    def running(self) -> bool:
        return self._poll_task is not None and not self._poll_task.done()

    @property
    def connected(self) -> bool:
        return self._connected

    # --- start / stop ---

    async def start(
        self,
        registers: list[RegisterEntry],
        host: str = "127.0.0.1",
        port: int = 502,
        device_id: int = 1,
        poll_interval_ms: int = 1000,
        timeout_ms: int = 1000,
    ) -> None:
        await self.stop()
        self._registers = list(registers)
        self._device_id = device_id
        self._poll_interval = poll_interval_ms / 1000.0
        self._last_values.clear()

        self._client = AsyncModbusTcpClient(
            host,
            port=port,
            timeout=timeout_ms / 1000.0,
            trace_packet=self._trace_packet,
        )
        self._poll_task = asyncio.create_task(self._poll_loop())
        log.info(
            "Modbus TCP client started → %s:%d  device_id=%d  poll=%dms",
            host, port, device_id, poll_interval_ms,
        )

    async def start_rtu(
        self,
        registers: list[RegisterEntry],
        serial_port: str,
        device_id: int = 1,
        baudrate: int = 9600,
        parity: str = "N",
        bytesize: int = 8,
        stopbits: int = 1,
        poll_interval_ms: int = 1000,
        timeout_ms: int = 1000,
    ) -> None:
        await self.stop()
        self._registers = list(registers)
        self._device_id = device_id
        self._poll_interval = poll_interval_ms / 1000.0
        self._last_values.clear()

        self._client = AsyncModbusSerialClient(
            serial_port,
            baudrate=baudrate,
            parity=parity,
            bytesize=bytesize,
            stopbits=stopbits,
            timeout=timeout_ms / 1000.0,
            trace_packet=self._trace_packet,
        )
        self._poll_task = asyncio.create_task(self._poll_loop())
        log.info(
            "Modbus RTU client started → %s  baud=%d  device_id=%d",
            serial_port, baudrate, device_id,
        )

    async def stop(self) -> None:
        if self._poll_task and not self._poll_task.done():
            self._poll_task.cancel()
            try:
                await self._poll_task
            except asyncio.CancelledError:
                pass
        self._poll_task = None
        if self._client:
            self._client.close()
            self._client = None
        self._connected = False
        self._last_values.clear()

    # --- write to remote device from UI ---

    async def write_register_to_remote(
        self,
        entry: RegisterEntry,
        value: Union[int, float, str, bool],
    ) -> bool:
        if not self._client or not self._connected:
            return False
        try:
            if entry.table == TableType.COIL:
                bval = bool(int(value)) if not isinstance(value, bool) else value
                resp = await self._client.write_coil(
                    entry.pdu_address, bval, device_id=self._device_id,
                )
            elif entry.table == TableType.HOLDING_REGISTER:
                encoded = codec.encode(
                    value, entry.data_type,
                    entry.word_order, entry.byte_order,
                    entry.scale, entry.offset,
                )
                if len(encoded) == 1:
                    resp = await self._client.write_register(
                        entry.pdu_address, encoded[0], device_id=self._device_id,
                    )
                else:
                    resp = await self._client.write_registers(
                        entry.pdu_address, encoded, device_id=self._device_id,
                    )
            else:
                log.warning("Cannot write to %s (read-only table)", entry.name)
                return False

            if hasattr(resp, "isError") and resp.isError():
                log.warning("Write error for %s: %s", entry.name, resp)
                return False
            return True
        except Exception:
            log.exception("Write failed for %s", entry.name)
            return False

    # --- poll loop ---

    async def _poll_loop(self) -> None:
        while True:
            try:
                if not self._connected:
                    await self._try_connect()
                if self._connected:
                    await self._poll_all()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("Poll error")
                self._connected = False
            await asyncio.sleep(self._poll_interval)

    async def _try_connect(self) -> None:
        if not self._client:
            return
        try:
            ok = await self._client.connect()
            if ok:
                self._connected = True
                log.info("Connected to remote device")
                self._push_status("connected")
            else:
                self._connected = False
                self._push_status("disconnected")
        except Exception:
            self._connected = False
            self._push_status("disconnected")

    async def _poll_all(self) -> None:
        for entry in self._registers:
            try:
                val = await self._read_one(entry)
                if val is None:
                    continue
                # Always record trend (even if value unchanged)
                self.record_trend(entry.name, codec.value_for_json(val, entry.data_type))
                # Only push WS event on change
                key = f"{entry.table.value}:{entry.pdu_address}"
                if self._last_values.get(key) != val:
                    self._last_values[key] = val
                    self._push_event(entry, val)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.debug("Poll failed for %s", entry.name, exc_info=True)
                self._connected = False
                self._push_status("disconnected")
                return

    async def _read_one(self, entry: RegisterEntry) -> Union[int, float, str, bool, None]:
        if not self._client:
            return None
        method_name = _READ_METHOD.get(entry.table)
        if not method_name:
            return None
        method = getattr(self._client, method_name)
        count = max(entry.register_count, 1)
        resp = await method(entry.pdu_address, count=count, device_id=self._device_id)

        if hasattr(resp, "isError") and resp.isError():
            return None

        if entry.data_type == DataType.BOOL:
            return bool(resp.bits[0]) if hasattr(resp, "bits") else None

        if hasattr(resp, "registers"):
            return codec.decode(
                resp.registers, entry.data_type,
                entry.word_order, entry.byte_order,
                entry.scale, entry.offset,
            )
        return None

    # --- events ---

    def _push_event(self, entry: RegisterEntry, value: Union[int, float, str, bool]) -> None:
        json_val = codec.value_for_json(value, entry.data_type)
        self.record_trend(entry.name, json_val)
        event = {
            "table": entry.table.value,
            "pdu_address": entry.pdu_address,
            "name": entry.name,
            "value": json_val,
            "data_type": entry.data_type.value,
            "source": "poll",
        }
        try:
            self._event_queue.put_nowait(event)
        except asyncio.QueueFull:
            pass

    def _push_log(self, entry: dict) -> None:
        try:
            self._log_queue.put_nowait(entry)
        except asyncio.QueueFull:
            try:
                self._log_queue.get_nowait()
                self._log_queue.put_nowait(entry)
            except Exception:
                pass

    def _push_status(self, status: str) -> None:
        try:
            self._event_queue.put_nowait({"type": "client_status", "status": status})
        except asyncio.QueueFull:
            pass
