# .film 拡張子の専用アイコン設定を解除し、元の状態へ復元するスクリプト

$ErrorActionPreference = 'Stop'

try {
  $appDataDir = Join-Path $env:LOCALAPPDATA 'film-lab'
  $targetIcon = Join-Path $appDataDir 'film-file.ico'
  $backupPath = Join-Path $appDataDir 'icon-backup.json'

  $backup = $null
  if (Test-Path -LiteralPath $backupPath) {
    $backup = Get-Content -LiteralPath $backupPath -Raw -Encoding UTF8 | ConvertFrom-Json
  }

  # 1. HKCU\Software\Classes\.film\DefaultIcon の復元または削除
  $hkcuExt = 'Registry::HKEY_CURRENT_USER\Software\Classes\.film'
  $hkcuExtIcon = 'Registry::HKEY_CURRENT_USER\Software\Classes\.film\DefaultIcon'
  if ($backup -and -not [string]::IsNullOrWhiteSpace($backup.extDefaultIcon)) {
    if (-not (Test-Path -LiteralPath $hkcuExtIcon)) {
      New-Item -Path $hkcuExtIcon -Force | Out-Null
    }
    Set-ItemProperty -LiteralPath $hkcuExtIcon -Name '(default)' -Value $backup.extDefaultIcon
  }
  elseif (Test-Path -LiteralPath $hkcuExtIcon) {
    Remove-Item -LiteralPath $hkcuExtIcon -Recurse -Force
  }

  # 2. HKCU\Software\Classes\.film の ProgId 復元または削除
  if (Test-Path -LiteralPath $hkcuExt) {
    if ($backup -and -not [string]::IsNullOrWhiteSpace($backup.extProgId)) {
      Set-ItemProperty -LiteralPath $hkcuExt -Name '(default)' -Value $backup.extProgId
    }
    else {
      $currentExtDefault = (Get-ItemProperty -LiteralPath $hkcuExt -ErrorAction SilentlyContinue).'(default)'
      if ($currentExtDefault -eq 'FilmLab.FilmFile') {
        Remove-ItemProperty -LiteralPath $hkcuExt -Name '(default)' -ErrorAction SilentlyContinue
      }
      $remaining = Get-Item -LiteralPath $hkcuExt -ErrorAction SilentlyContinue
      if ($remaining -and $remaining.SubKeyCount -eq 0 -and $remaining.ValueCount -eq 0) {
        Remove-Item -LiteralPath $hkcuExt -Force
      }
    }
  }

  # 3. FilmLab.FilmFile ProgId キーの削除
  $hkcuProgId = 'Registry::HKEY_CURRENT_USER\Software\Classes\FilmLab.FilmFile'
  if (Test-Path -LiteralPath $hkcuProgId) {
    Remove-Item -LiteralPath $hkcuProgId -Recurse -Force
  }

  # 4. UserChoice ProgId に設定していた DefaultIcon の復元または削除
  if ($backup -and -not [string]::IsNullOrWhiteSpace($backup.userChoiceProgId)) {
    $progIconPath = "Registry::HKEY_CURRENT_USER\Software\Classes\$($backup.userChoiceProgId)\DefaultIcon"
    if (-not [string]::IsNullOrWhiteSpace($backup.userChoiceProgIdIcon)) {
      if (-not (Test-Path -LiteralPath $progIconPath)) {
        New-Item -Path $progIconPath -Force | Out-Null
      }
      Set-ItemProperty -LiteralPath $progIconPath -Name '(default)' -Value $backup.userChoiceProgIdIcon
    }
    elseif (Test-Path -LiteralPath $progIconPath) {
      Remove-Item -LiteralPath $progIconPath -Recurse -Force
    }
  }

  # 5. コピー済みアイコンとバックアップファイルを削除
  if (Test-Path -LiteralPath $targetIcon) {
    Remove-Item -LiteralPath $targetIcon -Force
  }
  if (Test-Path -LiteralPath $backupPath) {
    Remove-Item -LiteralPath $backupPath -Force
  }
  if (Test-Path -LiteralPath $appDataDir) {
    $items = Get-ChildItem -LiteralPath $appDataDir -Force -ErrorAction SilentlyContinue
    if (-not $items -or $items.Count -eq 0) {
      Remove-Item -LiteralPath $appDataDir -Force
    }
  }

  # 6. Windows エクスプローラーへアイコン更新を通知
  Add-Type -Namespace FilmLabWin32 -Name ShellNotify -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("shell32.dll", CharSet = System.Runtime.InteropServices.CharSet.Auto, SetLastError = true)]
public static extern void SHChangeNotify(int wEventId, int uFlags, System.IntPtr dwItem1, System.IntPtr dwItem2);
'@
  [FilmLabWin32.ShellNotify]::SHChangeNotify(0x08000000, 0x0000, [System.IntPtr]::Zero, [System.IntPtr]::Zero)

  Write-Host 'Unregistered custom .film icon successfully.' -ForegroundColor Green
}
catch {
  Write-Error "Failed to unregister .film icon: $($_.Exception.Message)"
  exit 1
}
