Bundled 7-Zip command-line tools for offline one-click packaging.

1. 7za.exe (preferred)
   Version: 7-Zip (a) 25.01 (x64)
   Source: https://7-zip.org/a/7z2501-extra.7z (x64/7za.exe)
   SHA256: 574bb90d17732f3cc4145fd4ba12d8f29b9d63400881c0e6fe3110c88b0485de
   License: see License.txt

2. 7zr.exe (fallback)
   Version: 7-Zip (r) 26.04 (x86)
   Source: https://7-zip.org/a/7zr.exe
   SHA256: 256feca8e274e5da655e2a284fabafd9f554365eb164862089dacd4e8276d282
   License: Public domain (Igor Pavlov)

The PowerShell script prefers 7za.exe. If only 7zr.exe is available, it automatically
reduces dictionary size to 64 MiB and threads to 4 to avoid 32-bit memory failures.
No system-wide 7-Zip installation is required.
