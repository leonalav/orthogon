[CmdletBinding()]
param([string]$TaskDirectory = 'manual-a5')

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
if (!(Test-Path -LiteralPath $TaskDirectory -PathType Container)) {
    throw "Create the task directory at $TaskDirectory and add task.txt, candidate-a.txt, candidate-b.txt, and inputs."
}
$taskRoot = (Resolve-Path -LiteralPath $TaskDirectory).Path
$repoPrefix = $repoRoot.TrimEnd([char[]]'\/') + [IO.Path]::DirectorySeparatorChar
if ($taskRoot -ne $repoRoot -and !$taskRoot.StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Put the task directory inside the Orthogonalis workspace.'
}

$cli = Join-Path $repoRoot 'dist/index.js'
if (!(Test-Path -LiteralPath $cli -PathType Leaf)) {
    throw 'Build Orthogonalis with npm run build first.'
}
$inputRoot = Join-Path $taskRoot 'inputs'
if (!(Test-Path -LiteralPath $inputRoot -PathType Container)) {
    throw "Create the inputs directory at $inputRoot."
}
foreach ($file in 'task.txt', 'candidate-a.txt', 'candidate-b.txt') {
    if (!(Test-Path -LiteralPath (Join-Path $taskRoot $file) -PathType Leaf)) {
        throw "Missing $file in $taskRoot."
    }
}

$runName = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$runRoot = Join-Path $taskRoot "runs/$runName"
New-Item -ItemType Directory -Path $runRoot -Force | Out-Null
$engineerHome = if ($env:ORTHOGON_HOME) {
    [IO.Path]::GetFullPath([IO.Path]::Combine($repoRoot, $env:ORTHOGON_HOME))
} else {
    Join-Path $env:USERPROFILE '.orthogonalis'
}

function Invoke-EngineerJson {
    param([string]$ReportName, [string[]]$EngineerArguments)

    Write-Information "Running /engineer $($EngineerArguments[0]) ($ReportName)" -InformationAction Continue
    $result = & node $cli /engineer @EngineerArguments
    $exitCode = $LASTEXITCODE
    $json = $result -join [Environment]::NewLine
    [IO.File]::WriteAllText((Join-Path $runRoot "$ReportName.json"), $json)
    if ($exitCode -ne 0) {
        throw "/engineer $($EngineerArguments[0]) exited $exitCode. See $runRoot."
    }
    return ConvertFrom-Json -InputObject $json
}

function Get-HandInSummary {
    param($Manifest)

    $outstanding = @($Manifest.rules | Where-Object { $_.classification -eq 'must-pass' -and $_.status -ne 'passed' })
    $badOutputs = @($Manifest.outputs | Where-Object { $_.status -ne 'passed' })
    return [pscustomobject]@{
        status = $Manifest.status
        outstandingMustPass = $outstanding.Count
        badOutputs = $badOutputs.Count
    }
}

Push-Location -LiteralPath $repoRoot
try {
    $baseline = Invoke-EngineerJson 'baseline' @(
        'run', (Join-Path $taskRoot 'task.txt'), '--input', $inputRoot, '--output', (Join-Path $runRoot 'baseline')
    )
    if (!$baseline.runId -or !$baseline.manifest -or $baseline.stage -ne 'done') {
        throw "The baseline did not finish Hand-in. See $runRoot."
    }
    $baselineEvidence = Join-Path $engineerHome "engineer-runs/$($baseline.runId)/evidence"
    $reviewPath = Join-Path $baselineEvidence 'review/state.json'
    $reviewState = if (Test-Path -LiteralPath $reviewPath -PathType Leaf) {
        Get-Content -Raw -LiteralPath $reviewPath | ConvertFrom-Json
    }
    $unresolved = @($baseline.findings | ForEach-Object { $_.id })
    $repeated = @($reviewState.repairs | Where-Object {
        $_.findingId -in $unresolved -and $_.status -in 'accepted', 'rejected'
    } | Group-Object -Property findingId | Where-Object Count -GE 2 | ForEach-Object { $_.Name })
    $triggerPath = Join-Path $taskRoot 'trigger.txt'
    $ambiguity = if (Test-Path -LiteralPath $triggerPath -PathType Leaf) {
        ([string](Get-Content -Raw -LiteralPath $triggerPath)).Trim()
    }
    $comparison = [ordered]@{
        baselineRunId = $baseline.runId
        baseline = Get-HandInSummary $baseline.manifest
        ambiguity = $ambiguity
        repeatedFixFindingIds = $repeated
        candidates = @()
        selected = 'baseline'
        reason = 'no-trigger'
    }
    if ($repeated.Count -gt 0 -or $ambiguity) {
        $comparison.reason = 'baseline-retained'
        foreach ($name in 'candidate-a', 'candidate-b') {
            $candidateRoot = Join-Path $runRoot $name
            $run = Invoke-EngineerJson $name @(
                'run', (Join-Path $taskRoot "$name.txt"), '--input', $inputRoot, '--output', $candidateRoot
            )
            $comparison.candidates += [ordered]@{ name = $name; runId = $run.runId; handIn = $null }
        }
        foreach ($candidate in $comparison.candidates) {
            $name = $candidate.name
            $guardEvidence = Join-Path $runRoot "guard-$name"
            Copy-Item -LiteralPath $baselineEvidence -Destination $guardEvidence -Recurse
            $manifest = Invoke-EngineerJson "guard-$name" @('guard', $guardEvidence, (Join-Path $runRoot $name))
            $candidate.handIn = Get-HandInSummary $manifest
        }
        $winner = $comparison.candidates | Where-Object {
            $_.handIn.status -eq 'passed' -and $_.handIn.badOutputs -eq 0
        } | Select-Object -First 1
        if ($comparison.baseline.status -ne 'passed' -and $winner) {
            $comparison.selected = $winner.name
            $comparison.reason = 'candidate-passed-baseline-guard'
        }
    }
    $reportPath = Join-Path $runRoot 'comparison.json'
    [IO.File]::WriteAllText($reportPath, ($comparison | ConvertTo-Json -Depth 8))
    Write-Output $reportPath
} finally {
    Pop-Location
}
