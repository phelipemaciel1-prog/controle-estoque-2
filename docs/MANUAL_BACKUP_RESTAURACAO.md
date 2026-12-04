# Manual de Backup e Restauração – TEC

- Todos os dados ficam no computador servidor dentro da pasta `TEC/` configurada.
- **Backup Manual**: Em *Configurações & Backup -> Backup & Restauração*, clique em **Gerar Backup Agora** para salvar um arquivo `.zip` completo (`tec_estoque.db` + todas as fotos, PDFs, XMLs, planilhas e configurações).
- **Backup Automático Diário**: Ativo por padrão às `23:00`, mantendo os últimos 14 backups automáticos.
- **Restauração Segura**: Ao enviar um `.zip`, o TEC valida o manifesto e o SQLite antes de restaurar e cria um snapshot automático da base atual antes de sobrescrever.
