# Adapted from VS Code shellIntegration.ps1 (Microsoft Corporation, MIT license).
# https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/terminal/common/scripts/shellIntegration.ps1
# Keep this compatible with Windows PowerShell 5.1, including its built-in PSReadLine.
try {
  if (Test-Path variable:global:__LookoutState) { return }
  if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { return }

  $global:__LookoutState = @{
    OriginalPrompt = $function:prompt
    OriginalReadLine = $null
    Nonce = $env:LOOKOUT_NONCE
    PromptSeen = $false
    Executing = $false
    Startup = $false
    StartupFailed = $false
    StartupNativeCode = $null
    LastHistoryId = -1
    LastCwd = $null
    LastCwdOsc = ''
    RareCtrl = [char[]](0,1,2,3,4,5,6,7,8,11,12,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31)
  }
  $env:LOOKOUT_NONCE = $null

  function global:__LookoutEscape([string]$Value) {
    try {
      if ([string]::IsNullOrEmpty($Value)) { return '' }
      $v = $Value.Replace('\', '\\').Replace(';', '\x3b').Replace("`n", '\x0a').Replace("`r", '\x0d').Replace("`t", '\x09')
      $rare = $global:__LookoutState.RareCtrl
      $idx = $v.IndexOfAny($rare)
      while ($idx -ge 0) {
        $c = $v[$idx]
        $v = $v.Replace([string]$c, ('\x{0:x2}' -f [int]$c))
        if ($idx + 4 -ge $v.Length) { break }
        $idx = $v.IndexOfAny($rare, $idx + 4)
      }
      return $v
    } catch { return '' }
  }

  function global:__LookoutPreExec([string]$CommandLine) {
    try {
      $global:__LookoutState.Executing = -not [string]::IsNullOrWhiteSpace($CommandLine)
      if ($global:__LookoutState.Executing) {
        [Console]::Write("$([char]27)]633;E;$(__LookoutEscape $CommandLine);$($global:__LookoutState.Nonce)`a$([char]27)]633;C`a")
      }
    } catch {}
  }

  function global:prompt {
    # Capture status before calling anything (including Set-StrictMode/Get-History).
    $failed = -not $global:?
    try {
      Set-StrictMode -Off
      $nativeCode = $global:LASTEXITCODE
      $state = $global:__LookoutState
      if ($state.Startup) {
        $failed = $state.StartupFailed
        $nativeCode = $state.StartupNativeCode
      }
      $history = Get-History -Count 1 -ErrorAction SilentlyContinue
      $historyId = if ($null -eq $history) { -1 } else { $history.Id }
      $prefix = ''
      if ($state.PromptSeen) {
        if ($state.Executing -and ($state.Startup -or $historyId -ne $state.LastHistoryId)) {
          $code = [int]$failed
          # Like VS Code, use $? for PowerShell commands and the native exit code
          # on failure. A successful cmdlet must not inherit a stale LASTEXITCODE.
          if ($failed -and $null -ne $nativeCode -and $nativeCode -ne 0) { $code = $nativeCode }
          $prefix += "$([char]27)]633;D;$code`a"
        } else {
          $prefix += "$([char]27)]633;D`a"
        }
      }
      $prefix += "$([char]27)]633;A`a"
      $loc = $pwd
      if ($loc.Provider.Name -eq 'FileSystem') {
        $cwd = $loc.ProviderPath
        # Compare exact code units, including case and Unicode normalization.
        if (-not [string]::Equals($cwd, $state.LastCwd, [StringComparison]::Ordinal)) {
          $state.LastCwd = $cwd
          $state.LastCwdOsc = "$([char]27)]633;P;Cwd=$(__LookoutEscape $cwd)`a"
        }
        $prefix += $state.LastCwdOsc
      }
      $state.PromptSeen = $true
      $state.Executing = $false
      $state.Startup = $false
      $state.LastHistoryId = $historyId
      # Write before invoking the original prompt: themes may use Write-Host directly.
      [Console]::Write($prefix)
      if ($failed) { Write-Error 'failure' -ErrorAction Ignore }
      $original = $state.OriginalPrompt.Invoke()
      return "$($original -join '')$([char]27)]633;B`a"
    } catch {
      # Integration must not break input or leak errors if a prompt/theme fails.
      return "$([char]27)]633;B`a"
    }
  }

  if ((Get-Module PSReadLine) -or (Import-Module PSReadLine -PassThru -ErrorAction SilentlyContinue)) {
    $global:__LookoutState.OriginalReadLine = $function:PSConsoleHostReadLine
    function global:PSConsoleHostReadLine {
      try {
        $line = $global:__LookoutState.OriginalReadLine.Invoke()
        __LookoutPreExec ($line -join "`n")
        return $line
      } catch { return '' }
    }
  }
} catch {
  # Loading the integration is best effort, including restrictive host policies.
}

if ($env:LOOKOUT_STARTUP_COMMAND) {
  $lookoutStartup = $env:LOOKOUT_STARTUP_COMMAND
  $env:LOOKOUT_STARTUP_COMMAND = $null
  try {
    # Execute on this shell's console, with no redirected streams or delayed typing.
    [Console]::Write((prompt))
    __LookoutPreExec $lookoutStartup
    $global:__LookoutState.Startup = $true
    # Capture inside the block: invoking a block can reset $? even when its
    # final native command failed (especially in Windows PowerShell 5.1).
    $lookoutCapture = "`n" + '$global:__LookoutState.StartupFailed = -not $?' + "`n" + '$global:__LookoutState.StartupNativeCode = Get-Variable LASTEXITCODE -Scope Global -ValueOnly -ErrorAction SilentlyContinue'
    . ([scriptblock]::Create($lookoutStartup + $lookoutCapture))
  } catch {
    $global:__LookoutState.StartupFailed = $true
    $global:__LookoutState.StartupNativeCode = Get-Variable LASTEXITCODE -Scope Global -ValueOnly -ErrorAction SilentlyContinue
  }
  Remove-Variable lookoutStartup -ErrorAction SilentlyContinue
  Remove-Variable lookoutCapture -ErrorAction SilentlyContinue
}
