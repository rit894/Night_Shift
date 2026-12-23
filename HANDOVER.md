# Handover & Run Guide for Rithwik

## 1. What you need
1. Windows 10/11
2. Git
3. Node.js 22.18.0 or newer (tested with 24.14.1)
4. Tirion CLI installed and signed in for Google (tested with 0.6.0.998)
5. A Gemini API key
6. A SonarQube Cloud token with access to organization rit894. SonarQube Cloud projects (public): main rit894_Night_Shift, candidate rit894_night-shift-candidate. The candidate project must have New Code = "Previous version" and Automatic Analysis turned off.

## 2. Variables
(names only, never put values in files or chat; add them with "Edit environment variables for your account", then open a new PowerShell window):
- `GEMINI_API_KEY`
- `TIRION_EXE` (full path to tirion.exe)
- `SONAR_TOKEN`
- `SONAR_ORGANIZATION`
- `SONAR_CANDIDATE_PROJECT_KEY`

## 3. Fresh laptop setup
```powershell
git clone https://github.com/rit894/Night_Shift.git C:\NightShift
Set-Location C:\NightShift; git checkout phase6-run-3
npm.cmd ci
npm.cmd run typecheck
npm.cmd test
npm.cmd run backlog:setup
& $env:TIRION_EXE auth status
```
(Expected: 98 tests pass, backlog:setup lists 14 commits, base commit 157708e044b3edb12e83a63d181d5e74410e59a2. backlog:setup refuses to overwrite an existing .sample-backlog folder.)

## 4. Recovery test to record (before the run)
Start the screen recorder, then run these in order in one window. Never show environment variable values on screen.
```powershell
Set-Location C:\NightShift; New-Item -ItemType Directory -Force runs\jtmp | Out-Null; $env:SONAR_SCANNER_JAVA_OPTS="-Djdk.net.unixdomain.tmpdir=$PWD\runs\jtmp"
npm.cmd run nightops -- --run-id video_recovery --once --stop-after patch-saved
$r=(Get-Content runs\video_recovery\state.json -Raw | ConvertFrom-Json).current.repairRunId; (Get-Content "runs\$r\checkpoint.json" -Raw | ConvertFrom-Json) | Select-Object lastCompletedStep, patchHash
npm.cmd run nightops -- --run-id video_recovery --once
(Get-Content "runs\$r\checkpoint.json" -Raw | ConvertFrom-Json) | Select-Object lastCompletedStep, patchHash; Select-String -Path "runs\$r\events.jsonl" -Pattern 'repair.tirion.completed' | Measure-Object | Select-Object Count
```
(Expected: the same patchHash before and after, and Count 1. Each nightops command takes one to three minutes.)

## 5. Start the qualifying run
Before: plug in the charger, keep the lid open, pause Windows Update, close other heavy programs. Power commands:
```powershell
powercfg /change standby-timeout-ac 0; powercfg /change hibernate-timeout-ac 0
```
Then in a NEW PowerShell window:
```powershell
Set-Location C:\NightShift; New-Item -ItemType Directory -Force runs\jtmp | Out-Null; $env:SONAR_SCANNER_JAVA_OPTS="-Djdk.net.unixdomain.tmpdir=$PWD\runs\jtmp"; npm.cmd run nightops -- --run-id qualifying_1
```
(You should see "Run ID: qualifying_1". If you see "SONAR variables are missing", press Ctrl+C, fix the variables and start again with a new run ID. After that do not touch or monitor it. It ends by itself after 6 hours 10 minutes. If the laptop crashes or restarts, run the same command with the same run ID: finished commits are skipped. Note that a restart breaks the continuous six hours.)

