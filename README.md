# Modbus Simulator

A full-featured **Modbus TCP/RTU simulator** with a modern desktop UI. Supports both **Server (Slave)** and **Client (Master)** modes, making it ideal for testing PLC, SCADA, Node-RED, and other Modbus-compatible systems.

![Python 3.12+](https://img.shields.io/badge/python-3.12%2B-blue)
![pymodbus 3.13](https://img.shields.io/badge/pymodbus-3.13-green)
![License: MIT](https://img.shields.io/badge/license-MIT-brightgreen)

## Features

- **Dual Mode** — Switch between Server/Slave and Client/Master from the UI without restarting
- **Modbus TCP & RTU** — TCP over Ethernet or RTU over RS-485 serial (with USB adapter)
- **All 4 Register Tables** — Coils, Discrete Inputs, Input Registers, Holding Registers
- **Full Data Type Support** — bool, uint16, int16, uint32, int32, float32, uint64, int64, float64, string
- **Endianness Control** — Per-register word order and byte order (Big/Little) for correct interop with any device
- **Scale & Offset** — Per-register scale factor and offset for engineering unit conversion
- **64-bit Precision** — uint64/int64 values beyond 2^53 handled via string serialization (BigInt in UI)
- **Live WebSocket Updates** — Real-time value changes, packet hex log, TX/RX counters
- **Value Simulation** — Random, ramp, sine wave, step modes with configurable interval
- **Trend Chart** — Real-time analog + digital trend with zoom and tooltip
- **CSV Import/Export** — Bulk register management with overwrite/skip/replace modes
- **Multi-Profile** — Save, switch, and manage multiple device profiles with preset templates (AHU, Chiller, Power Meter)
- **Communication Log** — Raw MBAP/RTU hex frames with pause, save, and clear
- **Dark Glassmorphism UI** — Professional control-room aesthetic with glass panels, ambient glow, and Inter/JetBrains Mono typography
- **Desktop App** — Native window via pywebview (Edge WebView2) with splash screen
- **Portable EXE** — Build standalone executable with PyInstaller (`build.bat`)

## Screenshots

> *Run the app to see the UI — screenshots can be added here*

## Quick Start

### Prerequisites
- Python 3.12 or later
- Windows 10/11 with Edge WebView2 Runtime (usually pre-installed)

### Install & Run
```bash
# Clone the repository
git clone https://github.com/ittiponkub/modbus-simulator.git
cd modbus-simulator

# Create virtual environment
python -m venv venv

# Activate (CMD)
venv\Scripts\activate.bat
# Or (PowerShell): . .\venv\Scripts\Activate.ps1

# Install dependencies
pip install -r requirements.txt

# Run the app
python -m backend.main
```

### Headless Mode (no GUI window)
```bash
python -m backend.main --no-gui
# Open the URL shown in terminal in your browser
```

## Usage

### Server Mode (Slave)
1. Select **Server / Slave** mode
2. Set TCP port (default 502, use 1502 to avoid admin rights) and Unit ID
3. Click **Save Config** → **Start**
4. Connect with any Modbus master tool (Node-RED, Modbus Poll, QModMaster, etc.)
5. Add/edit registers from the UI — values update in real-time

### Client Mode (Master)
1. Select **Client / Master** mode
2. Set target host, port, device ID, and poll interval
3. Click **Save Config** → **Start**
4. View polled values and write back to the remote device

### RTU (Serial)
1. Connect a USB-to-RS485 adapter
2. Select **RTU** transport
3. Choose serial port, baud rate, parity
4. Save and start

## Project Structure

```
modbus-simulator/
  backend/
    main.py              # Entry point: asyncio backend + pywebview
    api.py               # FastAPI REST + WebSocket + CSV
    modbus_server.py     # Modbus server engine (SimDevice)
    modbus_client.py     # Modbus client engine (poll + write)
    codec.py             # Register encode/decode (all data types + endianness)
    config_store.py      # Profile persistence + presets
    models.py            # Pydantic schemas
    desktop.py           # pywebview window + native dialogs
    splash.py            # Loading splash screen
  frontend/
    index.html           # Main page + modals
    css/style.css        # Dark glassmorphism theme
    js/app.js            # Frontend logic + WebSocket
  tests/
    test_codec.py        # Round-trip tests for all data types
  config/                # Auto-generated profiles
  docs/                  # Protocol documentation (01-08)
  skills/                # Implementation guides
```

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET/PUT | `/api/config` | Mode and connection settings |
| GET | `/api/registers` | All registers with decoded + raw values |
| POST | `/api/registers` | Add register entry |
| PUT | `/api/registers/{idx}` | Update register value/settings |
| DELETE | `/api/registers/{idx}` | Remove register entry |
| GET | `/api/registers/export-csv` | Export registers as CSV |
| POST | `/api/registers/import-csv` | Import registers from CSV |
| POST | `/api/engine/start` | Start Modbus engine |
| POST | `/api/engine/stop` | Stop Modbus engine |
| GET | `/api/engine/status` | Engine status (running, tx/rx, clients) |
| GET | `/api/profiles` | List profiles |
| POST | `/api/profiles` | Create profile |
| WS | `/api/ws` | Real-time value + log stream |

## Build Standalone EXE

```bash
build.bat
# Output: dist/ModbusSimulator/ModbusSimulator.exe
```

Requires PyInstaller (auto-installed by the script). The EXE runs on any Windows 10/11 machine with Edge WebView2 Runtime.

## Testing

```bash
pip install pytest
pytest tests/
```

Tests cover round-trip encode/decode for all data types, all byte/word order combinations, scale/offset, and known bit patterns from the Modbus specification.

## Tech Stack

- **[pymodbus](https://github.com/pymodbus-dev/pymodbus)** 3.13 — Modbus protocol engine (async TCP + RTU)
- **[FastAPI](https://fastapi.tiangolo.com/)** + **uvicorn** — REST API + WebSocket
- **[pywebview](https://pywebview.flowrl.com/)** — Native desktop window (Edge WebView2)
- **[Pydantic](https://docs.pydantic.dev/)** — Data validation and serialization
- **HTML/CSS/JS** — Frontend (no framework, vanilla JS)

## Key Design Decisions

- **Two-switch endianness** (word_order + byte_order) instead of ABCD codes — works for 16/32/64-bit uniformly
- **codec.py as single source** for all register ↔ value conversion
- **SimDevice action callback** for detecting external master writes (no polling needed)
- **struct.pack/unpack** directly for encoding — full control over byte layout
- **Async everything** — pymodbus + FastAPI share one asyncio event loop in a background thread
- **pywebview in main thread** — required by Windows/macOS GUI frameworks

## License

MIT
