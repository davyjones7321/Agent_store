#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateNotNullOrEmpty()]
    [string] $Task,

    [ValidateRange(1, 3)]
    [int] $MaxIterations = 3
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$projectRoot = Split-Path -Parent $PSScriptRoot
$reportPath = Join-Path $PSScriptRoot 'eval-report.json'
$schemaPath = Join-Path $PSScriptRoot 'eval-report.schema.json'
$messagePath = Join-Path $PSScriptRoot ('.eval-' + [guid]::NewGuid() + '.tmp')

function Resolve-Tool([string] $Name) {
    foreach ($suffix in '.exe', '.cmd', '.ps1') {
        $command = Get-Command "$Name$suffix" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($command) { return $command.Source }
    }
    throw "Required command '$Name' is missing from PATH."
}

function Invoke-Role([string] $Role, [string] $Context) {
    $policy = 'workspace-write'
    $effort = 'high'
    $model = 'gpt-6.2-astra'
    if ($Role -eq 'coder') {
        $effort = 'medium'
        $model = 'gpt-6.2-sol'
    }
    if ($Role -eq 'evaluator') { $policy = 'read-only' }
    $cliArgs = @('exec', '--model', $model, '-c', "model_reasoning_effort=$effort",
                 '--sandbox', $policy, '--output-last-message', $messagePath)
    if ($Role -eq 'evaluator') { $cliArgs += @('--output-schema', $schemaPath) }
    $instructions = Get-Content -LiteralPath (Join-Path $PSScriptRoot "agents/$Role.md") -Raw -Encoding UTF8
    [IO.File]::Delete($messagePath)
    Write-Host "Iteration $iteration/$MaxIterations - $Role"
    "$instructions`n`nTask:`n$Task`n`n$Context" | & $codex @cliArgs '-' | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "$Role exited with code $LASTEXITCODE." }
    $message = [IO.File]::ReadAllText($messagePath).Trim()
    if (!$message) { throw "$Role returned an empty final message." }
    return $message
}

function Invoke-Checks([string] $LogDir = '') {
    foreach ($name in 'build', 'test', 'typecheck') {
        Write-Host "Checking pnpm $name"
        # Windows PowerShell wraps native stderr in ErrorRecord when redirecting it.
        $ErrorActionPreference = 'Continue'
        $all = @(& $pnpm $name 2>&1 | ForEach-Object { [string] $_ })
        $code = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($LogDir) {
            Write-EvidenceText (Join-Path $LogDir "check-$name.log") ($all -join "`n")
        }
        $tail = @($all | Select-Object -Last 40)
        $log = $tail -join "`n"
        if ($log.Length -gt 5000) { $log = $log.Substring($log.Length - 5000) }
        [pscustomobject]@{ command = "pnpm $name"; exit_code = $code; output_tail = $log }
    }
}

function Read-Review([string] $Json) {
    $review = ConvertFrom-Json -InputObject $Json -ErrorAction Stop
    if ($null -eq $review -or $review -is [array] -or
        ($review.PSObject.Properties.Name | Sort-Object) -join ',' -cne 'findings,summary,verdict' -or
        $review.verdict -cnotin @('pass', 'revise') -or
        $review.summary -isnot [string] -or [string]::IsNullOrWhiteSpace($review.summary) -or
        $review.findings -isnot [array]) { throw 'Invalid evaluator report.' }
    foreach ($item in $review.findings) {
        if ($item -isnot [string] -or [string]::IsNullOrWhiteSpace($item)) { throw 'Invalid finding.' }
    }
    if (($review.verdict -eq 'pass') -ne ($review.findings.Count -eq 0)) {
        throw 'Verdict and findings disagree.'
    }
    return $review
}

function Require-PassingChecks($Report, $Checks) {
    foreach ($check in $Checks) {
        if ($check.exit_code -ne 0) {
            $Report.verdict = 'revise'
            $Report.findings += "$($check.command) exited with code $($check.exit_code)."
        }
    }
}

function Publish-Report($Report) {
    $json = ConvertTo-Json -InputObject $Report -Depth 6
    [IO.File]::WriteAllText($messagePath, $json, $OutputEncoding)
    if ([IO.File]::Exists($reportPath)) {
        # File.Replace's backup path is optional. PowerShell 5 marshals $null to "".
        [IO.File]::Replace($messagePath, $reportPath, [System.Management.Automation.Language.NullString]::Value)
    } else {
        [IO.File]::Move($messagePath, $reportPath)
    }
}

function Write-EvidenceText([string] $Path, [string] $Content) {
    $dir = Split-Path -Parent $Path
    if ($dir -and !(Test-Path -LiteralPath $dir)) { [void][IO.Directory]::CreateDirectory($dir) }
    [IO.File]::WriteAllText($Path, $Content, $OutputEncoding)
}

