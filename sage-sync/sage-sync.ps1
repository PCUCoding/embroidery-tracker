<#
Embroidery Tracker: Sage 300 customer names
Reads each shipment's bill-to name and PO number (OESHIH: SHINUMBER, BILNAME, PONUMBER) from Sage
and sends new or changed ones to the Embroidery Tracker server, which shows them as "Customer" and
"PO" in the app.
It only reads from Sage (use the read-only AccessRO login).

Put this file in a folder with no spaces in its path, e.g. C:\EmbroiderySync, on a computer that is
always on and can reach PCU-DATA-01\SAGE (the Sage server itself is ideal). Then, in PowerShell,
signed in as the Windows account that will run it:

  powershell -ExecutionPolicy Bypass -File C:\EmbroiderySync\sage-sync.ps1 -Setup
      Saves the Sage login and the sync key, encrypted so only this Windows account on this
      computer can read them.
  powershell -ExecutionPolicy Bypass -File C:\EmbroiderySync\sage-sync.ps1
      Runs once. The first run sends the last 365 days of shipments; later runs send only
      shipments Sage has changed since the previous run.
  powershell -ExecutionPolicy Bypass -File C:\EmbroiderySync\sage-sync.ps1 -Install
      Adds a Task Scheduler task that checks Sage every 30 seconds, even when nobody is signed in.
      (The task starts every 5 minutes and each run checks every 30 seconds until the next start.)

Add -Full to resend the last 365 days (or -Days N). Results and errors go to sage-sync.log
next to this file.
#>
[CmdletBinding()]
param([switch]$Setup, [switch]$Install, [switch]$Full, [switch]$Loop, [int]$Days = 365, [int]$Seconds = 30)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$SqlServer = 'PCU-DATA-01\SAGE'
$Database  = 'PCUDAT'
$Api       = 'https://embroidery-tracker-api.manager-1fb.workers.dev/api/sage-sync'
$Batch     = 500
$TaskName  = 'Embroidery Tracker - Sage names'

$Here   = Split-Path -Parent $MyInvocation.MyCommand.Path
$Script = Join-Path $Here 'sage-sync.ps1'
$Config = Join-Path $Here 'sage-sync.config.xml'
$State  = Join-Path $Here 'sage-sync.state.json'
$LogF   = Join-Path $Here 'sage-sync.log'

function Write-Log([string]$msg) {
  $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Add-Content -Path $LogF -Value $line
  Write-Host $line
}

if ($Setup) {
  $sql = Get-Credential -UserName 'AccessRO' -Message 'Sage SQL read-only login (AccessRO) and its password'
  if (-not $sql) { Write-Host 'Cancelled.'; return }
  $key = Read-Host 'Sync key (the SYNC_KEY value you added in Cloudflare)' -AsSecureString
  [pscustomobject]@{ Sql = $sql; Key = $key } | Export-Clixml -Path $Config
  Write-Host "Saved. Only $env:USERDOMAIN\$env:USERNAME on this computer can read it."
  Write-Host 'Next: run the script once without -Setup to send the names.'
  return
}

if ($Install) {
  if ($Here -match '\s') { throw "Move this folder to a path without spaces (e.g. C:\EmbroiderySync) first." }
  if (-not (Test-Path $Config)) { throw 'Run with -Setup first.' }
  $me  = "$env:USERDOMAIN\$env:USERNAME"
  $win = Get-Credential -UserName $me -Message "Windows password for $me, so the task can run when nobody is signed in"
  if (-not $win) { Write-Host 'Cancelled.'; return }
  $action   = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File $Script -Loop" -WorkingDirectory $Here
  $trigger  = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -User $me -Password $win.GetNetworkCredential().Password -Force | Out-Null
  Write-Host "Installed '$TaskName': checks Sage every 30 seconds, as $me. Watch sage-sync.log to see it working."
  return
}

