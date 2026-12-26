$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$source = Join-Path $repo 'native\handoff'
$build = Join-Path $source 'build'
$bin = Join-Path $source 'bin'
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (!(Test-Path -LiteralPath $vswhere)) { throw 'Missing vswhere.exe. Install Visual Studio Build Tools with Desktop development with C++ and Windows SDK 10.0.26100 or newer.' }
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) { throw 'No MSVC x64 toolchain found. Install the Visual Studio Desktop development with C++ workload.' }
$vcvars = Join-Path ($vs | Select-Object -First 1) 'VC\Auxiliary\Build\vcvars64.bat'
if (!(Test-Path -LiteralPath $vcvars)) { throw "Missing MSVC environment script: $vcvars" }
if (!(Get-Command cmake -ErrorAction SilentlyContinue)) { throw 'CMake is missing from PATH. Install CMake 3.20 or newer.' }
$conpty = Join-Path $repo 'node_modules\node-pty\third_party\conpty\1.23.251008001\win10-x64\conpty.dll'
if (!(Test-Path -LiteralPath $conpty)) { throw "Missing node-pty ConPTY runtime: $conpty. Install the repository dependencies first." }
New-Item -ItemType Directory -Force -Path $build,$bin | Out-Null
# Capture vcvars' environment without allowing paths to become command text.
$env:LOOKOUT_VCVARS = $vcvars
$env:Path = (Split-Path -Parent $vswhere) + ';' + $env:Path
try {
  $environment = & $env:ComSpec /d /s /c '""%LOOKOUT_VCVARS%" >nul && set"'
  if ($LASTEXITCODE -ne 0) { throw 'vcvars64.bat failed to initialize the MSVC environment.' }
  foreach ($line in $environment) {
    if ($line -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1], $matches[2], 'Process') }
  }
} finally { Remove-Item Env:LOOKOUT_VCVARS -ErrorAction SilentlyContinue }
if (!(Get-Command midl.exe -ErrorAction SilentlyContinue)) { throw 'midl.exe is missing. Install Windows SDK 10.0.26100 or newer and its desktop C++ tools.' }
& cmake -S $source -B $build -G 'NMake Makefiles' -DCMAKE_BUILD_TYPE=Release
if ($LASTEXITCODE -ne 0) { throw 'Native handoff CMake configuration failed.' }
& cmake --build $build
if ($LASTEXITCODE -ne 0) { throw 'Native handoff compilation failed.' }
Copy-Item -LiteralPath $conpty -Destination (Join-Path $bin 'conpty.dll') -Force
Write-Host "Native handoff binaries: $bin"

# The utility process uses a small Node-API addon to read Windows environment
# values off its event loop. The ABI is shared by Node and Electron.
$registry = Join-Path $repo 'native\environment'
$nodeGyp = Join-Path $repo 'node_modules\node-gyp\bin\node-gyp.js'
& node $nodeGyp rebuild "--directory=$registry" --arch=x64
if ($LASTEXITCODE -ne 0) { throw 'Native environment reader compilation failed.' }
$testDir = Join-Path $registry 'build'
Push-Location -LiteralPath $testDir
try {
  & cl.exe /nologo /std:c++17 /EHsc /W4 /WX /utf-8 /MT /Fe:registry-test.exe (Join-Path $registry 'registry.test.cpp') Advapi32.lib
  if ($LASTEXITCODE -ne 0) { throw 'Native environment test compilation failed.' }
  & (Join-Path $testDir 'registry-test.exe')
  if ($LASTEXITCODE -ne 0) { throw 'Native environment tests failed.' }
} finally {
  Pop-Location
}

# Backport the native handle-table lock to the synchronous node-pty API.
# Patch a generated copy only. Node-pty prefers build/Release, where its
# postinstall also puts the matching conpty.dll and OpenConsole.exe.
$pty = Join-Path $repo 'node_modules\node-pty'
$shim = Join-Path $repo 'native\conpty'
$generated = Join-Path $shim 'generated'
$sourceFile = Join-Path $pty 'src\win\conpty.cc'
$sourceHash = & node -p "require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync(process.argv[1])).digest('hex')" $sourceFile
if ((Get-Content -Raw -LiteralPath (Join-Path $pty 'package.json') | ConvertFrom-Json).version -ne '1.1.0' -or
    $sourceHash -ne '52c893b689ab3210c0961e2a6aa805a82350003767b21069b164926b5becd4e2') {
  throw 'The node-pty source changed. Review the ConPTY lock patch before packaging.'
}
New-Item -ItemType Directory -Force -Path $generated | Out-Null
Copy-Item -LiteralPath $sourceFile -Destination (Join-Path $generated 'conpty.cc') -Force
& git -C $repo -c core.autocrlf=false apply --no-index --directory=native/conpty/generated native/conpty/node-pty-1.1.0.patch
if ($LASTEXITCODE -ne 0) { throw 'ConPTY lock patch failed.' }
& node $nodeGyp rebuild "--directory=$shim" --arch=x64
if ($LASTEXITCODE -ne 0) { throw 'ConPTY bridge compilation failed.' }
$runtime = Join-Path $pty 'build\Release'
foreach ($file in 'conpty.dll', 'OpenConsole.exe') {
  if (!(Test-Path -LiteralPath (Join-Path $runtime "conpty\$file"))) { throw "Missing node-pty runtime: $file. Run npm ci." }
}
Copy-Item -LiteralPath (Join-Path $shim 'build\Release\conpty.node') -Destination $runtime -Force
