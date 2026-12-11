# Creates the dedicated Python environment for the embedded Blender (bpy) worker.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File tools\setup-blender-venv.ps1
# Requires: Python 3.13 on PATH (bpy 5.2.x requires Python ==3.13.*) and network access for pip.
# Idempotent: re-running with an existing venv only verifies the installed bpy.
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$venv = Join-Path $projectRoot 'tools\blender-venv'
$python = Join-Path $venv 'Scripts\python.exe'
if (-not (Test-Path $python)) {
    Write-Host "Creating venv: $venv"
    python -m venv $venv
}
Write-Host 'Installing bpy==5.2.2 ...'
& $python -m pip install 'bpy==5.2.2'
& $python -c "import bpy; print('bpy', bpy.app.version_string)"
if ($LASTEXITCODE -ne 0) { throw "bpy import failed (exit $LASTEXITCODE)" }
Write-Host "OK: $python"
