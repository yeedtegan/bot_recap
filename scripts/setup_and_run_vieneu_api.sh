#!/usr/bin/env bash
set -Eeuo pipefail

# ============================================================
# VieNeu-TTS v3 Turbo CPU API - FULL SETUP + RUN SERVER (CHẠY NỀN)
# Ubuntu / Linux
# No sudo
#
#   bash scripts/setup_and_run_vieneu_api.sh [start]   # setup + chạy server NỀN (mặc định), nghe 0.0.0.0:8000
#   bash scripts/setup_and_run_vieneu_api.sh restart   # dừng bản đang chạy rồi start lại
#   bash scripts/setup_and_run_vieneu_api.sh stop      # dừng server
#   bash scripts/setup_and_run_vieneu_api.sh status    # còn chạy không + /health
#   bash scripts/setup_and_run_vieneu_api.sh logs      # tail -f log server
# Log: $APP_DIR/logs/api.log | PID: $APP_DIR/.run/api.pid
# Hàng đợi: tối đa VIENEU_WORKERS job /tts cùng lúc (mặc định 1; đặt 2+ để chạy song song — mỗi luồng 1 bản model, RAM ×N), còn lại xếp hàng;
#   VIENEU_QUEUE_MAX (200) job chờ tối đa → 429; VIENEU_QUEUE_TIMEOUT giây chờ tối đa (0 = không giới hạn) → 503. GET /queue xem hàng đợi.
# LƯU Ý: API KHÔNG có API key — nghe 0.0.0.0 thì ai vào được cổng $PORT cũng gọi được; chặn bằng firewall nếu cần.
# ============================================================

APP_DIR="${VIENEU_DIR:-/root/AI/VieNeu-TTS}"
REPO_URL="https://github.com/pnnbao97/VieNeu-TTS.git"
UV_BIN="/root/.local/bin/uv"
HOST="${VIENEU_HOST:-0.0.0.0}"
PORT="${VIENEU_PORT:-8000}"
export VIENEU_WORKERS="${VIENEU_WORKERS:-1}"
export VIENEU_QUEUE_MAX="${VIENEU_QUEUE_MAX:-200}"
export VIENEU_QUEUE_TIMEOUT="${VIENEU_QUEUE_TIMEOUT:-0}"
CMD="${1:-start}"
RUN_DIR="$APP_DIR/.run"
LOG_DIR="$APP_DIR/logs"
PID_FILE="$RUN_DIR/api.pid"
LOG_FILE="$LOG_DIR/api.log"

server_pid() {
  [ -s "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && echo "$pid"
}

stop_server() {
  local pid
  if pid="$(server_pid)"; then
    echo "Dừng VieNeu API (PID $pid)..."
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true
    echo "Đã dừng."
  else
    echo "VieNeu API không chạy."
  fi
  rm -f "$PID_FILE"
}

case "$CMD" in
  start|restart) ;;
  stop) stop_server; exit 0 ;;
  status)
    if pid="$(server_pid)"; then
      echo "VieNeu API đang chạy (PID $pid) — http://$HOST:$PORT"
      curl -fsS -m 5 "http://127.0.0.1:$PORT/queue" && echo || echo "[WARN] /queue chưa trả lời (có thể đang nạp model)."
    else
      echo "VieNeu API không chạy."
    fi
    exit 0 ;;
  logs) exec tail -n 100 -f "$LOG_FILE" ;;
  *) echo "Cách dùng: $0 [start|restart|stop|status|logs]"; exit 2 ;;
esac

if pid="$(server_pid)"; then
  if [ "$CMD" = "start" ]; then
    echo "VieNeu API đã chạy (PID $pid) — dùng 'restart' để khởi động lại."
    exit 0
  fi
  stop_server
fi

echo "============================================================"
echo " VieNeu-TTS CPU API - FULL SETUP"
echo "============================================================"
echo "App dir : $APP_DIR"
echo "Host    : $HOST"
echo "Port    : $PORT"
echo "Workers : $VIENEU_WORKERS job cùng lúc (hàng chờ tối đa $VIENEU_QUEUE_MAX)"
echo

