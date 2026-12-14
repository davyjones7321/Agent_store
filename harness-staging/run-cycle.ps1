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
    if ($Role -eq 'coder') { $effort = 'medium' }
    if ($Role -eq 'evaluator') { $policy = 'read-only' }
    $cliArgs = @('exec', '--model', 'gpt-6.2-astra', '-c', "model_reasoning_effort=$effort",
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

function Invoke-Checks {
    foreach ($name in 'build', 'test', 'typecheck') {
        Write-Host "Checking pnpm $name"
        # Windows PowerShell wraps native stderr in ErrorRecord when redirecting it.
        $ErrorActionPreference = 'Continue'
        $tail = @(& $pnpm $name 2>&1 | Select-Object -Last 40)
        $code = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        $log = ($tail | ForEach-Object { [string] $_ }) -join "`n"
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

$lock = $null
$exitCode = 1
Push-Location -LiteralPath $projectRoot
try {
    $lock = [IO.FileStream]::new((Join-Path $PSScriptRoot 'cycle.lock'),
        [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None,
        4096, [IO.FileOptions]::DeleteOnClose)
    [IO.File]::Delete($reportPath)
    $codex = Resolve-Tool 'codex'
    $pnpm = Resolve-Tool 'pnpm'
    $feedback = 'First iteration.'
    for ($iteration = 1; $iteration -le $MaxIterations; $iteration++) {
        [IO.File]::Delete($reportPath)
        $handoff = Invoke-Role 'coder' $feedback
        $checks = @(Invoke-Checks)
        $evidence = ConvertTo-Json -InputObject $checks -Depth 4
        $reply = Invoke-Role 'evaluator' "Coder handoff:`n$handoff`nVerified command results:`n$evidence"
        $review = Read-Review $reply
        $report = [ordered]@{ iteration = $iteration; verdict = $review.verdict; summary = $review.summary
            findings = $review.findings; checks = $checks; post_optimizer_checks = @() }
        Require-PassingChecks $report $checks
        Publish-Report $report
        $next = Invoke-Role 'optimizer' "Read the current evaluation at .codex/eval-report.json."
        if ($report.verdict -eq 'pass') {
            $report.post_optimizer_checks = @(Invoke-Checks)
            Require-PassingChecks $report $report.post_optimizer_checks
            Publish-Report $report
            if ($report.verdict -eq 'pass') { $exitCode = 0; break }
        }
        $feedback = "Previous evaluation:`n$([IO.File]::ReadAllText($reportPath))`nOptimizer handoff:`n$next"
    }
    if ($exitCode -ne 0) { Write-Warning "Revision still required after $MaxIterations iteration(s). See $reportPath" }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
} finally {
    try { [IO.File]::Delete($messagePath) } finally {
        if ($lock) { $lock.Dispose() }
        Pop-Location
    }
}
exit $exitCode
