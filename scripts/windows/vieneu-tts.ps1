<#
  Máy chủ TTS Ngọc Huyền (VieNeu-TTS v3 Turbo, GPU NVIDIA hoặc CPU) trên Windows — cài đặt + chạy NỀN (Task Scheduler, tự chạy lại khi lỗi).
  Bản Windows của scripts/setup_and_run_vieneu_api.sh: cùng api_server.py (lấy nguyên khối từ file .sh đó — sửa API ở MỘT chỗ),
  cùng hàng đợi, cùng API (POST /tts, GET /health, /queue, /voices).

  Chạy trong thư mục repo bot_recap (PowerShell; lệnh setup nên mở "Run as Administrator" để mở tường lửa):
    powershell -ExecutionPolicy Bypass -File scripts\windows\vieneu-tts.ps1 setup [-Dir C:\AI\VieNeu-TTS] [-ListenHost <ip>]
                                                [-Port 8000] [-Workers 1] [-QueueMax 200] [-QueueTimeout 0] [-AtStartup]
                                                [-Device auto|gpu|cpu]
    ... vieneu-tts.ps1 start | stop | restart | status | logs | uninstall

  setup:
    1. Cài (winget) nếu thiếu: Git; cài uv (astral.sh) nếu thiếu.
    2. Clone / cập nhật https://github.com/pnnbao97/VieNeu-TTS vào -Dir (mặc định %USERPROFILE%\AI\VieNeu-TTS).
    3. uv sync --frozen (GPU: thêm --extra cuda = torch CUDA 12.8, tải vài GB) + fastapi, uvicorn, python-multipart vào .venv của VieNeu.
    4. Ghi api_server.py (từ scripts/setup_and_run_vieneu_api.sh). GPU: đọc thử 1 câu trên GPU.
    5. Mở cổng tường lửa (cần Administrator).
    6. Tạo tác vụ "RecapVieneuTts": chạy ẩn khi người dùng ĐĂNG NHẬP (mặc định) hoặc khi BẬT MÁY (-AtStartup, cần Administrator),
       chết thì 10 giây sau tự chạy lại. Rồi chạy luôn, đợi /health (lần đầu tải model từ HuggingFace — vài phút).
  -Device: auto (mặc định) = có GPU NVIDIA thì dùng, GPU không chạy được thì về CPU; gpu = bắt buộc GPU (lỗi thì dừng); cpu = chỉ CPU (ONNX).
    GPU cần RTX 20 / GTX 16 trở lên, driver NVIDIA mới; mỗi worker tốn khoảng 1 GB VRAM. Kết quả gpu / cpu được lưu lại;
    đổi card hoặc cập nhật driver xong thì chạy lại setup -Device auto.
  Cấu hình (Dir, host, port, workers, AtStartup…) lưu trong tác vụ; chạy lại setup thì tham số không ghi giữ giá trị cũ,
  chỉ tham số ghi ra mới đổi. Muốn về mặc định (vd bỏ -AtStartup): uninstall rồi setup lại.
  Log: <Dir>\logs\api.log (quá 10 MB → đổi thành .1).
  Nghe mặc định IP Tailscale (có Tailscale), không có thì 0.0.0.0. API KHÔNG có khoá — chỉ mở cổng cho mạng tin cậy.
  Worker dùng máy này: TTS_URL=http://<ip>:<port> (giọng vẫn là Ngọc Huyền).
#>
param(
  [Parameter(Position = 0)]
  [ValidateSet("setup", "start", "stop", "restart", "status", "logs", "uninstall", "run")]
  [string]$Action = "status",
  [string]$Dir = "",
  [string]$ListenHost = "",
  [int]$Port = 8000,
  [int]$Workers = 1,
  [int]$QueueMax = 200,
  [double]$QueueTimeout = 0,
  [switch]$AtStartup,
  [ValidateSet("auto", "gpu", "cpu")]
  [string]$Device = "auto"
)