# ------------------------------------------------------------
# 1. Basic checks
# ------------------------------------------------------------
echo "[1/8] Kiểm tra công cụ hệ thống..."

if ! command -v curl >/dev/null 2>&1; then
  echo "[ERROR] Thiếu curl."
  echo "Script không dùng sudo, hãy cài curl trước."
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "[ERROR] Thiếu git."
  echo "Script không dùng sudo, hãy cài git trước."
  exit 1
fi

echo "curl: OK"
echo "git : OK"

# ------------------------------------------------------------
# 2. Install uv if missing
# ------------------------------------------------------------
echo
echo "[2/8] Kiểm tra uv..."

if [ ! -x "$UV_BIN" ]; then
  echo "Chưa có uv. Đang cài..."
  curl -LsSf https://astral.sh/uv/install.sh | sh
fi

if [ ! -x "$UV_BIN" ]; then
  echo "[ERROR] Không tìm thấy uv tại $UV_BIN"
  exit 1
fi

export PATH="/root/.local/bin:$HOME/.local/bin:$PATH"

"$UV_BIN" --version

# ------------------------------------------------------------
# 3. Clone or update VieNeu-TTS
# ------------------------------------------------------------
echo
echo "[3/8] Chuẩn bị VieNeu-TTS..."

mkdir -p "$(dirname "$APP_DIR")"

if [ -d "$APP_DIR/.git" ]; then
  echo "Repo đã tồn tại. Đang cập nhật..."
  git -C "$APP_DIR" pull --ff-only || {
    echo "[WARN] git pull thất bại, tiếp tục dùng code hiện tại."
  }
else
  if [ -e "$APP_DIR" ]; then
    echo "[ERROR] $APP_DIR tồn tại nhưng không phải git repo."
    exit 1
  fi

  git clone "$REPO_URL" "$APP_DIR"
fi

cd "$APP_DIR"

# ------------------------------------------------------------
# 4. Create/sync CPU environment
#    Explicitly ignore any active external virtualenv such as ComfyUI.
# ------------------------------------------------------------
echo
echo "[4/8] Tạo/đồng bộ môi trường VieNeu CPU..."

env -u VIRTUAL_ENV "$UV_BIN" sync --frozen

VIENEU_PY="$APP_DIR/.venv/bin/python"

if [ ! -x "$VIENEU_PY" ]; then
  echo "[ERROR] Không tạo được Python environment:"
  echo "        $VIENEU_PY"
  exit 1
fi

echo "Python VieNeu:"
"$VIENEU_PY" --version

# ------------------------------------------------------------
# 5. Install API packages directly into VieNeu .venv
#    Do not use `uv add` because that may re-resolve optional CUDA deps.
# ------------------------------------------------------------
echo
echo "[5/8] Cài FastAPI/Uvicorn vào đúng .venv của VieNeu..."

"$UV_BIN" pip install \
  --python "$VIENEU_PY" \
  fastapi \
  "uvicorn[standard]" \
  python-multipart

# ------------------------------------------------------------
# 6. Verify VieNeu + ONNX
# ------------------------------------------------------------
echo
echo "[6/8] Kiểm tra VieNeu + ONNX CPU..."

"$VIENEU_PY" - <<'PY'
import onnxruntime as ort
from vieneu import Vieneu

print("ONNX Runtime:", ort.__version__)
print("Providers:", ort.get_available_providers())

if "CPUExecutionProvider" not in ort.get_available_providers():
    raise SystemExit("Không tìm thấy CPUExecutionProvider")

print("Import Vieneu: OK")
PY

# ------------------------------------------------------------
# 7. Create API server
# ------------------------------------------------------------
echo
echo "[7/8] Tạo api_server.py..."

