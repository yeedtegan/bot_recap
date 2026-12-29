<#
  Máy tải video gốc (fetch-server) trên Windows — cài đặt + chạy NỀN (Task Scheduler, tự chạy lại khi lỗi / khi đăng nhập).

  Chạy trong thư mục repo bot_recap (PowerShell; lệnh setup nên mở "Run as Administrator" để mở tường lửa):
    powershell -ExecutionPolicy Bypass -File scripts\windows\fetch-server.ps1 setup [-Token <bí mật>] [-ListenHost <ip>] [-Port 8795]
                                                [-Concurrency 1] [-CookiesBrowser firefox] [-CookiesFile C:\đường\cookies.txt] [-AtStartup]
                                                [-TailscaleAuthKey tskey-auth-…] [-TailscaleHostname fetch-win1]
    ... fetch-server.ps1 start | stop | restart | status | logs | uninstall

  setup:
    0. Tailscale: cài (winget) nếu thiếu; có auth key (-TailscaleAuthKey, hoặc biến môi trường TS_AUTHKEY — đỡ lộ key trong lịch
       sử lệnh) và máy chưa vào mạng Tailscale → `tailscale up --authkey … --unattended` (chạy cả khi đăng xuất Windows). Đã vào
       mạng thì bỏ qua (muốn đổi tài khoản / tên máy: thêm -TailscaleReauth). Tạo key: https://login.tailscale.com/admin/settings/keys
    1. Cài (winget) nếu thiếu: Node.js LTS, yt-dlp, ffmpeg.
    2. npm ci.
    3. Ghi vào .env (giữ các dòng khác): FETCH_SERVER_TOKEN (không đưa → giữ cái cũ / tự tạo), FETCH_SERVER_HOST (mặc định IP
       Tailscale), FETCH_SERVER_PORT, FETCH_SERVER_CONCURRENCY, FETCH_SERVER_COOKIES_BROWSER / FETCH_SERVER_COOKIES.
    4. Mở cổng tường lửa (cần Administrator).
    5. Tạo tác vụ "RecapFetchServer": chạy ẩn khi người dùng ĐĂNG NHẬP (mặc định — đọc được cookie trình duyệt), hoặc khi BẬT MÁY
       (-AtStartup: không cần đăng nhập, nhưng không đọc được cookie Chrome/Edge — dùng -CookiesFile hoặc Firefox). Rồi chạy luôn.
  Log: storage\fetch-server-logs\fetch-server.log (quá 10 MB → đổi thành .1).

  Cookie trên Windows: Chrome / Edge từ bản 127 mã hoá cookie kiểu mới (App-Bound) — yt-dlp thường KHÔNG đọc được
  (--cookies-from-browser chrome lỗi "Failed to decrypt with DPAPI"). Dùng Firefox hoặc file cookies.txt (-CookiesFile).
  Nhiều tài khoản YouTube: mỗi tài khoản 1 PROFILE Firefox (firefox.exe -P → Create Profile, mở profile đó đăng nhập YouTube).
  Mặc định (không -CookiesBrowser / -CookiesFile) máy tải dùng MỌI profile Firefox, profile mặc định trước: tài khoản bị YouTube
  chặn / giới hạn tốc độ → tự chuyển profile kế (nghỉ 60 phút). Chọn profile theo tên: -CookiesBrowser "firefox:default-release,firefox:phu";
  mọi profile: -CookiesBrowser "firefox:*". Thêm profile mới → restart để máy tải đọc lại.
#>
param(
  [Parameter(Position = 0)]
  [ValidateSet("setup", "start", "stop", "restart", "status", "logs", "uninstall", "run")]
  [string]$Action = "status",
  [string]$Token = "",
  [string]$ListenHost = "",
  [int]$Port = 0,
  [int]$Concurrency = 0,
  [string]$CookiesBrowser = "",
  [string]$CookiesFile = "",
  [switch]$AtStartup,
  [string]$TailscaleAuthKey = "",
  [string]$TailscaleHostname = "",
  [switch]$TailscaleReauth
)

$ErrorActionPreference = "Stop"
$TaskName = "RecapFetchServer"
$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$LogDir = Join-Path $Repo "storage\fetch-server-logs"
$LogFile = Join-Path $LogDir "fetch-server.log"
$EnvFile = Join-Path $Repo ".env"

