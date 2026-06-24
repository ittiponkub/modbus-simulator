@echo off
echo ==========================================
echo   Modbus Simulator - Build EXE
echo ==========================================
echo.

:: Use venv if available, otherwise system Python
if exist "venv\Scripts\python.exe" (
    set PYTHON=venv\Scripts\python.exe
    set PIP=venv\Scripts\pip.exe
) else (
    set PYTHON=python
    set PIP=pip
)

%PYTHON% --version
if errorlevel 1 (
    echo [ERROR] Python not found.
    pause
    exit /b 1
)

:: Install PyInstaller in venv if needed
%PIP% show pyinstaller >nul 2>&1
if errorlevel 1 (
    echo Installing PyInstaller...
    %PIP% install pyinstaller
)

echo.
echo Building executable...
echo.

%PYTHON% -m PyInstaller ^
    --noconfirm ^
    --onedir ^
    --windowed ^
    --name "ModbusSimulator" ^
    --icon "app.ico" ^
    --add-data "frontend;frontend" ^
    --add-data "app.ico;." ^
    --add-data "backend;backend" ^
    --hidden-import "backend" ^
    --hidden-import "backend.main" ^
    --hidden-import "backend.api" ^
    --hidden-import "backend.codec" ^
    --hidden-import "backend.config_store" ^
    --hidden-import "backend.models" ^
    --hidden-import "backend.modbus_server" ^
    --hidden-import "backend.modbus_client" ^
    --hidden-import "backend.desktop" ^
    --hidden-import "pymodbus" ^
    --hidden-import "pymodbus.server" ^
    --hidden-import "pymodbus.client" ^
    --hidden-import "pymodbus.simulator" ^
    --hidden-import "pymodbus.framer" ^
    --hidden-import "serial" ^
    --hidden-import "serial.tools.list_ports" ^
    --hidden-import "webview" ^
    --hidden-import "clr_loader" ^
    --hidden-import "pythonnet" ^
    --hidden-import "bottle" ^
    --hidden-import "proxy_tools" ^
    --collect-all "uvicorn" ^
    --collect-all "fastapi" ^
    --collect-all "starlette" ^
    --collect-all "pymodbus" ^
    --collect-all "webview" ^
    --collect-all "clr_loader" ^
    --collect-all "pydantic" ^
    run.py

if errorlevel 1 (
    echo.
    echo [ERROR] Build failed!
    pause
    exit /b 1
)

echo.
echo ==========================================
echo   Build successful!
echo   Output: dist\ModbusSimulator\
echo   Run:    dist\ModbusSimulator\ModbusSimulator.exe
echo ==========================================
echo.
pause