$ErrorActionPreference = "Stop"
$TaskName = "RecapVieneuTts"
$RulePrefix = "Recap VieNeu TTS"
$Bound = $PSBoundParameters    # tham số người dùng ghi ra (trong hàm, $PSBoundParameters là của hàm đó)
$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$RepoUrl = "https://github.com/pnnbao97/VieNeu-TTS.git"
$ShScript = Join-Path $Repo "scripts\setup_and_run_vieneu_api.sh"

function Say($msg) { Write-Host "[vieneu-tts] $msg" }

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# PATH mới sau khi winget / uv cài (không cần mở lại cửa sổ).
function Update-PathFromRegistry {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = "$machine;$user;$env:USERPROFILE\.local\bin"
}

function Has-Cmd($name) { return [bool](Get-Command $name -ErrorAction SilentlyContinue) }

function Ensure-Tool($cmd, $wingetId, $label) {
  if (Has-Cmd $cmd) { Say "$label`: có sẵn ($((Get-Command $cmd).Source))"; return }
  if (-not (Has-Cmd "winget")) { throw "Thiếu $label và không có winget — cài $label thủ công rồi chạy lại." }
  Say "cài $label (winget $wingetId)…"
  winget install --id $wingetId -e --accept-source-agreements --accept-package-agreements --silent | Out-Host
  Update-PathFromRegistry
  if (-not (Has-Cmd $cmd)) { throw "Đã cài $label nhưng chưa thấy lệnh '$cmd' — mở cửa sổ PowerShell mới rồi chạy lại setup." }
}

function Get-UvExe {
  $c = Get-Command uv -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  $p = Join-Path $env:USERPROFILE ".local\bin\uv.exe"
  if (Test-Path $p) { return $p }
  return ""
}

function Ensure-Uv {
  if (Get-UvExe) { Say "uv: có sẵn ($(Get-UvExe))"; return }
  Say "cài uv (https://astral.sh/uv/install.ps1)…"
  Invoke-RestMethod https://astral.sh/uv/install.ps1 | Invoke-Expression
  Update-PathFromRegistry
  if (-not (Get-UvExe)) { throw "Đã cài uv nhưng chưa thấy uv.exe — mở PowerShell mới rồi chạy lại setup." }
}

function Get-TailscaleIp {
  $c = Get-Command tailscale -ErrorAction SilentlyContinue
  $ts = if ($c) { $c.Source } else { Join-Path $env:ProgramFiles "Tailscale\tailscale.exe" }
  if (-not (Test-Path $ts)) { return "" }
  try { return ([string]((& $ts ip -4 2>$null) | Select-Object -First 1)).Trim() } catch { return "" }
}