cat > "$APP_DIR/api_server.py" <<'PY'
"""
VieNeu-TTS API (CPU / GPU) — HÀNG ĐỢI: tối đa VIENEU_WORKERS job /tts chạy cùng lúc (mặc định 1), còn lại xếp hàng theo thứ tự đến.
- VIENEU_BACKEND: "onnx" (mặc định, CPU) | "pytorch" (GPU NVIDIA, cần torch CUDA trong .venv).
- Mỗi luồng 1 bản model riêng — không dùng chung 1 model giữa 2 job (engine có thể không thread-safe).
- Hàng chờ tối đa VIENEU_QUEUE_MAX job (mặc định 200): đầy → 429. Chờ quá VIENEU_QUEUE_TIMEOUT giây (mặc định 0 = không giới hạn) → 503.
- Chờ không chiếm thread (asyncio.Semaphore) → /health, /queue vẫn trả lời ngay khi hàng đợi dài.
- GET /queue: đang chạy / đang chờ / đã xong / lỗi.
"""
import asyncio
import os
import queue
import time
from pathlib import Path
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from vieneu import Vieneu


APP_DIR = Path(__file__).resolve().parent
OUTPUT_DIR = APP_DIR / "api_outputs"
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

WORKERS = max(1, int(os.environ.get("VIENEU_WORKERS", "1") or 1))
QUEUE_MAX = max(0, int(os.environ.get("VIENEU_QUEUE_MAX", "200") or 200))
QUEUE_TIMEOUT = max(0.0, float(os.environ.get("VIENEU_QUEUE_TIMEOUT", "0") or 0))

BACKEND = (os.environ.get("VIENEU_BACKEND") or "onnx").strip().lower()
if BACKEND not in ("onnx", "pytorch"):
    raise SystemExit(f"VIENEU_BACKEND không hợp lệ: {BACKEND} (onnx | pytorch)")
DEVICE = "cuda" if BACKEND == "pytorch" else "cpu"
ENGINE_ARGS = {"backend": BACKEND, "device": DEVICE}
if DEVICE == "cuda":
    import torch

    if not torch.cuda.is_available():
        raise SystemExit("torch không thấy GPU CUDA — kiểm tra driver NVIDIA.")
    # GPU không có bf16 (GTX 16, RTX 20…): VieNeu tự chọn fp16 nhưng chưa kiểm chứng chất lượng → dùng fp32 cho chắc.
    if not torch.cuda.is_bf16_supported(including_emulation=False):
        ENGINE_ARGS["dtype"] = "float32"
    print(f"GPU: {torch.cuda.get_device_name(0)} (dtype {ENGINE_ARGS.get('dtype', 'auto')})", flush=True)

app = FastAPI(
    title="VieNeu-TTS API",
    version="1.1.0",
    description=f"Local VieNeu-TTS v3 Turbo API ({BACKEND}/{DEVICE}) — tối đa {WORKERS} job cùng lúc, còn lại xếp hàng.",
)

print(f"Khởi tạo {WORKERS} bản VieNeu backend={BACKEND} device={DEVICE} (tối đa {WORKERS} job cùng lúc)...", flush=True)
ENGINES: "queue.SimpleQueue[Vieneu]" = queue.SimpleQueue()
_first = None
for i in range(WORKERS):
    eng = Vieneu(**ENGINE_ARGS)
    if DEVICE == "cuda":
        # Đọc thử: dựng sẵn CUDA graph và lộ lỗi GPU (thiếu VRAM, driver…) ngay lúc khởi động.
        eng.infer("Xin chào.")
    _first = _first or eng
    ENGINES.put(eng)
    print(f"  bản {i + 1}/{WORKERS}: OK", flush=True)

# Semaphore asyncio: các job chờ được đánh thức theo thứ tự đến (FIFO).
SLOTS = asyncio.Semaphore(WORKERS)
STATS = {"running": 0, "waiting": 0, "done": 0, "failed": 0, "rejected": 0}


class TTSRequest(BaseModel):
    text: str = Field(..., min_length=1)
    voice: str = "Ngọc Huyền"


def normalize(s: str) -> str:
    return " ".join(str(s).strip().casefold().split())


