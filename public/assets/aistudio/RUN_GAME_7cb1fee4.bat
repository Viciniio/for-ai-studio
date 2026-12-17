@echo off
setlocal EnableExtensions
cd /d "%~dp0"
call :find_python
if not defined PYTHON_EXE (
  echo ERROR: Python 3 was not found.
  echo Install Python 3 or add python.exe to PATH.
  pause
  exit /b 1
)

echo.
echo Connect-5 V16 - Gravity Strategic Learner
echo Python: %PYTHON_EXE%

echo [1/2] Preparing the native C++ search (optional)...
"%PYTHON_EXE%" build_native_assets.py >nul 2>&1
if errorlevel 1 echo WARNING: N-tuple pattern export failed; Python fallback will be used.
call :find_gxx
if defined GXX_EXE (
  echo C++ compiler: %GXX_EXE%
  for %%I in ("%GXX_EXE%") do set "PATH=%%~dpI;%PATH%"
  "%GXX_EXE%" -O3 -DNDEBUG -std=c++17 -pipe gravity_native_engine.cpp -o gravity_native_engine.exe
  if errorlevel 1 (
    if exist gravity_native_engine.exe del /q gravity_native_engine.exe
    echo WARNING: Native build failed. The game will use the Python search fallback.
  ) else (
    echo Native C++ search built successfully.
  )
) else (
  echo No g++ found. The game will use the Python search fallback.
)

echo.
echo Keep this window open while playing.
echo Browser: http://127.0.0.1:8765
echo.
"%PYTHON_EXE%" server.py
if errorlevel 1 (
  echo.
  echo The game server stopped with an error.
  pause
)
endlocal
exit /b

:find_python
set "PYTHON_EXE="
for %%P in (python.exe python3.exe) do (
  for /f "delims=" %%Q in ('where %%P 2^>nul') do if not defined PYTHON_EXE set "PYTHON_EXE=%%Q"
)
for %%D in ("%LocalAppData%\Python\pythoncore-3.15-64" "%LocalAppData%\Programs\Python\Python315" "%LocalAppData%\Programs\Python\Python314" "%LocalAppData%\Programs\Python\Python313" "%LocalAppData%\Programs\Python\Python312" "%LocalAppData%\Programs\Python\Python311" "%ProgramFiles%\Python315" "%ProgramFiles%\Python314" "%ProgramFiles%\Python313" "%ProgramFiles%\Python312" "%ProgramFiles%\Python311") do (
  if not defined PYTHON_EXE if exist "%%~D\python.exe" set "PYTHON_EXE=%%~D\python.exe"
)
goto :eof

:find_gxx
set "GXX_EXE="
for /f "delims=" %%Q in ('where g++.exe 2^>nul') do if not defined GXX_EXE set "GXX_EXE=%%Q"
for %%D in ("C:\msys64\ucrt64\bin" "C:\msys64\mingw64\bin" "%USERPROFILE%\msys64\ucrt64\bin" "%ProgramFiles%\msys64\ucrt64\bin" "%LocalAppData%\msys64\ucrt64\bin") do (
  if not defined GXX_EXE if exist "%%~D\g++.exe" set "GXX_EXE=%%~D\g++.exe"
)
goto :eof