# Đọc một tham số "-Ten giá_trị" trong lệnh của tác vụ đã tạo (start / status… không cần nhắc lại tham số).
function Get-TaskArg($name) {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $t) { return "" }
  $a = [string]$t.Actions[0].Arguments
  if ($a -match "-$name\s+`"([^`"]*)`"") { return $Matches[1] }
  if ($a -match "-$name\s+(\S+)") { return $Matches[1] }
  return ""
}

function Resolve-Dir {
  # Bỏ "\" cuối: trong lệnh của tác vụ, -Dir "C:\...\" bị hiểu là dấu nháy thoát và nuốt các tham số sau.
  if ($Dir) { return [IO.Path]::GetFullPath($Dir).TrimEnd("\", "/") }
  $saved = Get-TaskArg "Dir"
  if ($saved) { return $saved }
  return (Join-Path $env:USERPROFILE "AI\VieNeu-TTS")
}

# setup lại: tham số không ghi ra thì lấy từ tác vụ đã tạo, không quay về mặc định.
function Restore-SavedConfig {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $t) { return }
  foreach ($n in "Port", "Workers", "QueueMax", "QueueTimeout", "Device") {
    $v = Get-TaskArg $n
    if ($v -and -not $Bound.ContainsKey($n)) { Set-Variable -Name $n -Value $v -Scope Script }
  }
  if (-not $ListenHost) {
    $saved = Get-TaskArg "ListenHost"
    $ip = $null
    # IP cũ không còn trên máy (vd vào lại Tailscale) → dùng IP Tailscale mới; không có thì giữ IP cũ, không tự mở 0.0.0.0.
    if ($saved -and $saved -ne "0.0.0.0" -and [Net.IPAddress]::TryParse($saved, [ref]$ip) -and
      -not (Get-NetIPAddress -IPAddress $saved -ErrorAction SilentlyContinue)) {
      $now = Get-TailscaleIp
      if ($now) { Say "IP $saved không còn trên máy — dùng IP Tailscale $now."; $saved = $now }
    }
    $script:ListenHost = $saved
  }
  if (-not $Bound.ContainsKey("AtStartup") -and $t.Triggers[0].CimClass.CimClassName -eq "MSFT_TaskBootTrigger") { $script:AtStartup = $true }
  Say "giữ cấu hình đã lưu: host $ListenHost, port $Port, workers $Workers, queue $QueueMax / $QueueTimeout giây, device $Device$(if ($AtStartup) { ', chạy khi bật máy' })."
}

# Xoá luật tường lửa do script này tạo (trừ luật tên $keep).
function Remove-FirewallRules($keep) {
  $rules = @(Get-NetFirewallRule -DisplayName "$RulePrefix *" -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -ne $keep })
  if (-not $rules.Count) { return }
  $names = $rules.DisplayName -join ", "
  if (-not (Test-Admin)) { Say "⚠️ còn luật tường lửa ($names) — chạy lại bằng Administrator để xoá."; return }
  $rules | Remove-NetFirewallRule
  Say "đã xoá luật tường lửa: $names."
}

function Get-Py($d) { return (Join-Path $d ".venv\Scripts\python.exe") }

# api_server.py: lấy nguyên khối heredoc trong setup_and_run_vieneu_api.sh (một nguồn cho cả Linux và Windows).
function Write-ApiServer($d) {
  if (-not (Test-Path $ShScript)) { throw "Không thấy $ShScript" }
  $sh = [IO.File]::ReadAllText($ShScript, [Text.Encoding]::UTF8) -replace "\r\n", "`n"
  $m = [regex]::Match($sh, 'cat > "\$APP_DIR/api_server\.py" <<''PY''\n(.*?)\nPY\n', [Text.RegularExpressions.RegexOptions]::Singleline)
  if (-not $m.Success) { throw "Không tìm thấy khối api_server.py trong $ShScript" }
  [IO.File]::WriteAllText((Join-Path $d "api_server.py"), $m.Groups[1].Value + "`n", (New-Object Text.UTF8Encoding $false))
}

# Tiến trình python đang chạy uvicorn api_server của thư mục VieNeu này.
function Get-ServerProcs($d) {
  Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*uvicorn*api_server:app*" -and
      (($_.ExecutablePath -and $_.ExecutablePath -like "$d*") -or $_.CommandLine -like "*$d*") }
}

