<#
  recap-worker trên Windows — chạy trong Ubuntu (WSL2) bằng pm2, giống trên VPS Ubuntu (skill recap cần bash, tesseract,
  ffmpeg… của Linux). Windows chỉ bật WSL, cài Ubuntu và giữ WSL chạy nền bằng Task Scheduler.

  Chạy trong thư mục repo bot_recap, PowerShell "Run as Administrator":
    powershell -ExecutionPolicy Bypass -File scripts\windows\recap-worker-wsl.ps1 setup -CoordinatorUrl http://100.64.236.123:8791 `
        [-DistToken <bí mật>] [-WorkerId win-recap] [-Lanes 2] [-Kinds recap|short|all] [-TtsUrls http://…:8000,http://…:8000]
        [-Distro RecapWorker] [-InstallDir F:\wsl\RecapWorker] [-MemoryGB 16]
    ... recap-worker-wsl.ps1 update | start | stop | restart | status | logs | shell | uninstall

  setup:
    1. Bật WSL (tính năng Microsoft-Windows-Subsystem-Linux + VirtualMachinePlatform). Lần đầu Windows cần KHỞI ĐỘNG LẠI → script dừng, khởi động lại rồi chạy lại setup.
    2. %USERPROFILE%\.wslconfig: networkingMode=mirrored (WSL dùng chung mạng Windows → với tới Tailscale, TTS trên chính máy này),
       dnsTunneling, vmIdleTimeout=-1 (không tự tắt), memory=<MemoryGB>.
    3. Cài Ubuntu 24.04 tên <Distro> vào <InstallDir> (mặc định ổ có nhiều chỗ trống nhất, không phải C:) — chạy bằng root.
    4. Trong WSL (scripts/windows/wsl-worker.sh setup): Node 22, pm2, claude CLI, clone repo từ repo Windows này (không cần đăng
       nhập GitHub trong WSL), deploy/setup-vps.sh, ghi ~/bot_recap/.env, pm2 start recap-worker-win.
    5. Tác vụ "RecapWorkerWSL": khi ĐĂNG NHẬP Windows mở WSL, pm2 resurrect, giữ WSL sống (WSL không chạy được trong tác vụ
       "khi bật máy" không đăng nhập — máy cần tự đăng nhập, như máy tải RecapFetchServer).
  DIST_TOKEN: -DistToken hoặc biến môi trường DIST_TOKEN (đỡ lộ trong lịch sử lệnh); setup lại không đưa → giữ token cũ trong WSL.
  update: git pull repo Windows → WSL kéo code từ đó → npm ci → restart worker (worker làm nốt phim đang làm).
#>
param(
  [Parameter(Position = 0)]
  [ValidateSet("setup", "update", "start", "stop", "restart", "status", "logs", "shell", "uninstall", "run")]
  [string]$Action = "status",
  [string]$CoordinatorUrl = "",
  [string]$DistToken = "",
  [string]$WorkerId = "",
  [int]$Lanes = 2,
  [ValidateSet("recap", "short", "all")]
  [string]$Kinds = "recap",
  [string]$TtsUrls = "",
  [string]$Distro = "RecapWorker",
  [string]$InstallDir = "",
  [int]$MemoryGB = 16
)

$ErrorActionPreference = "Stop"
$TaskName = "RecapWorkerWSL"
$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$LogDir = Join-Path $Repo "storage\recap-worker-wsl-logs"
$LogFile = Join-Path $LogDir "keepalive.log"
# wsl.exe in UTF-16 mặc định → WSL_UTF8=1 để đọc được danh sách distro.
$env:WSL_UTF8 = "1"
# Output tiến trình Linux (UTF-8) đọc đúng tiếng Việt.
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false

function Say($msg) { Write-Host "[recap-worker-wsl] $msg" }

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# F:\bot_recap → /mnt/f/bot_recap
function To-WslPath($p) {
  $full = (Resolve-Path $p).Path
  return "/mnt/" + $full.Substring(0, 1).ToLower() + ($full.Substring(2) -replace "\\", "/")
}
$RepoWsl = To-WslPath $Repo
# Chạy wsl-worker.sh trong distro: chép ra /tmp (bỏ \r — repo Windows có thể checkout CRLF) rồi chạy file, KHÔNG đọc qua stdin
# (apt / npm đọc stdin sẽ nuốt mất phần còn lại của script).
$Inner = "tr -d '\r' < '$RepoWsl/scripts/windows/wsl-worker.sh' > /tmp/wsl-worker.sh && bash /tmp/wsl-worker.sh"

function Get-Distros {
  $out = & wsl.exe --list --quiet 2>$null
  if ($LASTEXITCODE -ne 0) { return @() }
  return @($out | ForEach-Object { ($_ -replace "`0", "").Trim() } | Where-Object { $_ })
}
function Has-Distro { return (Get-Distros) -contains $Distro }

# Chạy lệnh bash (root) trong distro, in ra màn hình; trả mã thoát.
function Invoke-Wsl([string]$cmd) {
  & wsl.exe -d $Distro -u root -- bash -lc $cmd | Out-Host
  return $LASTEXITCODE
}

function Test-WslFeatures {
  foreach ($f in "Microsoft-Windows-Subsystem-Linux", "VirtualMachinePlatform") {
    if ((Get-WindowsOptionalFeature -Online -FeatureName $f).State -ne "Enabled") { return $false }
  }
  return $true
}

# Sửa / thêm key trong 1 mục của file ini (.wslconfig), giữ các dòng khác.
function Set-IniValue([string]$file, [string]$section, [string]$key, [string]$value) {
  $lines = New-Object System.Collections.Generic.List[string]
  if (Test-Path $file) { foreach ($l in @(Get-Content $file -Encoding UTF8)) { $lines.Add([string]$l) } }
  $start = -1
  for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i].Trim() -ieq "[$section]") { $start = $i; break } }
  if ($start -lt 0) { $lines.Add("[$section]"); $lines.Add("$key=$value") }
  else {
    $end = $lines.Count
    for ($i = $start + 1; $i -lt $lines.Count; $i++) { if ($lines[$i].Trim().StartsWith("[")) { $end = $i; break } }
    $done = $false
    for ($i = $start + 1; $i -lt $end; $i++) { if ($lines[$i] -match "^\s*$key\s*=") { $lines[$i] = "$key=$value"; $done = $true; break } }
    if (-not $done) { $lines.Insert($end, "$key=$value") }
  }
  [IO.File]::WriteAllText($file, (($lines -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding $false))
}

