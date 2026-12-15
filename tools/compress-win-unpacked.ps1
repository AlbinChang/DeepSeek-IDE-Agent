[CmdletBinding()]
param(
    [ValidateSet('full', 'static', 'app')]
    [string]$Layer = 'full',
    [string]$Source,
    [string]$OutputDir,
    [ValidateRange(1, 1024)]
    [int]$VolumeSizeMB = 10,
    [ValidateRange(1, 64)]
    [int]$Threads = 8,
    [ValidateSet(32, 64, 128, 256, 512)]
    [int]$DictionaryMB = 256,
    [switch]$SkipVerify
)

$ErrorActionPreference = 'Stop'

$scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptRoot
$logPath = $null

function Resolve-SevenZip {
    $candidates = @(
        (Join-Path $repoRoot 'tools\7z\7z.exe'),
        (Join-Path $repoRoot 'tools\7z\7za.exe'),
        (Join-Path $repoRoot 'tools\7z\7zr.exe'),
        (Join-Path $env:ProgramFiles '7-Zip\7z.exe'),
        (Join-Path ${env:ProgramFiles(x86)} '7-Zip\7z.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\7-Zip\7z.exe')
    )

    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return $candidate
        }
    }

    foreach ($name in @('7z.exe', '7za.exe', '7zr.exe')) {
        $command = Get-Command $name -ErrorAction SilentlyContinue
        if ($command -and $command.Path) {
            return $command.Path
        }
    }

    return $null
}

function Install-Portable7zr {
    $destination = Join-Path $repoRoot 'tools\7z\7zr.exe'
    $destinationDir = Split-Path -Parent $destination

    if (-not (Test-Path -LiteralPath $destinationDir)) {
        New-Item -ItemType Directory -Path $destinationDir -Force | Out-Null
    }

    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $urls = @(
        'https://7-zip.org/a/7zr.exe',
        'https://www.7-zip.org/a/7zr.exe'
    )

    foreach ($url in $urls) {
        try {
            Write-Host "未找到 7-Zip，正在下载官方 7zr：$url" -ForegroundColor Yellow
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $destination -TimeoutSec 180
            if ((Get-Item -LiteralPath $destination).Length -ge 500000) {
                & $destination i *> $null
                if ($LASTEXITCODE -eq 0) {
                    return $destination
                }
            }
        }
        catch {
            Write-Warning "下载失败：$url；$($_.Exception.Message)"
        }
    }

    throw '未找到 7-Zip，且自动下载 7zr 失败。请安装 7-Zip，或把 7zr.exe 放到 tools\7z\ 后重试。'
}