## 6. Verify the log after the run
One code block:
```powershell
$run='qualifying_1'
$ev=Get-Content "runs\$run\events.jsonl" | ForEach-Object { $_ | ConvertFrom-Json }
"hours: {0:N2}" -f (([datetime]$ev[-1].timestamp - [datetime]$ev[0].timestamp).TotalHours)
$hb=@($ev | Where-Object eventType -eq 'heartbeat'); $gap=0
for($i=1;$i -lt $hb.Count;$i++){ $g=([datetime]$hb[$i].timestamp-[datetime]$hb[$i-1].timestamp).TotalMinutes; if($g -gt $gap){$gap=$g} }
"heartbeats: $($hb.Count)   longest gap (minutes): $([math]::Round($gap,1))"
$ev | Group-Object eventType | ForEach-Object { "$($_.Count)  $($_.Name)" }
$s=Get-Content "runs\$run\state.json" -Raw | ConvertFrom-Json
foreach($p in $s.processed.PSObject.Properties){
  $j=$p.Value; $line="$($p.Name.Substring(0,7)) $($j.outcome)"
  if($j.repairRunId){
    $d="runs\$($j.repairRunId)"
    $line+=" $($j.repairRunId) tirionRuns=$(@(Select-String -Path "$d\events.jsonl" -Pattern '"repair.tirion.completed"').Count)"
    if(Test-Path "$d\audit-result.json"){ $a=Get-Content "$d\audit-result.json" -Raw | ConvertFrom-Json; $line+=" shaMatch=$($a.originalRevision -eq $p.Name) runIdMatch=$($a.runId -eq $j.repairRunId) gate=$($a.qualityCheck.status) gateShaMatch=$($a.qualityCheck.commitSha -eq $a.candidateRevision)" } else { $line+=" (no audit)" }
  }
  $line
}
```
It qualifies only if: hours is at least 6.00; the longest heartbeat gap is under about 25 minutes; real jobs were completed; every tirionRuns is 1 or 0; every shaMatch, runIdMatch and gateShaMatch is True; failures are listed honestly. The morning report is `runs\qualifying_1\report.md`.

## 7. Make the public copy of the log
(removes the Windows user name and checks for secrets; never edit log contents by hand). One code block:
```powershell
$run='qualifying_1'; $out="public-evidence\$run"
$s=Get-Content "runs\$run\state.json" -Raw | ConvertFrom-Json
$dirs=@($run) + @($s.processed.PSObject.Properties | ForEach-Object { $_.Value.repairRunId } | Where-Object { $_ })
foreach($d in $dirs){ New-Item -ItemType Directory -Force "$out\$d" | Out-Null; foreach($f in 'events.jsonl','state.json','report.md','audit-result.json','patch.diff'){ if(Test-Path "runs\$d\$f"){ $t=Get-Content "runs\$d\$f" -Raw -Encoding UTF8; if($t){ $t=$t -replace [regex]::Escape($env:USERNAME),'<user>'; [IO.File]::WriteAllText("$PWD\$out\$d\$f",$t) } } } }
$secrets=@($env:GEMINI_API_KEY,$env:SONAR_TOKEN | Where-Object { $_ })
"secrets checked: $($secrets.Count)   files containing a secret: $(@(Get-ChildItem -Recurse $out -File | Select-String -SimpleMatch -Pattern $secrets -List).Count)"
```
Publish only if "secrets checked" is 2 and the file count is 0. Look through the files before publishing.

## 8. Main project quality gate
(required for submission; NOT yet done for the Phase 4-6 code): first turn off Automatic Analysis for rit894_Night_Shift (Administration > Analysis Method), then:
```powershell
npm.cmd run coverage
node node_modules\@sonar\scan\bin\sonar-scanner.js "-Dsonar.organization=rit894" "-Dsonar.projectKey=rit894_Night_Shift" "-Dsonar.host.url=https://sonarcloud.io" "-Dsonar.projectVersion=phase6"
```
(Use the same SONAR_SCANNER_JAVA_OPTS line as above first. Do not run this while the qualifying run is going. Do not change the quality gate or exclude files to make it pass.)

## 9. Unfinished and untested
- The six-hour run has never been performed; only single polls and short runs.
- Setup has not been tried on a second physical laptop.
- The main project gate has not been computed for the Phase 4-6 code; it could fail on new-code coverage or new findings.
- With the default 15-minute polls the 14 seeded commits run out after about three and a half hours; after that the log shows heartbeats, follow-ups and "idle". The --poll-minutes option changes this.
- The repair agent may fix the seeded quality defects along with the date bug, so the run may show no failed gate. A failed gate was seen with a direct scan of the unrepaired defect commit.
- Blocking on a failed gate is covered by automated tests, not yet seen inside a live run.
- A kill while Tirion is editing goes to manual review by design; it has not been tried live.
- The Gemini daily limit of the key has not been verified; the request budget is an estimate.
- Only coupon.ts can be repaired.
- Demo video, feedback form and submission are Phase 7 and not started.

## 10. After the run
Send the `public-evidence` folder, `report.md` and the SonarQube Cloud links https://sonarcloud.io/dashboard?id=rit894_Night_Shift and https://sonarcloud.io/dashboard?id=rit894_night-shift-candidate back to the team. Ask before merging any repair branch; nothing is merged automatically.
