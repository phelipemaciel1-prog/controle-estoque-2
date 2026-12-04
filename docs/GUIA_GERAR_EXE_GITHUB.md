# Passo a Passo para Gerar o ControleEstoqueTEC.exe pelo GitHub

1. Crie um repositório no GitHub (ex.: `estoque-tec-movimentacao`).
2. Entre no sistema como **Administrador**, abra **Configurações & Backup → Rede Wi-Fi, Pastas & EXE** e clique em **Baixar Kit Windows + GitHub EXE (.zip)**.
3. Extraia o `.zip` em uma pasta no seu computador — ele já contém todos os arquivos necessários (`src/`, `python_server/`, `windows_scripts/`, `docs/`, `server/seed_logsmart.json`, `package.json`, `vite.config.ts`, `tsconfig.json`, `index.html` e `.github/workflows/build-exe.yml`).
4. Envie a pasta extraída para o repositório no GitHub (`git init`, `git add .`, `git commit -m "ESTOQUE TEC. MOVIMENTAÇÃO"`, `git branch -M main`, `git remote add origin URL_DO_REPO`, `git push -u origin main`).
5. No GitHub, clique na aba **Actions** → **Build ESTOQUE TEC. MOVIMENTAÇÃO (Windows x64 EXE)**.
6. O workflow roda automaticamente em máquina Windows 64-bit (`windows-latest`), compila o frontend (`npm run build`), empacota o servidor Python FastAPI + banco inicial via PyInstaller (`ControleEstoqueTEC.exe`) e gera o pacote completo.
7. Ao concluir (check verde), clique na execução e baixe o artefato **ControleEstoqueTEC-Windows-x64**.
8. *(Opcional)* Para criar uma página oficial de **Releases**, crie uma tag começando com `v` (`git tag v1.0.0 && git push origin v1.0.0`).
