@echo off
setlocal EnableExtensions

rem ============================================================
rem  dashboard_ai - lanceur
rem
rem  Double-clic : demarre l'API (:8000) et le web (:3000),
rem  attend que les deux soient prets, puis ouvre le navigateur
rem  sur http://localhost:3000.
rem
rem  Idempotent : si un serveur repond deja sur son port, il
rem  n'est pas relance. Pour tout arreter : fermer les fenetres
rem  "dashboard_ai - backend" et "dashboard_ai - frontend".
rem ============================================================

set "ROOT=%~dp0"
set "API=http://127.0.0.1:8000"
set "WEB=http://localhost:3000"

echo.
echo === dashboard_ai - lancement ===

rem --- pre-requis backend : venv ---------------------------------
if exist "%ROOT%backend\.venv\Scripts\python.exe" goto deps_backend_ok
echo [backend] ERREUR : backend\.venv introuvable.
echo           Creez-le avec :  cd backend   puis   uv sync --extra dev
pause
exit /b 1
:deps_backend_ok

rem --- pre-requis frontend : node_modules ------------------------
if exist "%ROOT%frontend\node_modules" goto deps_frontend_done
echo [frontend] node_modules absents - npm install en cours (quelques minutes)...
pushd "%ROOT%frontend"
call npm install
set "NPM_ERR=%ERRORLEVEL%"
popd
if "%NPM_ERR%"=="0" goto deps_frontend_done
echo [frontend] ERREUR : npm install a echoue.
pause
exit /b 1
:deps_frontend_done

rem --- backend : uvicorn ----------------------------------------
echo.
curl.exe -s -o NUL --max-time 2 "%API%/api/health"
if not errorlevel 1 goto backend_running

echo [backend] demarrage de uvicorn sur le port 8000...
start "dashboard_ai - backend" /D "%ROOT%backend" cmd /k ".venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload --reload-dir app"

set /a ESSAIS=0
:attente_backend
curl.exe -s -o NUL --max-time 2 "%API%/api/health"
if not errorlevel 1 goto backend_ok
ping -n 2 127.0.0.1 >nul
set /a ESSAIS+=1
if %ESSAIS% lss 60 goto attente_backend
echo [backend] ERREUR : pas de reponse apres 60 s.
echo           Verifiez la fenetre "dashboard_ai - backend" (logs uvicorn).
pause
exit /b 1

:backend_ok
echo [backend] pret   (http://127.0.0.1:8000/api/health)
goto frontend_section

:backend_running
echo [backend] deja lance sur le port 8000 - rien a faire.

rem --- frontend : next dev --------------------------------------
:frontend_section
echo.
curl.exe -s -o NUL --max-time 2 "%WEB%"
if not errorlevel 1 goto frontend_running

echo [frontend] demarrage de next dev sur le port 3000...
start "dashboard_ai - frontend" /D "%ROOT%frontend" cmd /k "npm run dev"

set /a ESSAIS=0
:attente_frontend
curl.exe -s -o NUL --max-time 2 "%WEB%"
if not errorlevel 1 goto frontend_ok
ping -n 2 127.0.0.1 >nul
set /a ESSAIS+=1
if %ESSAIS% lss 90 goto attente_frontend
echo [frontend] ERREUR : pas de reponse apres 90 s.
echo           Verifiez la fenetre "dashboard_ai - frontend" (logs next dev).
pause
exit /b 1

:frontend_ok
echo [frontend] pret   (http://localhost:3000)
goto navigateur

:frontend_running
echo [frontend] deja lance sur le port 3000 - rien a faire.

rem --- ouverture du navigateur -----------------------------------
:navigateur
echo.
echo === dashboard_ai est lance ===
echo   Web : http://localhost:3000
echo   API : http://127.0.0.1:8000/api/health
echo   Pour arreter : fermez les fenetres backend/frontend.
echo.
start "" "%WEB%"
echo Ouverture du navigateur... cette fenetre se ferme dans 10 s.
ping -n 11 127.0.0.1 >nul
exit /b 0