function Stop-Tree($procId) {
  foreach ($c in @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $procId")) { Stop-Tree $c.ProcessId }
  Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
}

function Stop-Server($d) {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($t) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
  # Dừng vòng chạy lại (powershell run) và python uvicorn.
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*vieneu-tts.ps1*" -and $_.CommandLine -like "* run*" -and $_.ProcessId -ne $PID } |
    ForEach-Object { Stop-Tree $_.ProcessId }
  foreach ($p in @(Get-ServerProcs $d)) { Stop-Tree $p.ProcessId }
}

function Show-Status($d) {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($t) { Say "tác vụ $TaskName`: $($t.State)" } else { Say "chưa có tác vụ $TaskName (chạy setup)." }
  $procs = @(Get-ServerProcs $d)
  if ($procs.Count) { Say "đang chạy: python pid $($procs.ProcessId -join ', ')" } else { Say "không có tiến trình VieNeu API nào." }
  $h = Get-TaskArg "ListenHost"; if (-not $h -or $h -eq "0.0.0.0") { $h = "127.0.0.1" }
  $p = Get-TaskArg "Port"; if (-not $p) { $p = "$Port" }
  try {
    $r = Invoke-RestMethod -Uri "http://${h}:$p/queue" -TimeoutSec 5
    Say "queue http://${h}:$p/queue → $($r | ConvertTo-Json -Compress)"
  } catch { Say "queue http://${h}:$p/queue → chưa trả lời ($($_.Exception.Message)) — có thể đang nạp model." }
  $log = Join-Path $d "logs\api.log"
  if (Test-Path $log) { Say "log: $log"; Get-Content $log -Tail 15 -Encoding UTF8 }
}

# Tên + VRAM + driver của GPU NVIDIA ("" = không có GPU / chưa cài driver).
function Get-NvidiaGpu {
  $c = Get-Command nvidia-smi -ErrorAction SilentlyContinue
  $smi = if ($c) { $c.Source } else { "$env:SystemRoot\System32\nvidia-smi.exe" }
  if (-not (Test-Path $smi)) { return "" }
  try {
    $out = & $smi --query-gpu=name,memory.total,driver_version --format=csv,noheader 2>$null
    if ($LASTEXITCODE -ne 0) { return "" }
    return ([string]($out | Select-Object -First 1)).Trim()
  } catch { return "" }
}

function Set-DeviceEnv($dev) {
  $env:VIENEU_BACKEND = if ($dev -eq "gpu") { "pytorch" } else { "onnx" }
  $env:VIENEU_WORKERS = "$Workers"
  # In tiếng Việt không lỗi mã (cp1252) trên Windows.
  $env:PYTHONUTF8 = "1"
  $env:PYTHONIOENCODING = "utf-8"
}

# Cài .venv + api_server.py cho $dev (gpu / cpu) và kiểm tra; lỗi thì throw. Chạy trong thư mục VieNeu.
function Install-Env($uv, $d, $dev) {
  # --inexact: không gỡ fastapi / uvicorn đã cài — bước sau lỗi thì bản cũ vẫn chạy lại được.
  $syncArgs = @("sync", "--frozen", "--inexact")
  if ($dev -eq "gpu") { $syncArgs += @("--extra", "cuda") }
  $env:UV_HTTP_TIMEOUT = "300"    # torch CUDA nặng vài GB.
  Say "uv $syncArgs (môi trường $dev)…"
  & $uv @syncArgs | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "uv sync lỗi." }
  $py = Get-Py $d
  if (-not (Test-Path $py)) { throw "Không tạo được $py" }
  Say "cài fastapi, uvicorn, python-multipart vào .venv…"
  & $uv pip install --python $py fastapi "uvicorn[standard]" python-multipart | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "uv pip install lỗi." }
  Say "kiểm tra VieNeu + ONNX…"
  & $py -c "import onnxruntime as ort; from vieneu import Vieneu; p = ort.get_available_providers(); print('ONNX Runtime', ort.__version__, p); assert 'CPUExecutionProvider' in p" | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "VieNeu / ONNX chưa dùng được." }
  Write-ApiServer $d
  & $py -m py_compile api_server.py
  if ($LASTEXITCODE -ne 0) { throw "api_server.py lỗi cú pháp." }
  Say "api_server.py: OK"
  if ($dev -eq "gpu") {
    Say "đọc thử trên GPU (lần đầu tải model — có thể vài phút)…"
    Set-DeviceEnv $dev
    & $py -c "import api_server" | Out-Host    # nạp model + đọc 1 câu, đúng như lúc chạy thật.
    if ($LASTEXITCODE -ne 0) { throw "VieNeu không chạy được trên GPU (xem lỗi ở trên: driver cũ, GPU đời cũ, thiếu VRAM hoặc lỗi mạng khi tải model)." }
    Say "GPU: OK"
  }
}

