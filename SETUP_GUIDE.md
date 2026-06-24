# SETUP GUIDE — Modbus Simulator (ตั้งแต่ติดตั้ง Python จนรันได้)

สำหรับ Windows + VS Code (ปรับใช้ macOS/Linux ได้)

## ขั้นที่ 1 — ติดตั้ง Python
1. ดาวน์โหลด **Python 3.12+ (64-bit)** จาก https://www.python.org/downloads/
2. ติ๊ก **"Add python.exe to PATH"** → Install Now
3. ตรวจ: `python --version` และ `pip --version`

## ขั้นที่ 2 — เปิดโฟลเดอร์ใน VS Code
1. วางโฟลเดอร์ `modbus-simulator-full`
2. VS Code → Open Folder → เลือกโฟลเดอร์นี้
3. ลง extension "Python" ของ Microsoft

## ขั้นที่ 3 — virtual environment
```
python -m venv venv
```
Activate:
- **CMD**: `venv\Scripts\activate.bat`
- **PowerShell**: `. .\venv\Scripts\Activate.ps1` (ถ้า PowerShell บล็อก ให้รัน `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned` ก่อน หรือใช้ CMD แทน)

เห็น `(venv)` หน้า prompt = สำเร็จ

## ขั้นที่ 4 — ติดตั้ง dependency
```
pip install -r requirements.txt
python -c "import pymodbus, fastapi, uvicorn, serial, webview; print('ok')"
```

## ขั้นที่ 5 — รันโปรแกรม
```
python -m backend.main
```
- เปิดหน้าต่าง **pywebview** พร้อม splash screen → โหลด UI dark glassmorphism
- หรือรันแบบ headless (ไม่ต้อง pywebview): `python -m backend.main --no-gui` แล้วเปิด browser ที่ URL ที่แสดง

> หน้าต่างใช้ Edge WebView2 (Win10/11 ส่วนใหญ่มีแล้ว) ถ้าเปิดไม่ขึ้น ลง WebView2 Runtime (ฟรี) จาก Microsoft — โปรแกรมจะแจ้งเตือนอัตโนมัติ

## ขั้นที่ 6 — ใช้งาน
1. เลือก **Mode**: Server (จำลองอุปกรณ์) หรือ Client (poll อุปกรณ์อื่น)
2. ตั้ง **Connection**: TCP port, interface, unit ID หรือเลือก RTU (serial)
3. กด **Save Config** → กด **Start**
4. เพิ่ม/แก้/ลบ register จาก UI ได้ตลอด

### โหมด Server (เราเป็น slave)
- ใช้ **Node-RED** (node-red-contrib-modbus) หรือ **Modbus Poll / QModMaster** ต่อมาที่ IP เครื่องนี้ พอร์ตที่ตั้ง unit id 1
- อ่าน Holding/Input/Coil/Discrete แล้วเทียบค่ากับ UI
- **ทดสอบ endianness**: อ่าน float32 (เช่น 40001 = 22.5) ถ้าได้ค่าเพี้ยน ลอง toggle byte order ใน UI จนตรง
- เขียน coil/holding จาก master → ค่าใน UI ต้องเปลี่ยนสด

### โหมด Client (เราเป็น master)
- ตั้งปลายทาง (IP/port/unit id) ของอุปกรณ์จริง หรือ simulator อีกตัว
- ดูค่าที่ poll มาแสดง และลองสั่งเขียนกลับ

## ขั้นที่ 7 — RTU (optional)
ต้องมี USB-to-RS485 adapter → เสียบ → ใน UI เลือก Transport เป็น RTU → เลือก serial port, baud, parity → Save Config → Start
ถ้าไม่มี adapter ใช้ได้แค่ TCP

## ขั้นที่ 8 — Profiles
- สร้าง profile ใหม่จาก preset (AHU, Chiller, Power Meter) หรือ default
- สลับ profile ได้จาก dropdown โดยไม่ต้องปิดโปรแกรม
- Import/Export register map เป็น CSV ได้

## ขั้นที่ 9 (ออปชัน) — แพ็ก .exe
ใช้สคริปต์ `build.bat` ที่เตรียมไว้:
```
build.bat
```
- จะติดตั้ง PyInstaller อัตโนมัติถ้ายังไม่มี
- ได้ `dist/ModbusSimulator/ModbusSimulator.exe` ก๊อปไปเครื่องอื่นรันได้ (ต้องมี Edge WebView2 Runtime)

## เจอปัญหา
- bind พอร์ต fail → 502 ต้องสิทธิ์ admin หรือชนโปรแกรมอื่น → เปลี่ยนเป็น 1502 หรือพอร์ตอื่น
- อ่าน float/int เพี้ยน → ผิด word/byte order หรือผิด data-model↔PDU address (เลื่อน 1) → ดู docs/02, docs/04
- RTU ไม่ตอบ → baud/parity ไม่ตรงทั้งบัส, ไม่มี adapter, หรือสาย A/B สลับ
- หน้าต่าง pywebview ขาว/ไม่ขึ้น → ลง WebView2 Runtime จาก Microsoft
- PowerShell ไม่ยอม activate venv → ใช้ CMD แทน หรือรันตรง: `.\venv\Scripts\python.exe -m backend.main`
