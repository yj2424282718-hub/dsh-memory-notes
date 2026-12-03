@echo off
rem Run the session digest (capture.mjs) and the distiller (distill.mjs).
rem The DeepSeek Harness (DSH) executable runs scripts as Node when ELECTRON_RUN_AS_NODE=1.
rem Set DSH_EXE to the full path of your DeepSeek Harness executable first.
setlocal

if "%DSH_EXE%"=="" (
  echo DSH_EXE is not set. Example:
  echo   set "DSH_EXE=C:\Path\To\DeepSeek Harness.exe"
  exit /b 1
)

set "MEMORY_DIR=%USERPROFILE%\.dsh\memory"
set ELECTRON_RUN_AS_NODE=1

"%DSH_EXE%" "%MEMORY_DIR%\tools\capture.mjs" --limit 40 --recent 5
"%DSH_EXE%" "%MEMORY_DIR%\tools\distill.mjs"
