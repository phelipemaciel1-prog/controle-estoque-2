# Manual de Instalação – ESTOQUE TEC. MOVIMENTAÇÃO (Windows 10 / 11 64-bit)

1. Baixe o pacote `ControleEstoqueTEC-Windows-x64.zip` gerado pelo GitHub Actions e extraia em uma pasta temporária.
2. Execute `instalar_windows.bat` com botão direito -> **Executar como Administrador**.
3. O instalador cria `C:\TEC_Sistema\`, coloca o atalho **ESTOQUE TEC. MOVIMENTAÇÃO** na Área de Trabalho e libera as portas **TCP 3000, 5000, 8000, 8080 e 8888** no Firewall do Windows (você também pode escolher outra porta em **Configurações & Backup → Rede Wi-Fi, Pastas & EXE** ou iniciando `iniciar_servidor.bat 8080`).
4. Na primeira execução, o programa cria automaticamente toda a estrutura `TEC/` (`banco_de_dados/`, `planilhas/`, `inventarios/`, `documentos/`, `fotografias/`, `relatorios/`, `backups/`, `configuracoes/`, `logs/`) e carrega os **1.053 equipamentos** iniciais.
5. Para acesso via celular no mesmo Wi-Fi, abra **Configurações & Backup → Rede Wi-Fi** e leia o QR Code no Chrome ou Edge do celular.
6. Opcional: execute `configurar_inicializacao_automatica.bat` para o servidor iniciar junto com o Windows.
