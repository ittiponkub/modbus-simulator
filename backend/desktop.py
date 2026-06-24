"""pywebview desktop window with native file dialog + splash loading."""

import threading

import webview

from .splash import LOADING_HTML


class Api:
    """Exposed to JS via window.pywebview.api."""

    def __init__(self, win_ref):
        self._win_ref = win_ref

    def save_file_dialog(self, content, default_name="registers.csv"):
        """Open native Save-As dialog and write content to chosen path."""
        win = self._win_ref()
        if not win:
            return False
        result = win.create_file_dialog(
            webview.SAVE_DIALOG,
            save_filename=default_name,
            file_types=("CSV Files (*.csv)",),
        )
        if result:
            path = result if isinstance(result, str) else result[0]
            with open(path, "wb") as f:
                f.write(b"\xef\xbb\xbf")
                f.write(content.encode("utf-8"))
            return str(path)
        return False

    def open_file_dialog(self):
        """Open native Open-File dialog, return file content as string."""
        win = self._win_ref()
        if not win:
            return None
        result = win.create_file_dialog(
            webview.OPEN_DIALOG,
            file_types=("CSV Files (*.csv)",),
        )
        if result:
            path = result[0] if isinstance(result, (list, tuple)) else result
            with open(path, "r", encoding="utf-8-sig") as f:
                return f.read()
        return None


def open_window(url: str, on_close=None, ready_event: threading.Event = None) -> None:
    """Create pywebview window with splash screen, navigate to url when ready."""
    window = None

    def get_window():
        return window

    api = Api(get_window)
    window = webview.create_window(
        "Modbus Simulator",
        html=LOADING_HTML,
        width=1360,
        height=860,
        min_size=(1024, 680),
        background_color="#0B0F1A",
        js_api=api,
    )

    def _wait_and_load():
        import time
        time.sleep(2)
        if ready_event:
            ready_event.wait(timeout=20)
        time.sleep(0.5)
        window.load_url(url)

    window.events.shown += lambda: threading.Thread(target=_wait_and_load, daemon=True).start()

    if on_close:
        window.events.closed += on_close

    webview.start(debug=False)
