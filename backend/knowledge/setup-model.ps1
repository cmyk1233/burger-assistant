param([switch]$Cpu)

$ErrorActionPreference = 'Stop'
$burgerRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$burgerData = if ($env:BURGER_DATA_DIR) { $env:BURGER_DATA_DIR } else { Join-Path $burgerRoot 'data' }
$burgerModel = Join-Path $burgerData 'model'
New-Item -ItemType Directory -Path $burgerModel -Force | Out-Null

function Receive-BurgerAsset([string]$Url, [string]$Path, [string]$Digest) {
    if ((Test-Path -LiteralPath $Path) -and (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $Digest) {
        return
    }
    $burgerPartial = $Path + '.part'
    if (!(Test-Path -LiteralPath $burgerPartial) -or (Get-FileHash -LiteralPath $burgerPartial -Algorithm SHA256).Hash -ne $Digest) {
        curl.exe --location --fail --retry 3 --connect-timeout 20 --speed-limit 65536 --speed-time 30 --continue-at - --output $burgerPartial $Url
        if ($LASTEXITCODE -ne 0) { throw "Could not download $(Split-Path $Path -Leaf). Run this script again to resume." }
    }
    if ((Get-FileHash -LiteralPath $burgerPartial -Algorithm SHA256).Hash -ne $Digest) {
        throw "The downloaded file failed verification: $burgerPartial"
    }
    Move-Item -LiteralPath $burgerPartial -Destination $Path -Force
}

$burgerVariant = if ($Cpu) { 'cpu' } else { 'vulkan' }
$burgerRuntimeName = "llama-b13774-bin-win-$burgerVariant-x64.zip"
$burgerRuntimeDigest = if ($Cpu) {
    '90e0a1b057f81dede63ac31f82303a29510fca85ab6d0c5c428aa600c05405e7'
} else {
    '0c2e37166d739db7231e2c610e7450e7325f08d4c22a766fc36d9194f467776a'
}
$burgerArchive = Join-Path $burgerModel $burgerRuntimeName
Receive-BurgerAsset "https://github.com/ggml-org/llama.cpp/releases/download/b13774/$burgerRuntimeName" $burgerArchive $burgerRuntimeDigest
Expand-Archive -LiteralPath $burgerArchive -DestinationPath (Join-Path $burgerModel 'runtime') -Force

Receive-BurgerAsset 'https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf?download=true' `
    (Join-Path $burgerModel 'Qwen3-4B-Q4_K_M.gguf') `
    '7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5'

Receive-BurgerAsset 'https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/main/nomic-embed-text-v1.5.Q4_K_M.gguf?download=true' `
    (Join-Path $burgerModel 'nomic-embed-text-v1.5.Q4_K_M.gguf') `
    'd4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac'

Write-Output "Burger’s local model is ready in $burgerModel."
