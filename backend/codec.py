"""Central encode/decode for Modbus register values.

All value <-> register conversion goes through this module.
Uses two independent switches (word_order, byte_order) to handle
16/32/64-bit types uniformly — not the legacy ABCD 4-char codes.
See docs/04-data-types-endianness.md.
"""

from __future__ import annotations

import struct
from typing import Union

from .models import ByteOrder, DataType, WordOrder

# struct format chars (big-endian prefix '>') — one value each
_STRUCT_FMT: dict[DataType, str] = {
    DataType.UINT16:  "H",   # 1 register
    DataType.INT16:   "h",
    DataType.UINT32:  "I",   # 2 registers
    DataType.INT32:   "i",
    DataType.FLOAT32: "f",
    DataType.UINT64:  "Q",   # 4 registers
    DataType.INT64:   "q",
    DataType.FLOAT64: "d",
}

_MAX_SAFE_INTEGER = 2**53


def _reorder_words(words: list[int], word_order: WordOrder) -> list[int]:
    if word_order == WordOrder.LITTLE:
        return list(reversed(words))
    return list(words)


def _swap_bytes_in_word(word: int, byte_order: ByteOrder) -> int:
    """Swap high/low byte within a 16-bit word if byte_order is little."""
    if byte_order == ByteOrder.LITTLE:
        return ((word & 0xFF) << 8) | ((word >> 8) & 0xFF)
    return word


def encode(
    value: Union[int, float, str, bool],
    data_type: DataType,
    word_order: WordOrder = WordOrder.BIG,
    byte_order: ByteOrder = ByteOrder.BIG,
    scale: float = 1.0,
    offset: float = 0.0,
) -> list[int]:
    """Encode a value into a list of 16-bit register values.

    Returns list[int] where each int is 0..65535 (one Modbus register).
    """
    if data_type == DataType.BOOL:
        return [1 if value else 0]

    if data_type == DataType.STRING:
        return _encode_string(str(value))

    fmt = _STRUCT_FMT[data_type]

    # Apply inverse of scale/offset: raw = (value - offset) / scale
    if isinstance(value, str):
        numeric = int(value) if data_type in (DataType.UINT64, DataType.INT64) else float(value)
    elif isinstance(value, bool):
        numeric = int(value)
    else:
        numeric = value

    if scale != 1.0 or offset != 0.0:
        raw = (float(numeric) - offset) / scale
    else:
        raw = numeric

    # Coerce to correct Python type for struct.pack
    if fmt in ("H", "h", "I", "i", "Q", "q"):
        raw = int(round(raw))
    else:
        raw = float(raw)

    packed = struct.pack(f">{fmt}", raw)
    words = _bytes_to_words(packed)
    words = _reorder_words(words, word_order)
    words = [_swap_bytes_in_word(w, byte_order) for w in words]
    return words


def decode(
    registers: list[int],
    data_type: DataType,
    word_order: WordOrder = WordOrder.BIG,
    byte_order: ByteOrder = ByteOrder.BIG,
    scale: float = 1.0,
    offset: float = 0.0,
) -> Union[int, float, str, bool]:
    """Decode a list of 16-bit register values into a typed value."""
    if data_type == DataType.BOOL:
        return bool(registers[0]) if registers else False

    if data_type == DataType.STRING:
        return _decode_string(registers)

    fmt = _STRUCT_FMT[data_type]

    words = [_swap_bytes_in_word(w, byte_order) for w in registers]
    words = _reorder_words(words, word_order)
    packed = _words_to_bytes(words)
    expected_size = struct.calcsize(f">{fmt}")
    packed = packed[:expected_size]

    raw = struct.unpack(f">{fmt}", packed)[0]

    # Apply scale/offset: value = raw * scale + offset
    if scale != 1.0 or offset != 0.0:
        result = float(raw) * scale + offset
    else:
        result = raw

    return result


def _encode_string(s: str) -> list[int]:
    """Encode ASCII string to registers (2 chars per register, zero-padded)."""
    raw = s.encode("ascii", errors="replace")
    if len(raw) % 2:
        raw += b"\x00"
    return _bytes_to_words(raw)


def _decode_string(registers: list[int]) -> str:
    """Decode registers back to ASCII string."""
    raw = _words_to_bytes(registers)
    return raw.decode("ascii", errors="replace").rstrip("\x00")


def _bytes_to_words(data: bytes) -> list[int]:
    """Convert bytes to list of 16-bit words (big-endian within each word)."""
    if len(data) % 2:
        data += b"\x00"
    return [int.from_bytes(data[i:i+2], "big") for i in range(0, len(data), 2)]


def _words_to_bytes(words: list[int]) -> bytes:
    """Convert list of 16-bit words to bytes (big-endian within each word)."""
    return b"".join(w.to_bytes(2, "big") for w in words)


def register_count(data_type: DataType, value: Union[int, float, str, bool] = 0) -> int:
    """Return number of 16-bit registers needed for a data type."""
    if data_type == DataType.BOOL:
        return 0
    if data_type == DataType.STRING:
        s = str(value)
        return max(1, (len(s) + 1) // 2)
    fmt = _STRUCT_FMT.get(data_type)
    if fmt:
        return struct.calcsize(f">{fmt}") // 2
    return 1


def value_for_json(value: Union[int, float, str, bool], data_type: DataType) -> Union[int, float, str, bool]:
    """Convert value for safe JSON serialization.

    int64/uint64 values exceeding 2^53 are returned as strings
    so JavaScript doesn't lose precision.
    """
    if data_type in (DataType.UINT64, DataType.INT64):
        v = int(value) if not isinstance(value, int) else value
        if abs(v) > _MAX_SAFE_INTEGER:
            return str(v)
    return value
