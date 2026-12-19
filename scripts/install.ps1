param(
    [string]$Package = './gemini-chan-companion-0.1.3.tgz',
    [string]$Prefix = (Join-Path $env:LOCALAPPDATA 'GeminiChan\npm')
)

$ErrorActionPreference = 'Stop'
if (!(Get-Command node.exe -ErrorAction SilentlyContinue) -or !(Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    throw 'Install Node.js 22.14.0 or newer from nodejs.org, then run this script again.'
}
$version = [version](& node.exe -p 'process.versions.node')
if ($version -lt [version]'22.14.0') {
    throw 'Install Node.js 22.14.0 or newer from nodejs.org, then run this script again.'
}

$Package = $Package.TrimStart([char]0xFEFF)
if (!(Test-Path -LiteralPath $Package -PathType Leaf)) {
    throw 'Pass the downloaded release .tgz path, or run npm ci and npm pack first.'
}
& npm.cmd install --global --prefix $Prefix -- $Package
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$cli = Join-Path $Prefix 'gemini-chan-companion.cmd'
Write-Host "After pairing, stop setup with Ctrl+C and run:"
Write-Host "  & '$($cli.Replace("'", "''"))' service install"
& $cli setup
exit $LASTEXITCODE