try {
    if (-not $Source) {
        $Source = if ($Layer -eq 'full') {
            Join-Path $repoRoot 'electron\release\win-unpacked'
        }
        else {
            Join-Path $repoRoot "electron\release\layers\$Layer"
        }
    }
    if (-not $OutputDir) {
        $OutputDir = Join-Path $repoRoot 'electron\release\7z-package'
    }

    $Source = [IO.Path]::GetFullPath($Source).TrimEnd([char[]]@('\', '/'))
    $OutputDir = [IO.Path]::GetFullPath($OutputDir).TrimEnd([char[]]@('\', '/'))

    if (-not (Test-Path -LiteralPath $Source -PathType Container)) {
        throw "源目录不存在：$Source"
    }
    if ($Layer -eq 'full') {
        if (-not (Test-Path -LiteralPath (Join-Path $Source 'resources\app.asar') -PathType Leaf)) {
            throw "源目录不像完整的 win-unpacked：缺少 resources\app.asar。"
        }
        if (-not (Get-ChildItem -LiteralPath $Source -Filter '*.exe' -File -ErrorAction SilentlyContinue)) {
            throw "源目录根层没有 exe 文件，已拒绝压缩：$Source"
        }
    }
    else {
        # 分层包只含 resources 下的条目，解压到安装目录即可覆盖；没有 exe 属正常。
        if (-not (Test-Path -LiteralPath (Join-Path $Source 'resources') -PathType Container)) {
            throw "分层目录缺少 resources：$Source（先执行 pnpm --dir electron exec tsx scripts/pack-layers.ts）"
        }
        $layerManifest = Join-Path (Split-Path -Parent $Source) 'manifest.json'
        if (-not (Test-Path -LiteralPath $layerManifest -PathType Leaf)) {
            throw "分层目录缺少层清单：$layerManifest"
        }
    }
    if (
        $OutputDir.Equals($Source, [StringComparison]::OrdinalIgnoreCase) -or
        $OutputDir.StartsWith($Source + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
    ) {
        throw "输出目录不能等于源目录或位于源目录内部：$OutputDir"
    }

    $sourceStat = Get-ChildItem -LiteralPath $Source -Recurse -File | Measure-Object -Property Length -Sum
    $sourceBytes = [int64]$sourceStat.Sum
    if ($sourceBytes -le 0) {
        throw "源目录为空：$Source"
    }

    $driveRoot = [IO.Path]::GetPathRoot($OutputDir)
    if ($driveRoot) {
        $driveInfo = New-Object System.IO.DriveInfo -ArgumentList $driveRoot
        if ($driveInfo.AvailableFreeSpace -lt [int64]($sourceBytes * 0.5)) {
            throw "输出磁盘可用空间不足，至少需要约 $([math]::Round($sourceBytes * 0.5 / 1MB, 0)) MiB。"
        }
    }

    $sevenZip = Resolve-SevenZip
    if (-not $sevenZip) {
        $sevenZip = Install-Portable7zr
    }

    # 7zr is commonly x86; keep its memory footprint below the 32-bit limit.
    if ([IO.Path]::GetFileName($sevenZip) -ieq '7zr.exe') {
        if ($DictionaryMB -gt 64) {
            Write-Warning '7zr 为 x86 精简版，字典自动降为 64 MiB，避免内存分配失败。'
            $DictionaryMB = 64
        }
        if ($Threads -gt 4) {
            Write-Warning '7zr 为 x86 精简版，线程数自动降为 4。'
            $Threads = 4
        }
    }

    if (-not (Test-Path -LiteralPath $OutputDir)) {
        New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
    }

    $archiveName = if ($Layer -eq 'full') { 'win-unpacked' } else { "layers-$Layer" }
    $archiveBase = Join-Path $OutputDir "$archiveName.7z"
    $oldOutputs = Get-ChildItem -LiteralPath $OutputDir -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -eq "$archiveName.7z" -or $_.Name -like "$archiveName.7z.*" }

    if ($oldOutputs) {
        Write-Host '清理上次脚本生成的旧分卷...' -ForegroundColor Yellow
        $oldOutputs | Remove-Item -Force
    }

    $logPath = Join-Path $OutputDir 'compress.log'
    # 分层包以层目录为根（归档内直接是 resources\...），解压到安装目录即可覆盖；
    # 完整包保持原行为（归档内是 win-unpacked\...）。
    $addTarget = if ($Layer -eq 'full') { $Source } else { '*' }
    $sevenZipArgs = @(
        'a',
        '-t7z',
        '-mx=9',
        "-m0=lzma2:d${DictionaryMB}m:fb273:mc=1000",
        '-ms=on',
        "-mmt=$Threads",
        "-v${VolumeSizeMB}m",
        '-bso0',
        '-bsp1',
        '-y',
        $archiveBase,
        $addTarget
    )

    Write-Host '开始压缩生产包...' -ForegroundColor Cyan
    Write-Host ("  层：{0}" -f $Layer)
    Write-Host ("  源目录：{0}" -f $Source)
    Write-Host ("  输出：{0}" -f $archiveBase)
    Write-Host ("  参数：LZMA2 {0} MiB 字典 / 固实块 / {1} 线程 / {2} MiB 分卷" -f $DictionaryMB, $Threads, $VolumeSizeMB)
    Write-Host ''

    $transcriptStarted = $false
    try {
        Start-Transcript -Path $logPath -Force | Out-Null
        $transcriptStarted = $true
    }
    catch {
        Write-Warning "无法写入压缩日志：$($_.Exception.Message)"
    }

    $startedAt = Get-Date
    if ($Layer -ne 'full') {
        Push-Location -LiteralPath $Source
        try {
            & $sevenZip @sevenZipArgs
            $exitCode = $LASTEXITCODE
        }
        finally {
            Pop-Location
        }
    }
    else {
        & $sevenZip @sevenZipArgs
        $exitCode = $LASTEXITCODE
    }
    $elapsedSeconds = ((Get-Date) - $startedAt).TotalSeconds

    if ($transcriptStarted) {
        try { Stop-Transcript | Out-Null } catch { }
    }

    if ($null -eq $exitCode) {
        $exitCode = 1
    }
    if ($exitCode -ne 0) {
        throw "7-Zip 压缩失败，退出码 $exitCode。日志：$logPath"
    }

    $volumes = @(
        Get-ChildItem -LiteralPath $OutputDir -File |
            Where-Object { $_.Name -match "^$([regex]::Escape($archiveName))\.7z\.\d+$" } |
            Sort-Object Name
    )
    if ($volumes.Count -eq 0) {
        throw "压缩结束但未找到 $archiveName.7z.001 等分卷。"
    }

    $archiveBytes = [int64](($volumes | Measure-Object -Property Length -Sum).Sum)
    $expectedVolumeBytes = [int64]$VolumeSizeMB * 1048576

    for ($i = 0; $i -lt ($volumes.Count - 1); $i++) {
        if ($volumes[$i].Length -ne $expectedVolumeBytes) {
            throw "分卷大小异常：$($volumes[$i].Name) 为 $($volumes[$i].Length) 字节，预期 $expectedVolumeBytes 字节。"
        }
    }
    if ($volumes[$volumes.Count - 1].Length -gt $expectedVolumeBytes) {
        throw "最后一个分卷超过 $VolumeSizeMB MiB：$($volumes[$volumes.Count - 1].Name)"
    }

    if (-not $SkipVerify) {
        Write-Host ''
        Write-Host '校验 7z 完整性（会读取全部分卷）...' -ForegroundColor Cyan
        & $sevenZip t $volumes[0].FullName
        if ($LASTEXITCODE -ne 0) {
            throw "7z 完整性校验失败，退出码 $LASTEXITCODE。日志：$logPath"
        }
    }

    $fileSuffix = if ($Layer -eq 'full') { '' } else { "-layers-$Layer" }
    $hashPath = Join-Path $OutputDir "SHA256SUMS$fileSuffix.txt"
    $hashLines = New-Object System.Collections.Generic.List[string]
    foreach ($volume in $volumes) {
        $hash = (Get-FileHash -LiteralPath $volume.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        $hashLines.Add("$hash  $($volume.Name)")
    }
    [IO.File]::WriteAllLines($hashPath, [string[]]$hashLines, (New-Object System.Text.UTF8Encoding($false)))

    $ratio = [math]::Round(($archiveBytes / $sourceBytes) * 100, 2)
    $sevenZipVersion = (Get-Item -LiteralPath $sevenZip).VersionInfo.FileVersion
    $buildInfoPath = Join-Path $OutputDir "build-info$fileSuffix.txt"
    $manifestSidecar = $null
    if ($Layer -ne 'full') {
        # 层清单随包留存，便于核对「这批文件对应哪次构建」。
        $manifestSidecar = Join-Path $OutputDir "$archiveName-manifest.json"
        Copy-Item -LiteralPath (Join-Path (Split-Path -Parent $Source) 'manifest.json') -Destination $manifestSidecar -Force
    }
    $buildInfo = @(
        "Generated: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
        "Layer: $Layer"
        "Source: $Source"
        "SourceBytes: $sourceBytes"
        "ArchiveBytes: $archiveBytes"
        "CompressionRatio: $ratio%"
        "Volumes: $($volumes.Count)"
        "VolumeSizeMiB: $VolumeSizeMB"
        "ElapsedSeconds: $([math]::Round($elapsedSeconds, 1))"
        "SevenZip: $sevenZip ($sevenZipVersion)"
        "Parameters: -mx=9 -m0=lzma2:d${DictionaryMB}m:fb273:mc=1000 -ms=on -mmt=$Threads -v${VolumeSizeMB}m"
    ) + @(if ($manifestSidecar) { "LayerManifest: $manifestSidecar" })
    Set-Content -LiteralPath $buildInfoPath -Value $buildInfo -Encoding UTF8

    Write-Host ''
    Write-Host '压缩与校验完成。' -ForegroundColor Green
    Write-Host ("  层：{0}" -f $Layer)
    Write-Host ("  源目录大小：{0:N2} MiB" -f ($sourceBytes / 1MB))
    Write-Host ("  压缩后大小：{0:N2} MiB" -f ($archiveBytes / 1MB))
    Write-Host ("  压缩率：{0:N2}%（相对源目录）" -f $ratio)
    Write-Host ("  分卷数量：{0} 个（每卷 {1} MiB）" -f $volumes.Count, $VolumeSizeMB)
    Write-Host ("  耗时：{0:N1} 秒" -f $elapsedSeconds)
    Write-Host ("  输出目录：{0}" -f $OutputDir)
    Write-Host ("  哈希清单：{0}" -f $hashPath)
    Write-Host ("  构建信息：{0}" -f $buildInfoPath)
    exit 0
}
catch {
    if ($logPath -and (Test-Path -LiteralPath $logPath)) {
        Write-Host ("压缩日志：{0}" -f $logPath) -ForegroundColor Yellow
    }
    Write-Host ("压缩失败：{0}" -f $_.Exception.Message) -ForegroundColor Red
    exit 1
}
