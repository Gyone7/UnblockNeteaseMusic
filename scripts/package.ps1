param(
	[string]$Output = ""
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$stamp = Get-Date -Format 'yyyyMMdd'
$name = "UnblockNeteaseMusic-lx-$version-$stamp"
$stage = Join-Path $env:TEMP $name

if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Path $stage | Out-Null

# Never ship: secrets, paid LX source scripts, local backups, or build output.
$exclude = @('.git', '.qoder', '.agents', 'sources', 'source', 'certs', '_backup', 'backup', 'backups', '.deploy-backups', '.design-backups', 'docs', 'release', 'node_modules', 'dist', '.idea', '.vscode')

# .env.example is the only environment file allowed in public packages.
Get-ChildItem $root -Force | Where-Object {
	$exclude -notcontains $_.Name -and
		($_.Name -notlike '.env*' -or $_.Name -eq '.env.example') -and
		$_.Name -notlike '*.log' -and $_.Name -notlike '*.tgz' -and $_.Name -notlike '*.zip' -and
		$_.Name -notlike '*.key' -and $_.Name -notlike '*.pem' -and
		$_.Name -notlike '*.pfx' -and $_.Name -notlike '*.p12' -and
		$_.Name -notlike '*.crt' -and $_.Name -notlike '*.csr' -and $_.Name -notlike '*.srl' -and
		$_.Name -notlike 'debug-*' -and $_.Name -notlike 'diag-*' -and
		$_.Name -notlike '*-out.txt' -and $_.Name -notlike '*-err.txt'
} | ForEach-Object {
	Copy-Item -LiteralPath $_.FullName -Destination $stage -Recurse -Force
}

# Keep only the public OpenSSL templates needed to generate runtime certificates.
$certTemplates = Join-Path $root 'certs'
if (Test-Path $certTemplates) {
	$stageCerts = Join-Path $stage 'certs'
	New-Item -ItemType Directory -Path $stageCerts | Out-Null
	Get-ChildItem $certTemplates -Filter '*.cnf' -File | ForEach-Object {
		Copy-Item -LiteralPath $_.FullName -Destination $stageCerts -Force
	}
}

# Notes for whoever unzips the package.
$notes = Join-Path $root 'release\说明.md'
if (Test-Path $notes) { Copy-Item -LiteralPath $notes -Destination (Join-Path $stage 'PACKAGE.md') -Force }

$release = Join-Path $root 'release'
if (-not (Test-Path $release)) { New-Item -ItemType Directory -Path $release | Out-Null }
$zip = if ($Output) { $Output } else { Join-Path $release "$name.zip" }
$zip = [IO.Path]::GetFullPath($zip)
$zipDir = [IO.Path]::GetDirectoryName($zip)
if (-not (Test-Path $zipDir)) { New-Item -ItemType Directory -Path $zipDir | Out-Null }
if (Test-Path $zip) { Remove-Item $zip -Force }

Compress-Archive -Path $stage -DestinationPath $zip -CompressionLevel Optimal

$hash = (Get-FileHash $zip -Algorithm SHA256).Hash
$text = "$([IO.Path]::GetFileName($zip))  SHA256 $hash"
# Keep the checksum next to the selected artifact, including custom -Output paths.
[IO.File]::WriteAllText((Join-Path $zipDir 'checksums.txt'), $text, [Text.UTF8Encoding]::new($false))

Remove-Item $stage -Recurse -Force
Write-Output "package: $zip"
Write-Output "sha256 : $hash"
