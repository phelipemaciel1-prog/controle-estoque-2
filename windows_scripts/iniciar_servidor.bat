@echo off
title ESTOQUE TEC. MOVIMENTAÇÃO - Servidor Local
cd /d "%~dp0"
set "PORTA_ARG="
if not "%~1"=="" set "PORTA_ARG=--port %~1"
echo Iniciando servidor ESTOQUE TEC. MOVIMENTAÇÃO (acessivel neste PC e pelo Wi-Fi local)...
echo Dica: para escolher uma porta diferente, execute: iniciar_servidor.bat 8080
echo Portas alternativas suportadas automaticamente: 3000, 5000, 8000, 8080, 8888
start "" "%~dp0ControleEstoqueTEC.exe" %PORTA_ARG%