function Default-InstallDir {
  $best = Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -ne $null -and $_.Name -ne "C" } | Sort-Object Free -Descending | Select-Object -First 1
  if ($best -and $best.Free -gt 50GB) { return "$($best.Name):\wsl\$Distro" }
  return (Join-Path $env:LOCALAPPDATA "wsl\$Distro")
}

function Stop-Keepalive {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*recap-worker-wsl.ps1*" -and $_.CommandLine -like "* run*" -and $_.ProcessId -ne $PID } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Register-Keepalive {
  $ps = (Get-Command powershell.exe).Source
  $action = New-ScheduledTaskAction -Execute $ps -WorkingDirectory $Repo `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`" run -Distro $Distro"
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
  # Tên tài khoản THẬT của phiên (MÁY\tên) — $env:USERDOMAIN có máy là "WORKGROUP" (lỗi 0x80070534).
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  Say "tác vụ $TaskName (chạy khi $user đăng nhập)."
}

function Setup {
  if (-not (Test-Admin)) { throw "Cần PowerShell 'Run as Administrator' (bật WSL, tạo tác vụ)." }
  if (-not (Test-Path (Join-Path $Repo "scripts\windows\wsl-worker.sh"))) { throw "Không thấy scripts\windows\wsl-worker.sh trong $Repo — git pull rồi chạy lại." }

  # 1. WSL
  if (-not (Test-WslFeatures)) {
    # Bật thẳng 2 tính năng (DISM) — `wsl --install` lỗi "The file cannot be accessed by the system" khi chạy qua SSH.
    foreach ($f in "Microsoft-Windows-Subsystem-Linux", "VirtualMachinePlatform") {
      if ((Get-WindowsOptionalFeature -Online -FeatureName $f).State -ne "Enabled") {
        Say "bật tính năng Windows $f…"
        Enable-WindowsOptionalFeature -Online -FeatureName $f -All -NoRestart | Out-Null
      }
    }
    Say "⚠️ ĐÃ BẬT WSL — KHỞI ĐỘNG LẠI WINDOWS rồi chạy lại đúng lệnh setup này."
    Say "   (máy tải RecapFetchServer và TTS RecapVieneuTts tự chạy lại sau khi đăng nhập)"
    exit 3
  }
  Say "cập nhật WSL (wsl --update)…"
  & wsl.exe --update | Out-Host

  # 2. .wslconfig
  $cfg = Join-Path $env:USERPROFILE ".wslconfig"
  Set-IniValue $cfg "wsl2" "networkingMode" "mirrored"
  Set-IniValue $cfg "wsl2" "dnsTunneling" "true"
  Set-IniValue $cfg "wsl2" "vmIdleTimeout" "-1"
  Set-IniValue $cfg "wsl2" "memory" "${MemoryGB}GB"
  # Mirrored: WSL gọi được IP của chính máy Windows (TTS nghe trên IP Tailscale của máy này).
  Set-IniValue $cfg "experimental" "hostAddressLoopback" "true"
  Say ".wslconfig: mirrored, dnsTunneling, vmIdleTimeout=-1, memory=${MemoryGB}GB ($cfg)"

  # 3. Ubuntu
  if (-not (Has-Distro)) {
    if (-not $InstallDir) { $InstallDir = Default-InstallDir }
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    Say "cài Ubuntu 24.04 tên $Distro vào $InstallDir…"
    & wsl.exe --install Ubuntu-24.04 --name $Distro --location $InstallDir --no-launch | Out-Host
    if (-not (Has-Distro)) { throw "Cài Ubuntu lỗi (wsl --install Ubuntu-24.04 --name $Distro --location $InstallDir). Xem: wsl --version (cần WSL ≥ 2.4)." }
  } else { Say "Ubuntu ${Distro}: có sẵn." }
  # root mặc định, không nối PATH Windows (tránh node.exe / claude.exe của Windows lẫn vào WSL).
  $wslConf = "[boot]`nsystemd=true`n[user]`ndefault=root`n[interop]`nenabled=true`nappendWindowsPath=false`n"
  $wslConf | & wsl.exe -d $Distro -u root -- bash -c "tr -d '\r' > /etc/wsl.conf"
  & wsl.exe --terminate $Distro | Out-Null
  & wsl.exe --shutdown | Out-Null   # áp .wslconfig mới
  Start-Sleep -Seconds 3

  # 4. Worker trong WSL
  if (-not $DistToken) { $DistToken = $env:DIST_TOKEN }
  if (-not $DistToken) {
    $DistToken = ((& wsl.exe -d $Distro -u root -- bash -c "grep -E '^DIST_TOKEN=' ~/bot_recap/.env 2>/dev/null | cut -d= -f2-") -join "").Trim()
  }
  if (-not $CoordinatorUrl) {
    $CoordinatorUrl = ((& wsl.exe -d $Distro -u root -- bash -c "grep -E '^DIST_COORDINATOR_URL=' ~/bot_recap/.env 2>/dev/null | cut -d= -f2-") -join "").Trim()
  }
  if (-not $CoordinatorUrl) { throw "Thiếu -CoordinatorUrl (vd http://100.64.236.123:8791)." }
  if (-not $DistToken -or $DistToken.Length -lt 16) { throw "Thiếu DIST_TOKEN (-DistToken hoặc biến môi trường DIST_TOKEN, ≥ 16 ký tự)." }
  if (-not $WorkerId) { $WorkerId = "win-" + $env:COMPUTERNAME.ToLower() }
  if (-not $TtsUrls) {
    # TTS GPU trên chính máy này (nếu có) trước, rồi máy chủ TTS VPS.
    $own = ""
    $t = Get-ScheduledTask -TaskName "RecapVieneuTts" -ErrorAction SilentlyContinue
    if ($t -and ($t.Actions.Arguments -match "-ListenHost\s+(\S+)")) { $own = "http://$($Matches[1]):8000" }
    $TtsUrls = (@($own, "http://207.148.72.198:8000") | Where-Object { $_ }) -join ","
  }
  $env:RW_COORD = $CoordinatorUrl; $env:RW_ID = $WorkerId; $env:RW_LANES = "$Lanes"; $env:RW_KINDS = $Kinds; $env:RW_TTS = $TtsUrls
  $env:DIST_TOKEN = $DistToken
  $env:WSLENV = "RW_COORD/u:RW_ID/u:RW_LANES/u:RW_KINDS/u:RW_TTS/u:DIST_TOKEN/u"
  Say "cài worker trong WSL ($WorkerId, $Lanes luồng, loại việc $Kinds, TTS $TtsUrls) — 5–15 phút…"
  $code = Invoke-Wsl "$Inner setup '$RepoWsl'"
  Remove-Item Env:DIST_TOKEN, Env:WSLENV -ErrorAction SilentlyContinue
  if ($code -ne 0) { throw "Cài worker trong WSL lỗi (mã $code) — xem log ở trên." }

  # 5. Giữ WSL chạy nền
  Stop-Keepalive
  Register-Keepalive
  Start-ScheduledTask -TaskName $TaskName
  Say "✅ xong. Xem: recap-worker-wsl.ps1 status | logs"
}