function Say($msg) { Write-Host "[fetch-server] $msg" }

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# PATH mới sau khi winget cài (không cần mở lại cửa sổ).
function Update-PathFromRegistry {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = "$machine;$user"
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

# Đọc / ghi .env: giữ nguyên các dòng khác, thay hoặc thêm KEY=VALUE. UTF-8 không BOM.
function Read-EnvLines {
  # Dấu phẩy: trả nguyên List (PowerShell không trải mảng ra) — Set-EnvValue sửa tại chỗ.
  $list = New-Object System.Collections.Generic.List[string]
  if (Test-Path $EnvFile) { foreach ($l in @(Get-Content $EnvFile -Encoding UTF8)) { $list.Add([string]$l) } }
  return , $list
}
function Get-EnvValue($lines, $key) {
  foreach ($l in $lines) { if ($l -match "^\s*$key\s*=\s*(.*)$") { return $Matches[1].Trim().Trim('"') } }
  return ""
}
function Set-EnvValue($lines, $key, $value) {
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match "^\s*#?\s*$key\s*=") { $lines[$i] = "$key=$value"; return }
  }
  $lines.Add("$key=$value")
}
function Remove-EnvValue($lines, $key) {
  for ($i = $lines.Count - 1; $i -ge 0; $i--) { if ($lines[$i] -match "^\s*$key\s*=") { $lines.RemoveAt($i) } }
}
function Save-EnvLines($lines) {
  [IO.File]::WriteAllText($EnvFile, (($lines -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding $false))
}

function New-Token {
  $bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return -join ($bytes | ForEach-Object { $_.ToString("x2") })
}

function Get-TailscaleExe {
  $c = Get-Command tailscale -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  $p = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
  if (Test-Path $p) { return $p }
  return ""
}

function Get-TailscaleIp {
  $ts = Get-TailscaleExe
  if (-not $ts) { return "" }
  try { return ([string]((& $ts ip -4 2>$null) | Select-Object -First 1)).Trim() } catch { return "" }
}

# Trạng thái backend: Running = đã vào mạng; NeedsLogin / Stopped / NoState…
function Get-TailscaleState {
  $ts = Get-TailscaleExe
  if (-not $ts) { return "" }
  try { return [string]((& $ts status --json 2>$null | Out-String | ConvertFrom-Json).BackendState) } catch { return "" }
}

function Ensure-Tailscale {
  $key = $TailscaleAuthKey
  if (-not $key -and $env:TS_AUTHKEY) { $key = $env:TS_AUTHKEY }
  if (-not (Get-TailscaleExe)) {
    if (-not $key) { Say "⚠️ chưa cài Tailscale và không có auth key — bỏ qua (thêm -TailscaleAuthKey để cài + kết nối)."; return }
    if (-not (Has-Cmd "winget")) { throw "Thiếu Tailscale và không có winget — cài Tailscale thủ công (https://tailscale.com/download/windows)." }
    Say "cài Tailscale (winget Tailscale.Tailscale)…"
    winget install --id Tailscale.Tailscale -e --accept-source-agreements --accept-package-agreements --silent | Out-Host
    Update-PathFromRegistry
    if (-not (Get-TailscaleExe)) { throw "Đã cài Tailscale nhưng chưa thấy tailscale.exe — mở PowerShell mới rồi chạy lại setup." }
  }
  $ts = Get-TailscaleExe
  # Dịch vụ Tailscale vừa cài cần vài giây mới nhận lệnh.
  for ($i = 0; $i -lt 15 -and -not (Get-TailscaleState); $i++) { Start-Sleep -Seconds 2 }
  $state = Get-TailscaleState
  if ($state -eq "Running" -and -not $TailscaleReauth) {
    Say "Tailscale: đã vào mạng ($(Get-TailscaleIp))$(if ($key) { ' — bỏ qua auth key (đổi tài khoản / tên: -TailscaleReauth)' })."
    return
  }
  if (-not $key) { Say "⚠️ Tailscale chưa vào mạng ($state) và không có auth key — đăng nhập tay: tailscale up"; return }
  if ($key -notmatch "^tskey-") { throw "Auth key Tailscale phải bắt đầu bằng tskey- (tạo ở https://login.tailscale.com/admin/settings/keys)." }
  $name = if ($TailscaleHostname) { $TailscaleHostname } else { "fetch-" + $env:COMPUTERNAME.ToLower() }
  $upArgs = @("up", "--authkey=$key", "--hostname=$name", "--unattended", "--accept-routes=false")
  if ($TailscaleReauth) { $upArgs += "--force-reauth"; $upArgs += "--reset" }
  Say "Tailscale: kết nối bằng auth key (tên máy $name)…"
  & $ts @upArgs | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "tailscale up lỗi (mã $LASTEXITCODE) — key hết hạn / đã dùng (key 1 lần)? Tạo key mới rồi chạy lại." }
  for ($i = 0; $i -lt 15 -and -not (Get-TailscaleIp); $i++) { Start-Sleep -Seconds 2 }
  $ip = Get-TailscaleIp
  if (-not $ip) { throw "Tailscale đã chạy nhưng chưa có IP — xem: tailscale status" }
  Say "Tailscale: đã vào mạng — $name $ip."
}

