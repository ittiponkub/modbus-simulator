"""Entry point: asyncio backend in background thread + pywebview in main thread.

Usage:
    python -m backend.main            # desktop (pywebview)
    python -m backend.main --no-gui   # headless (browser at http://127.0.0.1:<port>)
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import socket
import sys
import threading

import uvicorn

from .api import create_app
from .config_store import load_profile
from .modbus_client import ModbusClientEngine
from .modbus_server import ModbusEngine

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)-5s %(name)s: %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger(__name__)

API_HOST = "127.0.0.1"


def _find_free_port(start: int = 8736, end: int = 8836) -> int:
    for port in range(start, end):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind((API_HOST, port))
                return port
            except OSError:
                continue
    raise RuntimeError(f"No free port found in {start}-{end}")


def _run_backend(
    server_engine: ModbusEngine,
    client_engine: ModbusClientEngine,
    profile,
    api_port: int,
    ready_event: threading.Event,
    shutdown_event: threading.Event,
):
    """Run in background daemon thread."""
    loop: asyncio.AbstractEventLoop | None = None
    uvi_server: uvicorn.Server | None = None

    async def _main():
        nonlocal loop, uvi_server
        loop = asyncio.get_running_loop()

        # Engine starts when user clicks Start in UI
        app = create_app(server_engine, client_engine, profile)
        config = uvicorn.Config(
            app, host=API_HOST, port=api_port,
            log_level="warning", access_log=False,
        )
        uvi_server = uvicorn.Server(config)
        ready_event.set()
        await uvi_server.serve()

    async def _shutdown():
        log.info("Graceful shutdown: stopping engines + uvicorn")
        await server_engine.stop()
        await client_engine.stop()
        if uvi_server:
            uvi_server.should_exit = True

    def _watch_shutdown():
        shutdown_event.wait()
        if loop and loop.is_running():
            asyncio.run_coroutine_threadsafe(_shutdown(), loop)

    watcher = threading.Thread(target=_watch_shutdown, daemon=True)
    watcher.start()

    asyncio.run(_main())


def main():
    parser = argparse.ArgumentParser(description="Modbus Simulator")
    parser.add_argument("--no-gui", action="store_true", help="Run without pywebview")
    args = parser.parse_args()

    profile = load_profile()
    server_engine = ModbusEngine()
    client_engine = ModbusClientEngine()
    ready = threading.Event()
    shutdown = threading.Event()

    api_port = _find_free_port()
    log.info("API port: %d", api_port)

    backend_thread = threading.Thread(
        target=_run_backend,
        args=(server_engine, client_engine, profile, api_port, ready, shutdown),
        daemon=True,
    )
    backend_thread.start()

    url = f"http://{API_HOST}:{api_port}"

    if args.no_gui:
        if not ready.wait(timeout=15):
            log.error("Backend did not start in time")
            sys.exit(1)
        log.info("Backend ready at %s", url)
        log.info("Running headless — open %s in a browser", url)
        try:
            backend_thread.join()
        except KeyboardInterrupt:
            log.info("Shutting down")
            shutdown.set()
            backend_thread.join(timeout=5)
    else:
        if not _check_webview2():
            sys.exit(1)
        from .desktop import open_window
        log.info("Opening pywebview window")
        open_window(url, ready_event=ready)
        log.info("Window closed, shutting down")
        shutdown.set()
        backend_thread.join(timeout=5)


def _check_webview2() -> bool:
    """Check if Edge WebView2 Runtime is installed on Windows."""
    if sys.platform != "win32":
        return True
    import winreg
    paths = [
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"),
        (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"),
    ]
    for hive, key_path in paths:
        try:
            with winreg.OpenKey(hive, key_path) as key:
                ver, _ = winreg.QueryValueEx(key, "pv")
                if ver and ver != "0.0.0.0":
                    return True
        except OSError:
            continue

    log.error("Edge WebView2 Runtime not found!")
    _show_webview2_dialog()
    return False


def _show_webview2_dialog():
    """Show a dialog offering to download WebView2 Runtime."""
    import webbrowser
    try:
        import ctypes
        DOWNLOAD_URL = "https://go.microsoft.com/fwlink/p/?LinkId=2124703"
        result = ctypes.windll.user32.MessageBoxW(
            0,
            "Edge WebView2 Runtime is required but not installed.\n\n"
            "Click OK to open the download page, or Cancel to exit.\n\n"
            "After installing, restart the application.",
            "Modbus Simulator — Missing WebView2",
            0x00000001 | 0x00000030,  # MB_OKCANCEL | MB_ICONWARNING
        )
        if result == 1:  # IDOK
            webbrowser.open(DOWNLOAD_URL)
    except Exception:
        log.error(
            "Please install Edge WebView2 Runtime from:\n"
            "https://go.microsoft.com/fwlink/p/?LinkId=2124703"
        )


if __name__ == "__main__":
    main()