def parse_voice_item(item):
    """
    VieNeu preset voices commonly come back as:
      (label/description, voice_id)
    This parser also tolerates list/dict/string variants.
    """
    if isinstance(item, (tuple, list)) and len(item) >= 2:
        return str(item[0]), str(item[1])

    if isinstance(item, dict):
        label = (
            item.get("description")
            or item.get("label")
            or item.get("name")
            or ""
        )
        voice_id = (
            item.get("voice_id")
            or item.get("id")
            or item.get("name")
            or ""
        )
        return str(label), str(voice_id)

    if isinstance(item, str):
        return item, item

    return "", ""


def load_voices():
    result = []
    for item in _first.list_preset_voices():
        label, voice_id = parse_voice_item(item)
        if label or voice_id:
            result.append({"label": label, "voice_id": voice_id})
    return result


# Danh sách giọng cố định theo model — đọc 1 lần lúc khởi động.
VOICES = load_voices()


def get_voices():
    return VOICES


def find_voice_id(target_name: str):
    target = normalize(target_name)

    # Exact/substring match first
    for voice in get_voices():
        label = normalize(voice["label"])
        voice_id = normalize(voice["voice_id"])
        haystack = f"{label} {voice_id}"

        if target == label or target == voice_id or target in haystack:
            return voice["voice_id"]

    # Accent-insensitive fallback specifically useful for "Ngoc Huyen"
    try:
        import unicodedata

        def no_accents(s):
            return "".join(
                c for c in unicodedata.normalize("NFD", normalize(s))
                if unicodedata.category(c) != "Mn"
            )

        target_ascii = no_accents(target_name)

        for voice in get_voices():
            haystack_ascii = no_accents(
                f'{voice["label"]} {voice["voice_id"]}'
            )

            if target_ascii in haystack_ascii:
                return voice["voice_id"]

    except Exception:
        pass

    return None


def safe_unlink(path: Path):
    try:
        path.unlink(missing_ok=True)
    except Exception:
        pass


def synthesize(text: str, voice_id: str, output_path: Path):
    """Chạy trong thread: mượn 1 bản model rảnh (chặn tới khi có — kể cả khi job trước bị huỷ mà thread vẫn đang chạy)."""
    engine = ENGINES.get()
    try:
        audio = engine.infer(text, voice=voice_id)
        engine.save(audio, str(output_path))
    finally:
        ENGINES.put(engine)


@app.get("/")
def root():
    return {
        "status": "ok",
        "service": "VieNeu-TTS API",
        "default_voice": "Ngọc Huyền",
        "docs": "/docs",
        "workers": WORKERS,
    }


@app.get("/health")
def health():
    return {
        "status": "ok",
        "backend": BACKEND,
        "device": DEVICE,
        "workers": WORKERS,
        "running": STATS["running"],
        "waiting": STATS["waiting"],
    }


@app.get("/queue")
def queue_status():
    return {"workers": WORKERS, "queue_max": QUEUE_MAX, "queue_timeout_s": QUEUE_TIMEOUT, **STATS}


@app.get("/voices")
def voices():
    return {
        "count": len(get_voices()),
        "voices": get_voices(),
    }


