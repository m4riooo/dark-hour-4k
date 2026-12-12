# Generates PWA PNG icons from the same visual language as public/icon.svg.
# Run from the repo root: powershell -ExecutionPolicy Bypass -File scripts/generate-icons.ps1
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$publicDir = Join-Path $PSScriptRoot '..\public'

function New-IconBitmap {
  param(
    [int]$Size,
    [bool]$Maskable
  )

  $bmp = [System.Drawing.Bitmap]::new($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

  # Full-bleed diagonal background (iOS/Android apply their own mask).
  $bgRect = [System.Drawing.Rectangle]::new(0, 0, $Size, $Size)
  $bgBrush = [System.Drawing.Drawing2D.LinearGradientBrush]::new(
    $bgRect,
    [System.Drawing.Color]::FromArgb(255, 3, 9, 28),
    [System.Drawing.Color]::FromArgb(255, 0, 216, 255),
    [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal
  )
  $blend = [System.Drawing.Drawing2D.ColorBlend]::new(3)
  $blend.Colors = [System.Drawing.Color[]]@(
    [System.Drawing.Color]::FromArgb(255, 3, 9, 28),
    [System.Drawing.Color]::FromArgb(255, 8, 36, 89),
    [System.Drawing.Color]::FromArgb(255, 0, 216, 255)
  )
  $blend.Positions = [float[]]@(0.0, 0.6, 1.0)
  $bgBrush.InterpolationColors = $blend
  $g.FillRectangle($bgBrush, $bgRect)

  # Design space is 512x512; maskable icons keep content inside the safe zone.
  $contentScale = if ($Maskable) { 0.86 } else { 1.0 }
  $scale = ($Size / 512.0) * $contentScale
  $pad = ($Size - (512.0 * $scale)) / 2.0
  $g.Transform = [System.Drawing.Drawing2D.Matrix]::new($scale, 0, 0, $scale, $pad, $pad)

  # Cyan slash behind the moon.
  $slashPts = [System.Drawing.PointF[]]@(
    [System.Drawing.PointF]::new(36, 410),
    [System.Drawing.PointF]::new(476, 120),
    [System.Drawing.PointF]::new(476, 205),
    [System.Drawing.PointF]::new(36, 472)
  )
  $slashBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(56, 0, 229, 255))
  $g.FillPolygon($slashBrush, $slashPts)

  # Moon (green -> cyan gradient) with a dark cutout.
  $moonRect = [System.Drawing.RectangleF]::new(126, 94, 284, 284)
  $moonBrush = [System.Drawing.Drawing2D.LinearGradientBrush]::new(
    $moonRect,
    [System.Drawing.Color]::FromArgb(255, 132, 255, 159),
    [System.Drawing.Color]::FromArgb(255, 0, 229, 255),
    [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal
  )
  $g.FillEllipse($moonBrush, $moonRect)

  $cutoutBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(255, 5, 19, 54))
  $g.FillEllipse($cutoutBrush, [System.Drawing.RectangleF]::new(196, 86, 236, 236))

  # White speed slash.
  $whitePts = [System.Drawing.PointF[]]@(
    [System.Drawing.PointF]::new(108, 358),
    [System.Drawing.PointF]::new(418, 176),
    [System.Drawing.PointF]::new(382, 258),
    [System.Drawing.PointF]::new(148, 392)
  )
  $whiteBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::White)
  $g.FillPolygon($whiteBrush, $whitePts)

  # "DH 4K" wordmark.
  $font = [System.Drawing.Font]::new(
    'Arial Black',
    76,
    [System.Drawing.FontStyle]::Bold -bor [System.Drawing.FontStyle]::Italic,
    [System.Drawing.GraphicsUnit]::Pixel
  )
  $textBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(255, 0, 229, 255))
  $g.DrawString('DH 4K', $font, $textBrush, 76, 366)

  $font.Dispose()
  $textBrush.Dispose()
  $whiteBrush.Dispose()
  $cutoutBrush.Dispose()
  $moonBrush.Dispose()
  $slashBrush.Dispose()
  $bgBrush.Dispose()
  $g.Dispose()

  return $bmp
}

$targets = @(
  @{ Name = 'icon-512.png'; Size = 512; Maskable = $false },
  @{ Name = 'icon-192.png'; Size = 192; Maskable = $false },
  @{ Name = 'apple-touch-icon.png'; Size = 180; Maskable = $false },
  @{ Name = 'icon-maskable-512.png'; Size = 512; Maskable = $true }
)

foreach ($target in $targets) {
  $bmp = New-IconBitmap -Size $target.Size -Maskable $target.Maskable
  $path = Join-Path $publicDir $target.Name
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Host "Generated $($target.Name) ($($target.Size)x$($target.Size))"
}