function Save-GitSnapshot([string] $IterDir) {
    $gitCmd = Get-Command 'git' -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$gitCmd -or !(Test-Path -LiteralPath (Join-Path $projectRoot '.git'))) { return }
    $ErrorActionPreference = 'Continue'
    $status = @(& $gitCmd.Source status --short --branch 2>&1) -join "`n"
    $diff = @(& $gitCmd.Source diff 2>&1) -join "`n"
    $ErrorActionPreference = 'Stop'
    Write-EvidenceText (Join-Path $IterDir 'git-status.txt') $status
    Write-EvidenceText (Join-Path $IterDir 'git-diff.patch') $diff
}

$lock = $null
$exitCode = 1
$startedAt = (Get-Date).ToUniversalTime().ToString('o')
$runId = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss') + '-' + ([guid]::NewGuid().ToString('N').Substring(0, 8))
$evidenceRoot = Join-Path $PSScriptRoot 'evidence'
$runEvidenceDir = Join-Path $evidenceRoot $runId
$latestManifestPath = Join-Path $evidenceRoot 'latest-manifest.json'
$iterationsRun = 0
$finalVerdict = 'error'

Push-Location -LiteralPath $projectRoot
try {
    $lock = [IO.FileStream]::new((Join-Path $PSScriptRoot 'cycle.lock'),
        [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None,
        4096, [IO.FileOptions]::DeleteOnClose)
    [IO.File]::Delete($reportPath)
    [void][IO.Directory]::CreateDirectory($runEvidenceDir)
    $codex = Resolve-Tool 'codex'
    $pnpm = Resolve-Tool 'pnpm'
    $feedback = 'First iteration.'
    for ($iteration = 1; $iteration -le $MaxIterations; $iteration++) {
        $iterationsRun = $iteration
        $iterDir = Join-Path $runEvidenceDir "iter-$iteration"
        [void][IO.Directory]::CreateDirectory($iterDir)
        [IO.File]::Delete($reportPath)
        $handoff = Invoke-Role 'coder' $feedback
        Write-EvidenceText (Join-Path $iterDir 'coder-handoff.md') $handoff
        $checks = @(Invoke-Checks $iterDir)
        $evidence = ConvertTo-Json -InputObject $checks -Depth 4
        Write-EvidenceText (Join-Path $iterDir 'checks.json') $evidence
        $reply = Invoke-Role 'evaluator' "Coder handoff:`n$handoff`nVerified command results:`n$evidence`nFull command logs for this iteration are saved in: $iterDir"
        $review = Read-Review $reply
        $report = [ordered]@{ iteration = $iteration; verdict = $review.verdict; summary = $review.summary
            findings = $review.findings; checks = $checks; post_optimizer_checks = @() }
        Require-PassingChecks $report $checks
        Publish-Report $report
        Write-EvidenceText (Join-Path $iterDir 'eval-report.json') (ConvertTo-Json -InputObject $report -Depth 6)
        $next = Invoke-Role 'optimizer' "Read the current evaluation at .codex/eval-report.json."
        Write-EvidenceText (Join-Path $iterDir 'optimizer-handoff.md') $next
        if ($report.verdict -eq 'pass') {
            $report.post_optimizer_checks = @(Invoke-Checks (Join-Path $iterDir 'post-optimizer'))
            Require-PassingChecks $report $report.post_optimizer_checks
            Publish-Report $report
            Write-EvidenceText (Join-Path $iterDir 'post-optimizer-checks.json') (ConvertTo-Json -InputObject $report.post_optimizer_checks -Depth 4)
            Write-EvidenceText (Join-Path $iterDir 'eval-report.json') (ConvertTo-Json -InputObject $report -Depth 6)
            Save-GitSnapshot $iterDir
            $finalVerdict = $report.verdict
            if ($report.verdict -eq 'pass') { $exitCode = 0; break }
        } else {
            Save-GitSnapshot $iterDir
            $finalVerdict = $report.verdict
        }
        $feedback = "Previous evaluation:`n$([IO.File]::ReadAllText($reportPath))`nOptimizer handoff:`n$next"
    }
    if ($exitCode -ne 0) { Write-Warning "Revision still required after $MaxIterations iteration(s). See $reportPath" }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
} finally {
    try {
        if (Test-Path -LiteralPath $runEvidenceDir) {
            $manifest = [ordered]@{
                run_id = $runId
                task = $Task
                started_at = $startedAt
                finished_at = (Get-Date).ToUniversalTime().ToString('o')
                exit_code = $exitCode
                final_verdict = $finalVerdict
                iterations_run = $iterationsRun
                evidence_dir = $runEvidenceDir
                models = [ordered]@{
                    coder = 'gpt-6.2-sol (medium)'
                    evaluator = 'gpt-6.2-astra (high)'
                    optimizer = 'gpt-6.2-astra (high)'
                }
            }
            $manifestJson = ConvertTo-Json -InputObject $manifest -Depth 4
            Write-EvidenceText (Join-Path $runEvidenceDir 'manifest.json') $manifestJson
            Write-EvidenceText $latestManifestPath $manifestJson
        }
        [IO.File]::Delete($messagePath)
    } finally {
        if ($lock) { $lock.Dispose() }
        Pop-Location
    }
}
exit $exitCode
