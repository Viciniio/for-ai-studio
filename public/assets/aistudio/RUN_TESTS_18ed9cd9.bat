@echo off
setlocal EnableExtensions
cd /d "%~dp0"
call :find_python
if not defined PYTHON_EXE (
  echo ERROR: Python 3 was not found.
  pause
  exit /b 1
)
echo [1/4] Preparing optional native C++ search...
"%PYTHON_EXE%" build_native_assets.py
call :find_gxx
if defined GXX_EXE (
  echo Building native search with %GXX_EXE%
  for %%I in ("%GXX_EXE%") do set "PATH=%%~dpI;%PATH%"
  "%GXX_EXE%" -O3 -DNDEBUG -std=c++17 -pipe gravity_native_engine.cpp -o gravity_native_engine.exe
  if errorlevel 1 (
    if exist gravity_native_engine.exe del /q gravity_native_engine.exe
    echo WARNING: native build failed; Python fallback tests will be used.
  )
) else (
  echo g++ was not found; native-specific tests will be skipped.
)

echo.
echo [2/4] Testing playable V16 engine, native bridge, training and server...
"%PYTHON_EXE%" -m py_compile gravity_brain.py gravity_search.py gravity_native.py server.py train_ai.py arena.py build_native_assets.py test_gravity_brain.py test_train_ai.py test_server_integration.py test_native_engine.py
if errorlevel 1 goto failed
"%PYTHON_EXE%" -m unittest -v test_gravity_brain.py test_train_ai.py test_server_integration.py test_native_engine.py
if errorlevel 1 goto failed

echo.
echo [3/4] Testing independent Win-Policy Forge QBF track...
pushd research\win_policy_forge
"%PYTHON_EXE%" -m py_compile game.py qbf_encoder.py qdimacs_audit.py run_qbf_cert.py test_qbf_encoder.py test_rules_differential.py test_qdimacs_audit.py
if errorlevel 1 goto failed_pop
"%PYTHON_EXE%" -m unittest -v test_qbf_encoder.py test_rules_differential.py test_qdimacs_audit.py
if errorlevel 1 goto failed_pop
popd

echo.
echo [4/4] Testing PSRO restricted-game and response-policy track...
pushd research\psro_policy
"%PYTHON_EXE%" -m py_compile psro_meta.py psro_tournament.py train_psro_response.py psro_cycle.py test_psro_meta.py test_psro_tournament.py test_psro_cycle.py
if errorlevel 1 goto failed_pop
"%PYTHON_EXE%" -m unittest -v test_psro_meta.py test_psro_tournament.py test_psro_cycle.py
if errorlevel 1 goto failed_pop
popd

echo.
echo Test groups: 30 playable-engine/training/native + 17 QBF + 7 PSRO = 54 total.
echo If g++ was not found, the 4 native-specific tests are skipped and Python fallback remains available.
pause
exit /b 0
:failed_pop
popd
:failed
echo.
echo TESTS FAILED. Copy the complete output and send it back.
pause
exit /b 1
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