# One check: read what Sage changed since last time and send it. Returns $true if it worked.
function Invoke-Sync {
  try {
    # Keep the log small.
    if ((Test-Path $LogF) -and (Get-Item $LogF).Length -gt 1MB) { $tail = Get-Content $LogF -Tail 2000; Set-Content -Path $LogF -Value $tail }

    $since = $null
    if (-not $Full -and (Test-Path $State)) { $since = Get-Content $State -Raw | ConvertFrom-Json }
    # Shipments saved at exactly the last time seen were already sent; don't send them again.
    $sent = @{}
    if ($since -and $since.ids) { foreach ($x in @($since.ids)) { $sent[[string]$x] = $true } }

    $cn  = New-Object System.Data.SqlClient.SqlConnection $script:ConnStr
    $cmd = $cn.CreateCommand()
    $cmd.CommandTimeout = 120
    # Shipment number, bill-to name and PO only. AUDTDATE/AUDTTIME change whenever Sage saves the shipment.
    $sqlText = "SELECT RTRIM(SHINUMBER) AS id, RTRIM(BILNAME) AS name, RTRIM(PONUMBER) AS po, AUDTDATE AS d, AUDTTIME AS t " +
               "FROM dbo.OESHIH WITH (NOLOCK) WHERE RTRIM(SHINUMBER) <> ''"
    if ($since) {
      $sqlText += ' AND (AUDTDATE > @d OR (AUDTDATE = @d AND AUDTTIME >= @t))'
      [void]$cmd.Parameters.AddWithValue('@d', [decimal]$since.d)
      [void]$cmd.Parameters.AddWithValue('@t', [decimal]$since.t)
    } else {
      $sqlText += ' AND SHIDATE >= @from'
      $from = (Get-Date).AddDays(-$Days).ToString('yyyyMMdd')
      [void]$cmd.Parameters.AddWithValue('@from', [decimal]$from)
    }
    $cmd.CommandText = $sqlText

    $rows = New-Object System.Collections.Generic.List[object]
    $maxD = [decimal]0; $maxT = [decimal]0
    $maxIds = New-Object System.Collections.Generic.List[string]
    if ($since) { $maxD = [decimal]$since.d; $maxT = [decimal]$since.t; foreach ($k in $sent.Keys) { $maxIds.Add($k) } }
    $cn.Open()
    try {
      $r = $cmd.ExecuteReader()
      while ($r.Read()) {
        $d = [decimal]$r['d']; $t = [decimal]$r['t']; $id = [string]$r['id']
        if ($since -and $d -eq [decimal]$since.d -and $t -eq [decimal]$since.t -and $sent.ContainsKey($id)) { continue }
        $rows.Add([pscustomobject]@{ id = $id; name = [string]$r['name']; po = [string]$r['po'] })
        if ($d -gt $maxD -or ($d -eq $maxD -and $t -gt $maxT)) {
          $maxD = $d; $maxT = $t; $maxIds.Clear(); $maxIds.Add($id)
        } elseif ($d -eq $maxD -and $t -eq $maxT -and -not $maxIds.Contains($id)) {
          $maxIds.Add($id)
        }
      }
      $r.Close()
    } finally { $cn.Close() }

    $changed = 0
    for ($i = 0; $i -lt $rows.Count; $i += $Batch) {
      $chunk = $rows.GetRange($i, [Math]::Min($Batch, $rows.Count - $i))
      $json  = @{ rows = $chunk.ToArray() } | ConvertTo-Json -Depth 3 -Compress
      $res   = Invoke-RestMethod -Method Post -Uri $Api -Headers @{ 'X-Sync-Key' = $script:Key } `
                 -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 60
      $changed += [int]$res.changed
    }

    # Only move the "last checked" point forward once everything was accepted.
    if ($rows.Count) {
      @{ d = $maxD; t = $maxT; ids = @($maxIds) } | ConvertTo-Json | Set-Content -Path $State
      Write-Log ('{0} shipment(s) checked, {1} new or updated in the tracker.' -f $rows.Count, $changed)
    } elseif (-not $since) {
      Write-Log 'No shipments found in Sage for that period.'
    }
    return $true
  } catch {
    $msg = $_.Exception.Message
    if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) { $msg = 'The tracker server refused the sync key. Check SYNC_KEY in Cloudflare and run -Setup again.' }
    Write-Log "ERROR: $msg"
    return $false
  }
}

if (-not (Test-Path $Config)) { Write-Log 'ERROR: Not set up yet: run with -Setup first.'; exit 1 }
$cfg = Import-Clixml -Path $Config
$csb = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
$csb['Data Source']      = $SqlServer
$csb['Initial Catalog']  = $Database
$csb['User ID']          = $cfg.Sql.UserName
$csb['Password']         = $cfg.Sql.GetNetworkCredential().Password
$csb['Application Name'] = 'Embroidery Tracker sync'
$csb['Connect Timeout']  = 30
$script:ConnStr = $csb.ConnectionString
$script:Key     = (New-Object System.Net.NetworkCredential('', $cfg.Key)).Password

if ($Loop) {
  # Started by the scheduled task every 5 minutes: check every $Seconds seconds until just before
  # the next start (Task Scheduler can't repeat more often than once a minute by itself).
  $stopAt = (Get-Date).AddSeconds(285)
  while ($true) {
    [void](Invoke-Sync)
    $Full = $false
    if ((Get-Date).AddSeconds($Seconds) -ge $stopAt) { break }
    Start-Sleep -Seconds $Seconds
  }
  exit 0
}

if (-not (Invoke-Sync)) { exit 1 }