# Tác vụ gọi "run": giữ 1 phiên WSL mở (pm2 resurrect + sleep infinity); thoát thì 10 giây sau mở lại.
function Run-Loop {
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
  while ($true) {
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 5MB) { Move-Item -Force $LogFile "$LogFile.1" }
    Add-Content -Path $LogFile -Encoding UTF8 -Value "===== $(Get-Date -Format s) mở WSL $Distro ====="
    # PowerShell 5 ghi file bằng *>> là UTF-16 → ghi từng dòng UTF-8.
    & wsl.exe -d $Distro -u root -- bash -lc "$Inner keepalive '$RepoWsl'" 2>&1 | ForEach-Object { Add-Content -Path $LogFile -Encoding UTF8 -Value "$_" }
    Add-Content -Path $LogFile -Encoding UTF8 -Value "===== $(Get-Date -Format s) WSL thoát (mã $LASTEXITCODE) — mở lại sau 10 giây ====="
    Start-Sleep -Seconds 10
  }
}

function Need-Distro { if (-not (Has-Distro)) { throw "Chưa có Ubuntu $Distro — chạy setup trước." } }

switch ($Action) {
  "setup" { Setup }
  "run" { Run-Loop }
  "update" {
    Need-Distro
    Say "git pull repo Windows ($Repo)…"
    & git -C $Repo pull --ff-only | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "git pull lỗi." }
    exit (Invoke-Wsl "$Inner update '$RepoWsl'")
  }
  "start" { Need-Distro; Start-ScheduledTask -TaskName $TaskName; Start-Sleep -Seconds 10; exit (Invoke-Wsl "$Inner status '$RepoWsl'") }
  "stop" { Need-Distro; Invoke-Wsl "$Inner stop '$RepoWsl'" | Out-Null; Stop-Keepalive; Say "đã dừng (WSL vẫn mở; tắt hẳn: wsl --terminate $Distro)." }
  "restart" { Need-Distro; exit (Invoke-Wsl "pm2 restart recap-worker-win && sleep 5 && $Inner status '$RepoWsl'") }
  "status" {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($t) { Say "tác vụ $TaskName`: $($t.State)" } else { Say "chưa có tác vụ $TaskName." }
    Need-Distro; exit (Invoke-Wsl "$Inner status '$RepoWsl'")
  }
  "logs" { Need-Distro; & wsl.exe -d $Distro -u root -- bash -lc "pm2 logs recap-worker-win --lines 50" }
  "shell" { Need-Distro; & wsl.exe -d $Distro -u root --cd /root/bot_recap }
  "uninstall" {
    if (Has-Distro) { Invoke-Wsl "pm2 delete recap-worker-win; pm2 save" | Out-Null }
    Stop-Keepalive
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Say "đã dừng worker và xoá tác vụ $TaskName. Ubuntu $Distro giữ nguyên — xoá hẳn: wsl --unregister $Distro"
  }
}
