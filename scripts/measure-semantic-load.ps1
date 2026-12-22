# Run only against an isolated, migrated PostgreSQL container with no other data.
param(
    [Parameter(Mandatory)][string]$Container,
    [Parameter(Mandatory)][int]$JavaProcessId,
    [int]$Port = 19475
)
$ErrorActionPreference = 'Stop'
if ((Get-Process -Id $JavaProcessId).ProcessName -ne 'java') { throw 'Expected a Java process' }
foreach ($size in 1000, 10000, 100000) {
    $project = Get-Content (Join-Path $PSScriptRoot 'seed-semantic-benchmark.sql') |
        docker exec -i $Container psql -U postgres -q -v size=$size | Select-Object -Last 1
    if ($LASTEXITCODE -ne 0 -or !$project) { throw 'Cannot create benchmark project' }
    $job = Start-Job -ScriptBlock {
        param($scriptPath, $id, $n, $portNumber)
        $env:SDDP_TEST_ORIGIN = "http://127.0.0.1:$portNumber"
        node $scriptPath $id payment $n 100 1
        if ($LASTEXITCODE -ne 0) { throw 'REST benchmark failed' }
    } -ArgumentList (Join-Path $PSScriptRoot 'benchmark-semantic-rest.mjs'), $project, $size, $Port
    try {
        $peak = 0L
        while ($job.State -in 'NotStarted', 'Running') {
            $peak = [Math]::Max($peak, (Get-Process -Id $JavaProcessId).WorkingSet64)
            Start-Sleep -Milliseconds 200
        }
        $result = Receive-Job $job -ErrorAction Stop | ConvertFrom-Json
        $result | Add-Member -NotePropertyName peakWorkingSetMiB -NotePropertyValue ([Math]::Round($peak/1MB,1))
        $result | ConvertTo-Json -Compress
    } finally {
        Remove-Job $job -Force
    }
}