# Tiến trình node đang chạy scripts\fetch-server.ts của repo này.
function Get-ServerProcs {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*fetch-server.ts*" }
}

# Dừng tiến trình + mọi tiến trình con (node → yt-dlp → ffmpeg).
function Stop-Tree($procId) {
  foreach ($c in @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $procId")) { Stop-Tree $c.ProcessId }
  Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
}

function Stop-Server {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($t) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
  # Dừng cả vòng chạy lại (powershell run) lẫn node + yt-dlp / ffmpeg con.
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*fetch-server.ps1*" -and $_.CommandLine -like "* run*" -and $_.ProcessId -ne $PID } |
    ForEach-Object { Stop-Tree $_.ProcessId }
  foreach ($p in @(Get-ServerProcs)) { Stop-Tree $p.ProcessId }
}

function Show-Status {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($t) { Say "tác vụ $TaskName`: $($t.State)" } else { Say "chưa có tác vụ $TaskName (chạy setup)." }
  $procs = @(Get-ServerProcs)
  if ($procs.Count) { Say "đang chạy: node pid $($procs.ProcessId -join ', ')" } else { Say "không có tiến trình fetch-server nào." }
  $lines = Read-EnvLines
  $h = Get-EnvValue $lines "FETCH_SERVER_HOST"; if (-not $h) { $h = "127.0.0.1" }
  if ($h -eq "0.0.0.0") { $h = "127.0.0.1" }
  $p = Get-EnvValue $lines "FETCH_SERVER_PORT"; if (-not $p) { $p = "8795" }
  try {
    $r = Invoke-RestMethod -Uri "http://${h}:$p/health" -TimeoutSec 5
    Say "health http://${h}:$p/health → $($r | ConvertTo-Json -Compress)"
  } catch { Say "health http://${h}:$p/health → không trả lời ($($_.Exception.Message))" }
  if (Test-Path $LogFile) { Say "log: $LogFile"; Get-Content $LogFile -Tail 15 -Encoding UTF8 }
}

# Vòng chạy (Task Scheduler gọi "run"): chạy server, chết thì 10 giây sau chạy lại; log nối vào file.
function Run-Loop {
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
  Set-Location $Repo
  # Chạy qua 1 file .cmd (đường dẫn truyền bằng biến môi trường) để log giữ nguyên UTF-8 của node — PowerShell 5 đổi mã khi chuyển hướng.
  $env:FS_NODE = (Get-Command node).Source
  $env:FS_TSX = Join-Path $Repo "node_modules\tsx\dist\cli.mjs"
  $env:FS_LOG = $LogFile
  $runCmd = Join-Path $LogDir "run-fetch-server.cmd"
  [IO.File]::WriteAllText($runCmd, "@echo off`r`n`"%FS_NODE%`" `"%FS_TSX%`" scripts\fetch-server.ts >> `"%FS_LOG%`" 2>&1`r`nexit /b %ERRORLEVEL%`r`n", (New-Object Text.ASCIIEncoding))
  while ($true) {
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 10MB) { Move-Item -Force $LogFile "$LogFile.1" }
    Add-Content -Path $LogFile -Encoding UTF8 -Value "===== $(Get-Date -Format s) khởi động fetch-server ====="
    & cmd.exe /d /c $runCmd
    Add-Content -Path $LogFile -Encoding UTF8 -Value "===== $(Get-Date -Format s) fetch-server thoát (mã $LASTEXITCODE) — chạy lại sau 10 giây ====="
    Start-Sleep -Seconds 10
  }
}