# Vòng chạy (Task Scheduler gọi "run"): chạy uvicorn, chết thì 10 giây sau chạy lại; log nối vào file.
function Run-Loop($d) {
  $py = Get-Py $d
  if (-not (Test-Path $py)) { throw "Chưa có $py — chạy setup trước." }
  $logDir = Join-Path $d "logs"
  $log = Join-Path $logDir "api.log"
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  Set-Location $d
  $h = if ($ListenHost) { $ListenHost } else { "0.0.0.0" }
  Set-DeviceEnv $Device
  $env:VIENEU_QUEUE_MAX = "$QueueMax"
  $env:VIENEU_QUEUE_TIMEOUT = "$QueueTimeout"
  $env:PYTHONUNBUFFERED = "1"
  # Chạy qua 1 file .cmd để log giữ nguyên UTF-8 — PowerShell 5 đổi mã khi chuyển hướng.
  $env:VN_PY = $py; $env:VN_LOG = $log; $env:VN_HOST = $h; $env:VN_PORT = "$Port"
  $runCmd = Join-Path $logDir "run-vieneu.cmd"
  [IO.File]::WriteAllText($runCmd, "@echo off`r`n`"%VN_PY%`" -m uvicorn api_server:app --host %VN_HOST% --port %VN_PORT% >> `"%VN_LOG%`" 2>&1`r`nexit /b %ERRORLEVEL%`r`n", (New-Object Text.ASCIIEncoding))
  while ($true) {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 10MB) { Move-Item -Force $log "$log.1" }
    Add-Content -Path $log -Encoding UTF8 -Value "===== $(Get-Date -Format s) khởi động VieNeu API ${h}:$Port (device $Device, workers $Workers) ====="
    & cmd.exe /d /c $runCmd
    Add-Content -Path $log -Encoding UTF8 -Value "===== $(Get-Date -Format s) VieNeu API thoát (mã $LASTEXITCODE) — chạy lại sau 10 giây ====="
    Start-Sleep -Seconds 10
  }
}