@app.post("/tts")
async def generate_tts(req: TTSRequest):
    text = req.text.strip()

    if not text:
        raise HTTPException(
            status_code=400,
            detail="text không được để trống",
        )

    voice_id = find_voice_id(req.voice)

    if not voice_id:
        available = [
            x["label"] for x in get_voices()
        ]
        raise HTTPException(
            status_code=404,
            detail={
                "message": f"Không tìm thấy voice: {req.voice}",
                "available_voices": available,
            },
        )

    # Đủ WORKERS job đang chạy và hàng chờ đã đầy → từ chối ngay.
    if SLOTS.locked() and STATS["waiting"] >= QUEUE_MAX:
        STATS["rejected"] += 1
        raise HTTPException(
            status_code=429,
            detail=f"Hàng đợi TTS đầy ({STATS['running']} đang chạy, {STATS['waiting']} đang chờ) — thử lại sau.",
            headers={"Retry-After": "30"},
        )

    job = uuid4().hex
    queued_at = time.monotonic()
    STATS["waiting"] += 1
    try:
        if QUEUE_TIMEOUT > 0:
            await asyncio.wait_for(SLOTS.acquire(), timeout=QUEUE_TIMEOUT)
        else:
            await SLOTS.acquire()
    except asyncio.TimeoutError:
        STATS["rejected"] += 1
        raise HTTPException(
            status_code=503,
            detail=f"Chờ hàng đợi TTS quá {QUEUE_TIMEOUT:.0f} giây — thử lại sau.",
            headers={"Retry-After": "30"},
        )
    finally:
        STATS["waiting"] -= 1

    wait_s = time.monotonic() - queued_at
    STATS["running"] += 1
    print(f"[tts] {job[:8]} bắt đầu (chờ {wait_s:.1f}s, {len(text)} ký tự) — chạy {STATS['running']}/{WORKERS}, chờ {STATS['waiting']}", flush=True)
    output_path = OUTPUT_DIR / f"{job}.wav"
    started = time.monotonic()
    try:
        await run_in_threadpool(synthesize, text, voice_id, output_path)
    except Exception as exc:
        STATS["failed"] += 1
        safe_unlink(output_path)
        print(f"[tts] {job[:8]} lỗi: {exc}", flush=True)
        raise HTTPException(
            status_code=500,
            detail=f"TTS generation failed: {exc}",
        )
    finally:
        STATS["running"] -= 1
        SLOTS.release()

    if not output_path.exists() or output_path.stat().st_size == 0:
        STATS["failed"] += 1
        safe_unlink(output_path)

        raise HTTPException(
            status_code=500,
            detail="VieNeu không tạo được file WAV.",
        )

    STATS["done"] += 1
    print(f"[tts] {job[:8]} xong sau {time.monotonic() - started:.1f}s", flush=True)
    return FileResponse(
        path=str(output_path),
        media_type="audio/wav",
        filename="speech.wav",
        headers={"X-Queue-Wait-Seconds": f"{wait_s:.1f}"},
        background=BackgroundTask(
            safe_unlink,
            output_path,
        ),
    )
PY

# ------------------------------------------------------------
# 8. Test import + run server
# ------------------------------------------------------------
echo
echo "[8/8] Kiểm tra API..."

cd "$APP_DIR"

"$VIENEU_PY" -m py_compile api_server.py && echo "api_server.py: OK"

echo
echo "============================================================"
echo " SETUP HOÀN TẤT - ĐANG CHẠY SERVER"
echo "============================================================"
echo
echo "Local:"
echo "  http://127.0.0.1:$PORT"
echo
echo "Swagger:"
echo "  http://127.0.0.1:$PORT/docs"
echo
echo "TTS endpoint:"
echo "  POST /tts"
echo
echo "Ví dụ:"
echo "  curl -X POST http://127.0.0.1:$PORT/tts \\"
echo '    -H "Content-Type: application/json" \'
echo '    -d '"'"'{"text":"Cộng hoà xã hội chủ nghĩa Việt Nam.","voice":"Ngọc Huyền"}'"'"' \'
echo '    --output speech.wav'
echo
echo "Quản lý: $0 status | logs | stop | restart"
echo "============================================================"
echo

mkdir -p "$RUN_DIR" "$LOG_DIR"
nohup "$VIENEU_PY" -m uvicorn \
  api_server:app \
  --host "$HOST" \
  --port "$PORT" \
  >> "$LOG_FILE" 2>&1 &
echo $! > "$PID_FILE"
API_PID="$(cat "$PID_FILE")"

echo "Chờ server sẵn sàng (PID $API_PID)..."
for _ in $(seq 1 120); do
  if curl -fsS -m 5 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    echo "✅ VieNeu API chạy nền tại http://$HOST:$PORT (PID $API_PID)"
    echo "Log: $LOG_FILE"
    exit 0
  fi
  if ! kill -0 "$API_PID" 2>/dev/null; then
    echo "[ERROR] Server đã dừng trong lúc khởi động. Log cuối:"
    tail -n 50 "$LOG_FILE" || true
    rm -f "$PID_FILE"
    exit 1
  fi
  sleep 1
done
echo "[WARN] Sau 120 giây /health chưa trả lời — server vẫn chạy nền, xem log: tail -f $LOG_FILE"
