"""Inline loading screen HTML for pywebview splash."""

LOADING_HTML = """<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
body {
  background: #0B0F1A;
  color: #F1F5F9;
  font-family: 'Segoe UI', system-ui, sans-serif;
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100vh;
  overflow: hidden;
}
.splash {
  text-align: center;
}
.logo {
  font-size: 2rem;
  font-weight: 700;
  letter-spacing: -0.02em;
  margin-bottom: 24px;
}
.logo span { color: #38BDF8; }
.spinner {
  width: 40px; height: 40px;
  margin: 0 auto 20px;
  border: 3px solid rgba(255,255,255,0.08);
  border-top-color: #38BDF8;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
.status {
  font-size: 0.85rem;
  color: #94A3B8;
}
.dots::after {
  content: '';
  animation: dots 1.5s steps(4) infinite;
}
@keyframes dots {
  0% { content: ''; }
  25% { content: '.'; }
  50% { content: '..'; }
  75% { content: '...'; }
}
</style>
</head>
<body>
<div class="splash">
  <div class="logo">Modbus<span>Sim</span></div><!-- ModbusSim -->
  <div class="spinner"></div>
  <div class="status">Starting<span class="dots"></span></div>
</div>
</body>
</html>"""