function Setup($d) {
  Restore-SavedConfig
  if ($Workers -lt 1) { throw "-Workers phải ≥ 1." }
  if ($AtStartup -and -not (Test-Admin)) { throw "-AtStartup cần chạy bằng Administrator." }
  Update-PathFromRegistry
  $want = $Device
  $gpu = if ($want -eq "cpu") { "" } else { Get-NvidiaGpu }
  if ($want -eq "gpu" -and -not $gpu) { throw "-Device gpu nhưng không thấy GPU NVIDIA (nvidia-smi) — cài driver NVIDIA rồi chạy lại, hoặc dùng -Device cpu." }
  $script:Device = if ($gpu) { "gpu" } else { "cpu" }
  Say $(if ($gpu) { "GPU: $gpu" } elseif ($want -eq "cpu") { "chạy bằng CPU." } else { "không thấy GPU NVIDIA — chạy bằng CPU." })
  Ensure-Tool "git" "Git.Git" "Git"
  Ensure-Uv
  $uv = Get-UvExe

  New-Item -ItemType Directory -Force -Path (Split-Path $d -Parent) | Out-Null
  if (Test-Path (Join-Path $d ".git")) {
    Say "cập nhật VieNeu-TTS ($d)…"
    git -C $d pull --ff-only | Out-Host
    if ($LASTEXITCODE -ne 0) { Say "⚠️ git pull lỗi — dùng code hiện tại." }
  } elseif (Test-Path $d) {
    throw "$d đã có nhưng không phải git repo."
  } else {
    Say "clone VieNeu-TTS → $d…"
    git clone $RepoUrl $d | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "git clone lỗi." }
  }

  $old = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $wasRunning = $old -and "$($old.State)" -eq "Running"
  $updated = $false
  Stop-Server $d    # .venv đang bị python giữ thì uv sync không ghi được.
  Push-Location $d
  try {
    Remove-Item Env:VIRTUAL_ENV -ErrorAction SilentlyContinue
    try { Install-Env $uv $d $Device }
    catch {
      if ($want -ne "auto" -or $Device -ne "gpu") { throw }
      Say "⚠️ $($_.Exception.Message)"
      Say "⚠️ chuyển sang chạy bằng CPU. Sửa xong lỗi GPU thì chạy lại: setup -Device auto"
      $script:Device = "cpu"
      Install-Env $uv $d $Device
    }
    $updated = $true
  } finally {
    Pop-Location
    if (-not $updated -and $wasRunning) {
      Say "⚠️ cập nhật lỗi — bật lại máy chủ với cấu hình cũ."
      Start-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    }
  }

  if (-not $ListenHost) { $script:ListenHost = Get-TailscaleIp }
  if (-not $ListenHost) { $script:ListenHost = "0.0.0.0"; Say "⚠️ không thấy Tailscale — nghe mọi địa chỉ (0.0.0.0). API không có khoá: chặn cổng $Port bằng tường lửa / router." }

  if (Test-Admin) {
    $rule = "$RulePrefix $Port"
    if (-not (Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -DisplayName $rule -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow | Out-Null
      Say "mở tường lửa cổng $Port."
    }
    Remove-FirewallRules $rule    # đổi cổng thì đóng cổng cũ.
  } else {
    Say "⚠️ không chạy bằng Administrator — chưa mở tường lửa cổng $Port. Mở PowerShell 'Run as Administrator' rồi chạy setup lần nữa nếu worker không với tới."
  }

  $ps = (Get-Command powershell.exe).Source
  $runArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`" run -Dir `"$d`" -ListenHost $ListenHost -Port $Port -Workers $Workers -QueueMax $QueueMax -QueueTimeout $QueueTimeout -Device $Device"
  $action = New-ScheduledTaskAction -Execute $ps -WorkingDirectory $d -Argument $runArgs
  # Priority 4 = mức thường; mặc định của Task Scheduler là 7 (dưới thường) làm TTS chậm khi máy bận.
  $settings = New-ScheduledTaskSettingsSet -Priority 4 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
  # Tên tài khoản THẬT của phiên (MÁY\tên): $env:USERDOMAIN có máy là "WORKGROUP" → Windows không tra được tài khoản (0x80070534).
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  if ($AtStartup) {
    $trigger = New-ScheduledTaskTrigger -AtStartup
    # S4U: chạy khi bật máy, không cần đăng nhập, không lưu mật khẩu.
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
  } else {
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  }
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  Say "đã tạo tác vụ $TaskName ($(if ($AtStartup) { 'chạy khi bật máy' } else { 'chạy khi đăng nhập' })) và chạy nền."

  $h = if ($ListenHost -eq "0.0.0.0") { "127.0.0.1" } else { $ListenHost }
  Say "đợi http://${h}:$Port/health (lần đầu tải model — có thể vài phút)…"
  $ok = $false
  for ($i = 0; $i -lt 120; $i++) {
    try { Invoke-RestMethod -Uri "http://${h}:$Port/health" -TimeoutSec 5 | Out-Null; $ok = $true; break } catch { Start-Sleep -Seconds 5 }
  }
  if ($ok) { Say "✅ VieNeu API chạy nền tại http://${ListenHost}:$Port ($Device, workers $Workers)" }
  else { Say "⚠️ sau 10 phút /health chưa trả lời — xem log: vieneu-tts.ps1 logs" }
  Show-Status $d
  Write-Host ""
  Say "Worker dùng máy này: TTS_URL=http://${ListenHost}:$Port"
  Say "Thử (PowerShell): Invoke-RestMethod -Method Post -Uri http://${h}:$Port/tts -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes('{""text"":""Thử."",""voice"":""Ngọc Huyền""}')) -OutFile thu.wav"
}

$D = Resolve-Dir
switch ($Action) {
  "setup" { Setup $D }
  "run" { Run-Loop $D }
  "start" {
    if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) { throw "Chưa có tác vụ $TaskName — chạy setup trước." }
    Start-ScheduledTask -TaskName $TaskName; Start-Sleep -Seconds 10; Show-Status $D
  }
  "stop" { Stop-Server $D; Say "đã dừng." }
  "restart" { Stop-Server $D; Start-Sleep -Seconds 2; Start-ScheduledTask -TaskName $TaskName; Start-Sleep -Seconds 10; Show-Status $D }
  "status" { Show-Status $D }
  "logs" {
    $log = Join-Path $D "logs\api.log"
    New-Item -ItemType Directory -Force -Path (Split-Path $log) | Out-Null
    if (-not (Test-Path $log)) { New-Item -ItemType File $log | Out-Null }
    Get-Content $log -Tail 50 -Wait -Encoding UTF8
  }
  "uninstall" {
    Stop-Server $D
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Remove-FirewallRules ""
    Say "đã xoá tác vụ $TaskName (giữ $D)."
  }
}