function Setup {
  Set-Location $Repo
  if (-not (Test-Path (Join-Path $Repo "package.json"))) { throw "Không thấy package.json ở $Repo — chạy script trong repo bot_recap." }
  Ensure-Tailscale
  Ensure-Tool "node" "OpenJS.NodeJS.LTS" "Node.js"
  Ensure-Tool "yt-dlp" "yt-dlp.yt-dlp" "yt-dlp"
  Ensure-Tool "ffmpeg" "Gyan.FFmpeg" "ffmpeg"
  Say "npm ci…"
  npm ci --no-audit --no-fund | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "npm ci lỗi." }
  if (-not (Test-Path (Join-Path $Repo "node_modules\tsx\dist\cli.mjs"))) { throw "Thiếu node_modules\tsx sau npm ci." }

  $lines = Read-EnvLines
  if (-not $Token) { $Token = Get-EnvValue $lines "FETCH_SERVER_TOKEN" }
  $newToken = $false
  if (-not $Token) { $Token = New-Token; $newToken = $true }
  if ($Token.Length -lt 16) { throw "Token phải ≥ 16 ký tự." }
  # Ưu tiên IP Tailscale hiện tại (vào lại mạng có thể đổi IP), rồi giá trị cũ trong .env.
  if (-not $ListenHost) { $ListenHost = Get-TailscaleIp }
  if (-not $ListenHost) { $ListenHost = Get-EnvValue $lines "FETCH_SERVER_HOST" }
  if (-not $ListenHost) { $ListenHost = "0.0.0.0"; Say "⚠️ không thấy Tailscale — nghe mọi địa chỉ (0.0.0.0). Nên cài Tailscale và đặt -ListenHost <ip tailscale>." }
  if (-not $Port) { $p = Get-EnvValue $lines "FETCH_SERVER_PORT"; $Port = if ($p) { [int]$p } else { 8795 } }
  Set-EnvValue $lines "FETCH_SERVER_TOKEN" $Token
  Set-EnvValue $lines "FETCH_SERVER_HOST" $ListenHost
  Set-EnvValue $lines "FETCH_SERVER_PORT" $Port
  if ($Concurrency -gt 0) { Set-EnvValue $lines "FETCH_SERVER_CONCURRENCY" $Concurrency }
  if ($CookiesBrowser) {
    if ($CookiesBrowser -match "^(chrome|edge|brave|chromium)") {
      Say "⚠️ $CookiesBrowser trên Windows thường mã hoá cookie kiểu App-Bound → yt-dlp không đọc được. Nên dùng firefox hoặc -CookiesFile."
    }
    Set-EnvValue $lines "FETCH_SERVER_COOKIES_BROWSER" $CookiesBrowser
  }
  if ($CookiesFile) {
    if (-not (Test-Path $CookiesFile)) { throw "Không thấy file cookies $CookiesFile" }
    Set-EnvValue $lines "FETCH_SERVER_COOKIES" (Resolve-Path $CookiesFile).Path
    if (-not $CookiesBrowser) { Remove-EnvValue $lines "FETCH_SERVER_COOKIES_BROWSER" }
  }
  Save-EnvLines $lines
  Say ".env: FETCH_SERVER_HOST=$ListenHost FETCH_SERVER_PORT=$Port$(if ($newToken) { ' (token MỚI tạo)' })"

  if (Test-Admin) {
    $rule = "Recap fetch-server $Port"
    if (-not (Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -DisplayName $rule -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow | Out-Null
      Say "mở tường lửa cổng $Port."
    }
  } else {
    Say "⚠️ không chạy bằng Administrator — chưa mở tường lửa cổng $Port. Mở lại PowerShell 'Run as Administrator' rồi chạy setup lần nữa nếu worker không với tới."
  }

  Stop-Server
  $ps = (Get-Command powershell.exe).Source
  $action = New-ScheduledTaskAction -Execute $ps -WorkingDirectory $Repo `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`" run"
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
  # Tên tài khoản THẬT của phiên (MÁY\tên): $env:USERDOMAIN có máy là "WORKGROUP" → Windows không tra được tài khoản (0x80070534).
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  if ($AtStartup) {
    if (-not (Test-Admin)) { throw "-AtStartup cần chạy bằng Administrator." }
    $trigger = New-ScheduledTaskTrigger -AtStartup
    # S4U: chạy khi bật máy, không cần đăng nhập, không lưu mật khẩu (không đọc được cookie Chrome/Edge).
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
  } else {
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  }
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  Say "đã tạo tác vụ $TaskName ($(if ($AtStartup) { 'chạy khi bật máy' } else { 'chạy khi đăng nhập' })) và chạy nền."
  Start-Sleep -Seconds 8
  Show-Status
  Write-Host ""
  Say "Khai máy này ở bot điều phối (fetch-servers.json):"
  $name = $env:COMPUTERNAME.ToLower()
  Write-Host "  { `"name`": `"$name`", `"url`": `"http://${ListenHost}:$Port`", `"token`": `"$Token`", `"sites`": [`"youtube`"] }"
}

switch ($Action) {
  "setup" { Setup }
  "run" { Run-Loop }
  "start" {
    if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) { throw "Chưa có tác vụ $TaskName — chạy setup trước." }
    Start-ScheduledTask -TaskName $TaskName; Start-Sleep -Seconds 5; Show-Status
  }
  "stop" { Stop-Server; Say "đã dừng." }
  "restart" { Stop-Server; Start-Sleep -Seconds 2; Start-ScheduledTask -TaskName $TaskName; Start-Sleep -Seconds 5; Show-Status }
  "status" { Show-Status }
  "logs" { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null; if (-not (Test-Path $LogFile)) { New-Item -ItemType File $LogFile | Out-Null }; Get-Content $LogFile -Tail 50 -Wait -Encoding UTF8 }
  "uninstall" {
    Stop-Server
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Say "đã xoá tác vụ $TaskName (giữ .env, video trong storage\fetch-server)."
  }
}
