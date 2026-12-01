@echo off
setlocal
pushd "%~dp0" || exit /b 1
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install Node.js v26 and try again.
  popd
  pause
  exit /b 1
)
set "NODE_USE_ENV_PROXY=1"
if "%HTTPS_PROXY%"=="" if "%HTTP_PROXY%"=="" (
  for /f "tokens=3" %%A in ('reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyEnable 2^>nul ^| findstr /i "ProxyEnable"') do set "WIN_PROXY_ON=%%A"
)
if /i "%WIN_PROXY_ON%"=="0x1" (
  for /f "tokens=2,*" %%A in ('reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyServer 2^>nul ^| findstr /i "ProxyServer"') do set "WIN_PROXY_RAW=%%B"
)
if not "%WIN_PROXY_RAW%"=="" (
  echo "%WIN_PROXY_RAW%" | findstr /i "://" >nul
  if errorlevel 1 (
    set "HTTP_PROXY=http://%WIN_PROXY_RAW%"
    set "HTTPS_PROXY=http://%WIN_PROXY_RAW%"
  ) else (
    set "HTTP_PROXY=%WIN_PROXY_RAW%"
    set "HTTPS_PROXY=%WIN_PROXY_RAW%"
  )
  set "NO_PROXY=localhost,127.0.0.1,::1"
)
node server.mjs --open
set "PICKER_EXIT_CODE=%ERRORLEVEL%"
popd
if not "%PICKER_EXIT_CODE%"=="0" pause
exit /b %PICKER_EXIT_CODE%
