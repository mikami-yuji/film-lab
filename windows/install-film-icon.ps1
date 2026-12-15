# .film 拡張子に専用アイコン (film-file.ico) をユーザー単位 (HKCU) で登録するスクリプト
# 管理者権限不要。PWA 等の UserChoice 関連付けは破壊せずにアイコンのみを設定します。

$ErrorActionPreference = 'Stop'

try {
  $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
  $sourceIcon = Join-Path $scriptDir 'film-file.ico'
  if (-not (Test-Path -LiteralPath $sourceIcon)) {
    throw "Icon file not found: $sourceIcon"
  }

  $appDataDir = Join-Path $env:LOCALAPPDATA 'film-lab'
  if (-not (Test-Path -LiteralPath $appDataDir)) {
    New-Item -ItemType Directory -Path $appDataDir -Force | Out-Null
  }

  $targetIcon = Join-Path $appDataDir 'film-file.ico'
  Copy-Item -LiteralPath $sourceIcon -Destination $targetIcon -Force
  $iconValue = "$targetIcon,0"

  $backupPath = Join-Path $appDataDir 'icon-backup.json'
  if (-not (Test-Path -LiteralPath $backupPath)) {
    # 初回のみ既存レジストリ状態のバックアップを保存する
    $extKey = 'Registry::HKEY_CURRENT_USER\Software\Classes\.film'
    $extDefaultIconKey = 'Registry::HKEY_CURRENT_USER\Software\Classes\.film\DefaultIcon'
    $userChoiceKey = 'Registry::HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.film\UserChoice'

    $existingExtProgId = $null
    if (Test-Path -LiteralPath $extKey) {
      $existingExtProgId = (Get-ItemProperty -LiteralPath $extKey -ErrorAction SilentlyContinue).'(default)'
    }

    $existingExtIcon = $null
    if (Test-Path -LiteralPath $extDefaultIconKey) {
      $existingExtIcon = (Get-ItemProperty -LiteralPath $extDefaultIconKey -ErrorAction SilentlyContinue).'(default)'
    }

    $userChoiceProgId = $null
    $userChoiceProgIdIcon = $null
    if (Test-Path -LiteralPath $userChoiceKey) {
      $userChoiceProgId = (Get-ItemProperty -LiteralPath $userChoiceKey -ErrorAction SilentlyContinue).ProgId
      if ($userChoiceProgId) {
        $progIconKey = "Registry::HKEY_CURRENT_USER\Software\Classes\$userChoiceProgId\DefaultIcon"
        if (Test-Path -LiteralPath $progIconKey) {
          $userChoiceProgIdIcon = (Get-ItemProperty -LiteralPath $progIconKey -ErrorAction SilentlyContinue).'(default)'
        }
      }
    }

    $backup = [ordered]@{
      createdAt            = (Get-Date).ToString('o')
      extProgId            = $existingExtProgId
      extDefaultIcon       = $existingExtIcon
      userChoiceProgId     = $userChoiceProgId
      userChoiceProgIdIcon = $userChoiceProgIdIcon
    }
    $backup | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $backupPath -Encoding UTF8
  }

  # 1. HKCU\Software\Classes\.film の登録
  $hkcuExt = 'Registry::HKEY_CURRENT_USER\Software\Classes\.film'
  if (-not (Test-Path -LiteralPath $hkcuExt)) {
    New-Item -Path $hkcuExt -Force | Out-Null
  }
  $currentExtDefault = (Get-ItemProperty -LiteralPath $hkcuExt -ErrorAction SilentlyContinue).'(default)'
  if ([string]::IsNullOrWhiteSpace($currentExtDefault)) {
    Set-ItemProperty -LiteralPath $hkcuExt -Name '(default)' -Value 'FilmLab.FilmFile'
  }

  $hkcuExtIcon = 'Registry::HKEY_CURRENT_USER\Software\Classes\.film\DefaultIcon'
  if (-not (Test-Path -LiteralPath $hkcuExtIcon)) {
    New-Item -Path $hkcuExtIcon -Force | Out-Null
  }
  Set-ItemProperty -LiteralPath $hkcuExtIcon -Name '(default)' -Value $iconValue

  # 2. HKCU\Software\Classes\FilmLab.FilmFile の登録
  $hkcuProgId = 'Registry::HKEY_CURRENT_USER\Software\Classes\FilmLab.FilmFile'
  if (-not (Test-Path -LiteralPath $hkcuProgId)) {
    New-Item -Path $hkcuProgId -Force | Out-Null
  }
  Set-ItemProperty -LiteralPath $hkcuProgId -Name '(default)' -Value '.film Digital Film'

  $hkcuProgIdIcon = 'Registry::HKEY_CURRENT_USER\Software\Classes\FilmLab.FilmFile\DefaultIcon'
  if (-not (Test-Path -LiteralPath $hkcuProgIdIcon)) {
    New-Item -Path $hkcuProgIdIcon -Force | Out-Null
  }
  Set-ItemProperty -LiteralPath $hkcuProgIdIcon -Name '(default)' -Value $iconValue

  # 3. Chrome / Edge PWA 等の UserChoice ProgId がある場合も DefaultIcon を上書き設定（UserChoice 本体は触らない）
  $userChoicePath = 'Registry::HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.film\UserChoice'
  if (Test-Path -LiteralPath $userChoicePath) {
    $progId = (Get-ItemProperty -LiteralPath $userChoicePath -ErrorAction SilentlyContinue).ProgId
    if (-not [string]::IsNullOrWhiteSpace($progId)) {
      $progIconPath = "Registry::HKEY_CURRENT_USER\Software\Classes\$progId\DefaultIcon"
      if (-not (Test-Path -LiteralPath $progIconPath)) {
        New-Item -Path $progIconPath -Force | Out-Null
      }
      Set-ItemProperty -LiteralPath $progIconPath -Name '(default)' -Value $iconValue
    }
  }

  # 4. Windows エクスプローラーへアイコン関連付け更新を通知
  Add-Type -Namespace FilmLabWin32 -Name ShellNotify -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("shell32.dll", CharSet = System.Runtime.InteropServices.CharSet.Auto, SetLastError = true)]
public static extern void SHChangeNotify(int wEventId, int uFlags, System.IntPtr dwItem1, System.IntPtr dwItem2);
'@
  [FilmLabWin32.ShellNotify]::SHChangeNotify(0x08000000, 0x0000, [System.IntPtr]::Zero, [System.IntPtr]::Zero)

  Write-Host "Registered custom .film icon successfully: $targetIcon" -ForegroundColor Green
}
catch {
  Write-Error "Failed to register .film icon: $($_.Exception.Message)"
  exit 1
}
