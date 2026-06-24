"""Round-trip tests for codec.py — encode then decode must return the original value.

Covers every data type x every word/byte order combination,
including 64-bit types and values beyond 2^53.
See docs/04-data-types-endianness.md.
"""

import math
import struct
import pytest

from backend.codec import encode, decode, register_count, value_for_json
from backend.models import DataType, WordOrder, ByteOrder

ORDERS = [
    (WordOrder.BIG, ByteOrder.BIG),      # ABCD
    (WordOrder.BIG, ByteOrder.LITTLE),    # BADC
    (WordOrder.LITTLE, ByteOrder.BIG),    # CDAB
    (WordOrder.LITTLE, ByteOrder.LITTLE), # DCBA
]


# --- Round-trip: encode -> decode ---

class TestRoundTrip16Bit:
    @pytest.mark.parametrize("wo,bo", ORDERS)
    def test_uint16(self, wo, bo):
        for val in [0, 1, 255, 32768, 65535]:
            regs = encode(val, DataType.UINT16, wo, bo)
            assert len(regs) == 1
            result = decode(regs, DataType.UINT16, wo, bo)
            assert result == val

    @pytest.mark.parametrize("wo,bo", ORDERS)
    def test_int16(self, wo, bo):
        for val in [-32768, -1, 0, 1, 32767]:
            regs = encode(val, DataType.INT16, wo, bo)
            assert len(regs) == 1
            result = decode(regs, DataType.INT16, wo, bo)
            assert result == val


class TestRoundTrip32Bit:
    @pytest.mark.parametrize("wo,bo", ORDERS)
    def test_uint32(self, wo, bo):
        for val in [0, 1, 65536, 2**32 - 1]:
            regs = encode(val, DataType.UINT32, wo, bo)
            assert len(regs) == 2
            result = decode(regs, DataType.UINT32, wo, bo)
            assert result == val

    @pytest.mark.parametrize("wo,bo", ORDERS)
    def test_int32(self, wo, bo):
        for val in [-(2**31), -1, 0, 1, 2**31 - 1]:
            regs = encode(val, DataType.INT32, wo, bo)
            assert len(regs) == 2
            result = decode(regs, DataType.INT32, wo, bo)
            assert result == val

    @pytest.mark.parametrize("wo,bo", ORDERS)
    def test_float32(self, wo, bo):
        for val in [0.0, -1.5, 22.5, 142.6, 1e10, -1e-5]:
            regs = encode(val, DataType.FLOAT32, wo, bo)
            assert len(regs) == 2
            result = decode(regs, DataType.FLOAT32, wo, bo)
            assert abs(result - val) < abs(val) * 1e-6 or abs(result - val) < 1e-6


class TestRoundTrip64Bit:
    @pytest.mark.parametrize("wo,bo", ORDERS)
    def test_uint64(self, wo, bo):
        for val in [0, 1, 2**32, 9876543210, 2**53, 2**53 + 1, 2**64 - 1]:
            regs = encode(val, DataType.UINT64, wo, bo)
            assert len(regs) == 4
            result = decode(regs, DataType.UINT64, wo, bo)
            assert result == val

    @pytest.mark.parametrize("wo,bo", ORDERS)
    def test_int64(self, wo, bo):
        for val in [-(2**63), -1, 0, 1, 2**63 - 1]:
            regs = encode(val, DataType.INT64, wo, bo)
            assert len(regs) == 4
            result = decode(regs, DataType.INT64, wo, bo)
            assert result == val

    @pytest.mark.parametrize("wo,bo", ORDERS)
    def test_float64(self, wo, bo):
        for val in [0.0, -1.5, 1500.75, 1e100, -1e-100, math.pi]:
            regs = encode(val, DataType.FLOAT64, wo, bo)
            assert len(regs) == 4
            result = decode(regs, DataType.FLOAT64, wo, bo)
            assert result == pytest.approx(val, rel=1e-12)

    @pytest.mark.parametrize("wo,bo", ORDERS)
    def test_uint64_from_string(self, wo, bo):
        """uint64 values > 2^53 can be passed as strings."""
        val_str = str(2**64 - 1)
        regs = encode(val_str, DataType.UINT64, wo, bo)
        result = decode(regs, DataType.UINT64, wo, bo)
        assert result == 2**64 - 1


