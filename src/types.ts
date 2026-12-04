export type UserRole = 'ADMINISTRADOR' | 'SUPERVISOR' | 'OPERADOR' | 'CONSULTA';

export type PermissionKey =
  | 'view_stock'
  | 'edit_stock'
  | 'batch_edit'
  | 'import_logsmart'
  | 'approve_import'
  | 'manage_attachments'
  | 'manage_fiscal'
  | 'manage_scrap'
  | 'run_inventory'
  | 'approve_inventory'
  | 'record_exit'
  | 'export_reports'
  | 'manage_backups'
  | 'manage_settings'
  | 'manage_users'
  | 'reset_user_passwords';

export interface AuthUser {
  id: number;
  username: string;
  full_name: string;
  role: UserRole;
  permissions: PermissionKey[];
  is_active: boolean;
}

export interface Equipment {
  id: number;
  rg: string;
  cdd: string;
  logomarca: string;
  modelo: string;
  etiqueta: string;
  status: string;
  condicao: string;
  sta: string;
  data_estoque: string;
  hu: string;
  contrato: string;
  nf: string;
  os: string;
  descricao: string;
  endereco: string;
  quantidade: number;
  reservado: number;
  saldo: number;
  data_fabricacao: string;
  patrimonio: string;
  voltagem: string;
  legenda: string;
  cliente_nacional: string;
  canal: string;
  conectividade: string;
  logsmart_raw_json: string;
  tec_overrides_json: string;
  locked_fields_json: string;
  custom_fields_json: string;
  source_version_id: number | null;
  is_active: number;
  created_at: string;
  updated_at: string;
  updated_by: string;
  obs_count?: number;
  attachment_count?: number;
  nf_retorno_status?: string | null;
  nf_retorno_num?: string | null;
  nf_armazenagem_status?: string | null;
  nf_armazenagem_num?: string | null;
  tag_type?: string;
  tag_comment?: string;
  tag_highlight?: number;
}

export type EquipmentTagType = '' | 'SAIDA_CONTINGENCIA' | 'OUTRAS_SAIDAS' | 'EM_ANALISE';

export const EQUIPMENT_TAG_OPTIONS: Array<{
  value: Exclude<EquipmentTagType, ''>;
  label: string;
  rowClass: string;
  badgeClass: string;
}> = [
  {
    value: 'SAIDA_CONTINGENCIA',
    label: 'Saída em Contingência',
    rowClass: 'bg-amber-100/80 dark:bg-amber-900/35 hover:bg-amber-200/70 dark:hover:bg-amber-900/50 border-l-4 border-l-amber-500',
    badgeClass: 'bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-700',
  },
  {
    value: 'OUTRAS_SAIDAS',
    label: 'Outras Saídas',
    rowClass: 'bg-purple-100/80 dark:bg-purple-900/35 hover:bg-purple-200/70 dark:hover:bg-purple-900/50 border-l-4 border-l-purple-500',
    badgeClass: 'bg-purple-100 text-purple-900 border-purple-300 dark:bg-purple-950/60 dark:text-purple-200 dark:border-purple-700',
  },
  {
    value: 'EM_ANALISE',
    label: 'Em Análise',
    rowClass: 'bg-cyan-100/80 dark:bg-cyan-900/35 hover:bg-cyan-200/70 dark:hover:bg-cyan-900/50 border-l-4 border-l-cyan-500',
    badgeClass: 'bg-cyan-100 text-cyan-900 border-cyan-300 dark:bg-cyan-950/60 dark:text-cyan-200 dark:border-cyan-700',
  },
];

export interface Observation {
  id: number;
  equipment_rg: string;
  content: string;
  author_name: string;
  created_at: string;
}

export interface MovementLog {
  id: number;
  equipment_rg: string;
  action_type: string;
  summary: string;
  details_json: string;
  user_name: string;
  created_at: string;
}

