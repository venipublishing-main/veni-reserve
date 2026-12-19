#Requires -Version 7.4
[CmdletBinding()]
param([ValidateSet('Browser','Start','Preflight','Stop','Expiry','Verify','Review','Consume')]
      [string]$Mode='Start')
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true
Set-Location (Resolve-Path "$PSScriptRoot/../../..")
$root=(Get-Location).Path
$state=Join-Path $root '.tmp/m631-running.txt'
$cli='node_modules/supabase/dist/supabase.js'
$env:SUPABASE_EXPERIMENTAL_STACK='0'
$env:WRANGLER_SEND_METRICS='false'
function Read-PreviewSecret([string]$duty) {
    $s=Read-Host "Independent $duty officer - enter a unique synthetic passphrase (12+ characters)" -MaskInput
    if ($s.Length -lt 12) {throw 'Choose a longer disposable passphrase'}
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($s))).ToLowerInvariant()
}
function Get-PreviewStack {
    $name=(Get-Content -LiteralPath $state -Raw).Trim()
    if ($name -cnotmatch '^preview-[a-zA-Z0-9]{6}$') {throw 'Unexpected preview marker'}
    $dir=Join-Path $root ".tmp/$name/reserve-m32"
    if ((Get-Content "$dir/supabase/config.toml")[0] -cne 'project_id = "reserve_m629_local"') {throw 'Unexpected project'}
    $dir
}
if ($Mode -in 'Verify','Review','Consume') {
    $dir=Get-PreviewStack
    $login='m629_'+$Mode.ToLowerInvariant()
    $receipts=Join-Path $dir $login
    [void][IO.Directory]::CreateDirectory($receipts)
    $profile=Join-Path $receipts 'connection.json'
    @{host='localhost';port=62922;user=$login;caFile='.tmp/m630-officer-ca.pem';receiptsDir=$receipts} |
        ConvertTo-Json | Set-Content -LiteralPath $profile
    $env:PGPASSWORD=Read-PreviewSecret $Mode
    try {node operations/commercial/officer.mjs $profile} finally {Remove-Item Env:PGPASSWORD}
    exit
}
foreach ($cmd in 'git','docker','node','python','corepack','npm') {Get-Command $cmd | Out-Null}
python -c "import sys; assert sys.version_info.major == 3, 'Use Python 3'"
if ((node -p 'process.versions.node.split(".")[0]') -ne '24') {throw 'Use Node 24'}
$endpoint=docker context inspect --format '{{.Endpoints.docker.Host}}'
if ($env:DOCKER_HOST -or $endpoint -notmatch '^npipe:/+[.]/pipe/(docker_engine|dockerDesktopLinuxEngine)$') {throw 'Use local Docker Desktop with its named pipe'}
node -e "const r=require('node:child_process').spawnSync('docker',['info','--format','{{.OSType}}'],{timeout:12000,encoding:'utf8',windowsHide:true});if(r.status!==0||r.stdout.trim()!=='linux')throw Error('Docker Desktop Linux engine unavailable or timed out')"
function Stop-ReservePreview {
    $dir=Get-PreviewStack
    node $cli stop --workdir $dir --no-backup
    Remove-Item -LiteralPath $state
}
if ($Mode -eq 'Stop') {Stop-ReservePreview; exit}
if ((Test-Path $state) -or (Test-Path '.dev.vars') -or
    (docker ps -aq --filter name=reserve_m629_local) -or (docker volume ls -q --filter name=reserve_m629_local)) {
    throw 'An existing preview, project volume or .dev.vars is present. Follow the recovery guide first.'
}
if (-not (Get-Command openssl -ErrorAction SilentlyContinue)) {
    $env:Path=(Join-Path (Split-Path (Get-Command git.exe).Source) '../usr/bin')+';'+$env:Path
}
openssl version
if (-not ((@($env:ProgramFiles,${env:ProgramFiles(x86)},$env:LOCALAPPDATA) | Where-Object {
    Test-Path (Join-Path $_ 'Microsoft/Edge/Application/msedge.exe')
}))) {throw 'Microsoft Edge is required'}
foreach ($port in 62920,62921,62922,62931,62932) {
    $listener=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,$port)
    try {$listener.Start()} finally {$listener.Stop()}
}
git cat-file -e '4fed5e5a253ee04dcdcd9d99f2b0844bede637de^{commit}'
git rev-parse HEAD
if ($Mode -eq 'Preflight') {Write-Host 'Local prerequisites available. Start checks the three source pins.'; exit}
function Get-PreviewSource([string]$folder,[string]$repo,[string]$pin) {
    $dir=Join-Path $root ".tmp/m631-$folder"
    if (-not (Test-Path $dir)) {
        git init --quiet $dir
        git -C $dir fetch --quiet --no-tags "https://github.com/venipublishing-main/$repo.git" $pin
        git -C $dir checkout --quiet --detach $pin
    }
    if ((git -C $dir rev-parse HEAD) -cne $pin -or (git -C $dir status --porcelain)) {throw "Check pinned source $dir"}
    $dir
}
$env:RESERVE_ACCOUNT_CHECKOUT=Get-PreviewSource website venipublishing-website 6678951395e3fec86b5eaf8103df342cbd1ee57d
$arcana=Get-PreviewSource arcana venipublishing-website-preview ae1c4929ce8d8aaa954eacfe9b4494bfb2924301
$env:RESERVE_COMMERCIAL_CHECKOUT=Get-PreviewSource commercial venipublishing-website 6c90adc88537e7a93ea7a4ed787f272e1ca34604
corepack pnpm install --frozen-lockfile
npm install --prefix .tmp/edge playwright@1.61.1 @supabase/supabase-js@2.119.0
$before=@(Get-ChildItem .tmp/preview-* -Directory -Name)
node local/workspace/installation/preview.mjs $env:RESERVE_ACCOUNT_CHECKOUT $arcana --prepare-only
$new=@(Get-ChildItem .tmp/preview-* -Directory -Name | Where-Object {$_ -notin $before})
if ($new.Count -ne 1) {throw 'Cannot identify a unique new preview'}
$stack=Join-Path $root ".tmp/$($new[0])/reserve-m32"
$config=Join-Path $stack 'supabase/config.toml'
$local=Get-Content -Raw -LiteralPath $config
if (!$local.StartsWith('project_id = "reserve_m32_local"')) {throw 'Unexpected source project'}
$local.Replace('reserve_m32_local','reserve_m629_local').Replace('5942','6292').Replace('5943','6293') | Set-Content -LiteralPath $config -NoNewline
node local/workspace/commercial/stage.mjs $stack $env:RESERVE_COMMERCIAL_CHECKOUT --release-candidate
[IO.File]::Open($state,'CreateNew').Close()
Set-Content -LiteralPath $state -Value $new[0]
try {
    node $cli start --workdir $stack -x realtime,storage-api,imgproxy,studio,postgres-meta,mailpit,edge-runtime,logflare,vector,supavisor > $null
    $option=if ($Mode -eq 'Browser') {'--browser'} else {'--expiry'}
    if ($Mode -eq 'Start') {
        $option='--human-walkthrough'
        foreach ($duty in 'VERIFY','REVIEW','CONSUME') {
            Set-Item "Env:M630_SYNTH_$($duty)_PASSWORD" (Read-PreviewSecret $duty)
        }
    }
    node local/workspace/commercial/accept.mjs $stack --release-candidate $option
} finally {
    foreach ($duty in 'VERIFY','REVIEW','CONSUME') {Remove-Item "Env:M630_SYNTH_$($duty)_PASSWORD" -ErrorAction SilentlyContinue}
    Stop-ReservePreview
}