class TestBool:
    def test_encode_decode(self):
        assert encode(True, DataType.BOOL) == [1]
        assert encode(False, DataType.BOOL) == [0]
        assert encode(1, DataType.BOOL) == [1]
        assert encode(0, DataType.BOOL) == [0]
        assert decode([1], DataType.BOOL) is True
        assert decode([0], DataType.BOOL) is False


class TestString:
    def test_round_trip(self):
        for s in ["AB", "ABCD", "Hello", "X"]:
            regs = encode(s, DataType.STRING)
            result = decode(regs, DataType.STRING)
            assert result == s

    def test_odd_length(self):
        regs = encode("ABC", DataType.STRING)
        result = decode(regs, DataType.STRING)
        assert result == "ABC"


# --- Scale/offset ---

class TestScaleOffset:
    def test_uint16_scale(self):
        regs = encode(55.0, DataType.UINT16, scale=0.1)
        result = decode(regs, DataType.UINT16, scale=0.1)
        assert abs(result - 55.0) < 0.15

    def test_float32_offset(self):
        regs = encode(100.0, DataType.FLOAT32, offset=50.0)
        result = decode(regs, DataType.FLOAT32, offset=50.0)
        assert abs(result - 100.0) < 0.01

    def test_scale_and_offset(self):
        regs = encode(25.5, DataType.UINT16, scale=0.1, offset=10.0)
        result = decode(regs, DataType.UINT16, scale=0.1, offset=10.0)
        assert abs(result - 25.5) < 0.15


# --- Known bit patterns (docs/04 examples) ---

class TestKnownPatterns:
    def test_float32_22_5_big_big(self):
        """docs/04: float32 22.5 = 0x41B4 0x0000 (ABCD)."""
        regs = encode(22.5, DataType.FLOAT32, WordOrder.BIG, ByteOrder.BIG)
        assert regs == [0x41B4, 0x0000]

    def test_float32_22_5_word_little(self):
        """docs/04: CDAB = word little + byte big."""
        regs = encode(22.5, DataType.FLOAT32, WordOrder.LITTLE, ByteOrder.BIG)
        assert regs == [0x0000, 0x41B4]

    def test_uint64_known_pattern(self):
        """docs/04: 0x1122334455667788 word big."""
        val = 0x1122334455667788
        regs = encode(val, DataType.UINT64, WordOrder.BIG, ByteOrder.BIG)
        assert regs == [0x1122, 0x3344, 0x5566, 0x7788]

    def test_uint64_word_little(self):
        val = 0x1122334455667788
        regs = encode(val, DataType.UINT64, WordOrder.LITTLE, ByteOrder.BIG)
        assert regs == [0x7788, 0x5566, 0x3344, 0x1122]

    def test_uint64_word_big_byte_little(self):
        val = 0x1122334455667788
        regs = encode(val, DataType.UINT64, WordOrder.BIG, ByteOrder.LITTLE)
        assert regs == [0x2211, 0x4433, 0x6655, 0x8877]

    def test_uint64_word_little_byte_little(self):
        val = 0x1122334455667788
        regs = encode(val, DataType.UINT64, WordOrder.LITTLE, ByteOrder.LITTLE)
        assert regs == [0x8877, 0x6655, 0x4433, 0x2211]


# --- Register count ---

class TestRegisterCount:
    def test_counts(self):
        assert register_count(DataType.BOOL) == 0
        assert register_count(DataType.UINT16) == 1
        assert register_count(DataType.INT16) == 1
        assert register_count(DataType.UINT32) == 2
        assert register_count(DataType.INT32) == 2
        assert register_count(DataType.FLOAT32) == 2
        assert register_count(DataType.UINT64) == 4
        assert register_count(DataType.INT64) == 4
        assert register_count(DataType.FLOAT64) == 4

    def test_string_count(self):
        assert register_count(DataType.STRING, "AB") == 1
        assert register_count(DataType.STRING, "ABCD") == 2
        assert register_count(DataType.STRING, "ABC") == 2


# --- JSON safety ---

class TestValueForJson:
    def test_small_uint64_stays_int(self):
        assert value_for_json(42, DataType.UINT64) == 42
        assert isinstance(value_for_json(42, DataType.UINT64), int)

    def test_large_uint64_becomes_string(self):
        big = 2**53 + 1
        result = value_for_json(big, DataType.UINT64)
        assert isinstance(result, str)
        assert result == str(big)

    def test_float32_unchanged(self):
        assert value_for_json(22.5, DataType.FLOAT32) == 22.5