export interface AttachmentItem {
  id: number;
  equipment_rg: string;
  category: string;
  original_name: string;
  stored_name: string;
  rel_path: string;
  mime_type: string;
  size_bytes: number;
  uploaded_by: string;
  created_at: string;
}

export interface FiscalRecord {
  id: number;
  equipment_rg: string;
  nf_type: 'RETORNO' | 'ARMAZENAGEM';
  nf_number: string;
  access_key: string;
  issue_date: string;
  status: 'Pendente' | 'Emitida' | 'Documento anexado' | 'Conferida' | 'Não se aplica';
  notes: string;
  pdf_attachment_id: number | null;
  xml_attachment_id: number | null;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface CatalogItem {
  id: number;
  catalog_type: 'STATUS' | 'CONDICAO' | 'MARCA' | 'CDD' | 'MODELO' | 'CAMPO_PERSONALIZADO';
  name: string;
  color: string;
  metadata_json: string;
  sort_order: number;
  is_active: number;
}

export interface ColumnPreset {
  id: string;
  name: string;
  columns: string[];
}

export interface ColumnPreferences {
  visibleColumns: string[];
  columnOrder: string[];
  presets: ColumnPreset[];
}

export interface ImportVersion {
  id: number;
  version_number: number;
  filename: string;
  stored_path: string;
  total_rows: number;
  status: 'EM_CONFERENCIA' | 'APROVADA' | 'PARCIAL';
  summary_json: string;
  uploaded_by: string;
  created_at: string;
  approved_at: string | null;
  pending_count: number;
}

export interface ImportDiff {
  id: number;
  version_id: number;
  rg: string;
  diff_type: 'NOVO' | 'AUSENTE' | 'ALTERADO';
  changed_fields_json: string;
  previous_data_json: string;
  new_data_json: string;
  resolution: string;
  resolved_by: string | null;
  resolved_at: string | null;
}

export interface InventorySession {
  id: number;
  code: string;
  title: string;
  inventory_type: 'SEMANAL' | 'TRIMESTRAL' | 'ESPECIAL';
  cdd_filter: string;
  status: 'ABERTO' | 'PAUSADO' | 'EM_CONFERENCIA' | 'CONCLUIDO';
  responsible_name: string;
  participants_json: string;
  expected_count: number;
  notes: string;
  created_by: string;
  created_at: string;
  paused_at: string | null;
  closed_at: string | null;
  applied_to_stock: number;
  found_count?: number;
  unregistered_count?: number;
  total_scans?: number;
}

export interface InventoryScan {
  id: number;
  inventory_id: number;
  rg: string;
  scan_status: 'ENCONTRADO' | 'NAO_CADASTRADO' | 'DIVERGENTE';
  read_method: 'CODIGO_BARRAS' | 'OCR' | 'MANUAL';
  found_cdd: string;
  notes: string;
  scanned_by: string;
  scanned_at: string;
  resolved_action: string;
}

export interface ExitRecord {
  id: number;
  equipment_rg: string;
  cdd: string;
  logomarca: string;
  modelo: string;
  etiqueta: string;
  status_at_exit: string;
  condicao_at_exit: string;
  exit_date: string;
  responsible: string;
  reason: string;
  observations: string;
  recorded_by: string;
  created_at: string;
}

export interface CompanySettings {
  name: string;
  cnpj: string;
  address: string;
  phone: string;
  logoDataUrl: string;
}

export interface ThemeSettings {
  mode: 'light' | 'dark';
  primary: string;
  secondary: string;
  background: string;
  surface: string;
  menuBg: string;
  buttonBg: string;
}

export interface BackupEntry {
  id: number;
  filename: string;
  rel_path: string;
  size_bytes: number;
  backup_type: 'MANUAL' | 'AUTOMATICO';
  created_by: string;
  created_at: string;
  notes: string;
}

export interface SyncMessage {
  type: 'sync' | 'connected';
  domain?: string;
  action?: string;
  entityId?: string | number | null;
  actor?: string;
  timestamp: string;
}
