"""Pydantic schemas for Modbus simulator configuration and API."""

from __future__ import annotations

from enum import Enum
from typing import Union

from pydantic import BaseModel, Field, field_validator


# --- Enums ---

class TableType(str, Enum):
    COIL = "coil"
    DISCRETE_INPUT = "discrete_input"
    INPUT_REGISTER = "input_register"
    HOLDING_REGISTER = "holding_register"


class DataType(str, Enum):
    BOOL = "bool"
    UINT16 = "uint16"
    INT16 = "int16"
    UINT32 = "uint32"
    INT32 = "int32"
    FLOAT32 = "float32"
    UINT64 = "uint64"
    INT64 = "int64"
    FLOAT64 = "float64"
    STRING = "string"


class WordOrder(str, Enum):
    BIG = "big"
    LITTLE = "little"


class ByteOrder(str, Enum):
    BIG = "big"
    LITTLE = "little"


class Mode(str, Enum):
    SERVER = "server"
    CLIENT = "client"


# --- Data type helpers ---

REGISTER_COUNT = {
    DataType.BOOL: 0,
    DataType.UINT16: 1,
    DataType.INT16: 1,
    DataType.UINT32: 2,
    DataType.INT32: 2,
    DataType.FLOAT32: 2,
    DataType.UINT64: 4,
    DataType.INT64: 4,
    DataType.FLOAT64: 4,
}

DATA_MODEL_PREFIX = {
    TableType.COIL: 0,
    TableType.DISCRETE_INPUT: 10000,
    TableType.INPUT_REGISTER: 30000,
    TableType.HOLDING_REGISTER: 40000,
}


def pdu_to_data_model(table: TableType, pdu_address: int) -> int:
    return DATA_MODEL_PREFIX[table] + pdu_address + 1



# --- Register entry ---

class RegisterEntry(BaseModel):
    table: TableType
    pdu_address: int = Field(ge=0, le=65534)
    name: str = Field(min_length=1, max_length=64)
    unit_id: int = Field(default=1, ge=1, le=247)
    data_type: DataType = DataType.UINT16
    word_order: WordOrder = WordOrder.BIG
    byte_order: ByteOrder = ByteOrder.BIG
    scale: float = 1.0
    offset: float = 0.0
    value: Union[int, float, str, bool] = 0
    units: str = ""
    writable: bool = True

    @property
    def register_count(self) -> int:
        if self.data_type == DataType.STRING:
            s = str(self.value)
            return max(1, (len(s) + 1) // 2)
        return REGISTER_COUNT.get(self.data_type, 1)

    @property
    def data_model_address(self) -> int:
        return pdu_to_data_model(self.table, self.pdu_address)

    @field_validator("value", mode="before")
    @classmethod
    def coerce_value(cls, v: object) -> Union[int, float, str, bool]:
        return v  # type: ignore[return-value]


# --- Connection config ---

class TcpConfig(BaseModel):
    enabled: bool = True
    interface: str = "127.0.0.1"
    port: int = Field(default=502, ge=1, le=65535)


class RtuConfig(BaseModel):
    enabled: bool = False
    serial_port: str = ""
    baud: int = 9600
    parity: str = "N"
    data_bits: int = 8
    stop_bits: int = 1


class ClientTarget(BaseModel):
    host: str = "127.0.0.1"
    port: int = Field(default=502, ge=1, le=65535)
    unit_id: int = Field(default=1, ge=1, le=247)
    poll_interval_ms: int = Field(default=1000, ge=100)
    timeout_ms: int = Field(default=1000, ge=100)


class ConnectionConfig(BaseModel):
    tcp: TcpConfig = Field(default_factory=TcpConfig)
    rtu: RtuConfig = Field(default_factory=RtuConfig)
    unit_id: int = Field(default=1, ge=1, le=247)
    client_target: ClientTarget = Field(default_factory=ClientTarget)


# --- Profile (top level) ---

class Profile(BaseModel):
    mode: Mode = Mode.SERVER
    connection: ConnectionConfig = Field(default_factory=ConnectionConfig)
    registers: list[RegisterEntry] = Field(default_factory=list)
