import React, { useCallback, useEffect, useState } from 'react';
import {
  Archive,
  Building2,
  Download,
  FolderCog,
  KeyRound,
  Palette,
  Plus,
  RotateCcw,
  Save,
  Shield,
  SlidersHorizontal,
  Trash2,
  Upload,
  UserCheck,
  UserX,
  Wifi,
  X,
} from 'lucide-react';
import { apiFetch, buildAuthenticatedFileUrl } from '../lib/api';
import type {
  AuthUser,
  BackupEntry,
  CatalogItem,
  CompanySettings,
  PermissionKey,
  ThemeSettings,
  UserRole,
} from '../types';

interface SettingsBackupViewProps {
  user: AuthUser;
  company: CompanySettings;
  theme: ThemeSettings;
  catalogs: CatalogItem[];
  onRefreshAll: () => void;
}

interface ManagedUser {
  id: number;
  username: string;
  full_name: string;
  role: UserRole;
  permissions: PermissionKey[];
  is_active: boolean;
}

interface NetworkInfo {
  port: number;
  configuredPort?: number;
  availablePorts?: number[];
  primaryUrl: string;
  configuredPrimaryUrl?: string;
  qrDataUrl: string;
  lanIps: Array<{ interface: string; ip: string; url: string; configuredUrl?: string }>;
  paths: Record<string, string>;
}

const PERMISSION_META: Array<{ key: PermissionKey; label: string; group: string }> = [
  { key: 'view_stock', label: 'Visualizar painel de estoque', group: 'Estoque & Edição' },
  { key: 'edit_stock', label: 'Editar equipamentos, marcações e excluir', group: 'Estoque & Edição' },
  { key: 'batch_edit', label: 'Edição, marcação e exclusão em lote', group: 'Estoque & Edição' },
  { key: 'export_reports', label: 'Exportar relatórios e PDFs', group: 'Estoque & Edição' },
  { key: 'import_logsmart', label: 'Importar planilhas Log Smart (.xlsx/.xls/.csv)', group: 'Importação & Inventário' },
  { key: 'approve_import', label: 'Aprovar conferência e baixas de importação', group: 'Importação & Inventário' },
  { key: 'run_inventory', label: 'Executar inventários e leituras (Scanner/OCR)', group: 'Importação & Inventário' },
  { key: 'approve_inventory', label: 'Concluir e aprovar conferência de inventário', group: 'Importação & Inventário' },
  { key: 'manage_attachments', label: 'Enviar e gerenciar anexos/fotos', group: 'Fiscal, Sucata & Saída' },
  { key: 'manage_fiscal', label: 'Gerenciar notas fiscais (Retorno/Armazenagem)', group: 'Fiscal, Sucata & Saída' },
  { key: 'manage_scrap', label: 'Gerenciar sucata / descarte', group: 'Fiscal, Sucata & Saída' },
  { key: 'record_exit', label: 'Registrar saída definitiva de equipamentos', group: 'Fiscal, Sucata & Saída' },
  { key: 'manage_backups', label: 'Gerar e restaurar backups (.zip)', group: 'Administração & Sistema' },
  { key: 'manage_settings', label: 'Alterar empresa, tema, catálogos e porta/rede', group: 'Administração & Sistema' },
  { key: 'manage_users', label: 'Criar usuários e editar autorizações individuais', group: 'Administração & Sistema' },
  { key: 'reset_user_passwords', label: 'Redefinir senhas de outros usuários', group: 'Administração & Sistema' },
];

const DEFAULT_ROLE_PERMISSIONS: Record<UserRole, PermissionKey[]> = {
  ADMINISTRADOR: PERMISSION_META.map((p) => p.key),
  SUPERVISOR: [
    'view_stock',
    'edit_stock',
    'batch_edit',
    'import_logsmart',
    'approve_import',
    'manage_attachments',
    'manage_fiscal',
    'manage_scrap',
    'run_inventory',
    'approve_inventory',
    'record_exit',
    'export_reports',
    'manage_backups',
    'reset_user_passwords',
  ],
  OPERADOR: [
    'view_stock',
    'edit_stock',
    'manage_attachments',
    'manage_fiscal',
    'manage_scrap',
    'run_inventory',
    'export_reports',
  ],
  CONSULTA: ['view_stock', 'export_reports'],
};

export const SettingsBackupView: React.FC<SettingsBackupViewProps> = ({
  user,
  company,
  theme,
  catalogs,
  onRefreshAll,
}) => {
  const [subTab, setSubTab] = useState<'empresa' | 'catalogos' | 'usuarios' | 'backups' | 'rede'>('empresa');

  // Company & Theme local edits
  const [companyForm, setCompanyForm] = useState<CompanySettings>(company);
  const [themeForm, setThemeForm] = useState<ThemeSettings>(theme);
  const [saveFeedback, setSaveFeedback] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Catalogs
  const [catType, setCatType] = useState<CatalogItem['catalog_type']>('STATUS');
  const [catName, setCatName] = useState('');
  const [catColor, setCatColor] = useState('#1E40AF');

  // Users & Password reset
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [roleDefaultsMap, setRoleDefaultsMap] = useState<Record<UserRole, PermissionKey[]>>(DEFAULT_ROLE_PERMISSIONS);
  const [newUser, setNewUser] = useState({
    username: '',
    full_name: '',
    password: '',
    role: 'OPERADOR' as UserRole,
  });
  const [newUserPermissions, setNewUserPermissions] = useState<PermissionKey[]>(DEFAULT_ROLE_PERMISSIONS.OPERADOR);
  const [newPermsCustomized, setNewPermsCustomized] = useState(false);
  const [newPermsExpanded, setNewPermsExpanded] = useState(true);
  const [editUserTarget, setEditUserTarget] = useState<ManagedUser | null>(null);
  const [editUserForm, setEditUserForm] = useState<{
    full_name: string;
    role: UserRole;
    permissions: PermissionKey[];
  }>({ full_name: '', role: 'OPERADOR', permissions: [] });
  const [editUserLoading, setEditUserLoading] = useState(false);
  const [editUserError, setEditUserError] = useState('');
  const [passwordTarget, setPasswordTarget] = useState<ManagedUser | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwLoading, setPwLoading] = useState(false);
  const [pwError, setPwError] = useState('');

  // Backups
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [backupCfg, setBackupCfg] = useState({ autoDailyEnabled: true, autoHour: '23:00', retentionCount: 14 });
  const [inspectResult, setInspectResult] = useState<{
    file: File;
    manifest: Record<string, unknown>;
    totalEntries: number;
  } | null>(null);

  // Network & paths
  const [networkInfo, setNetworkInfo] = useState<NetworkInfo | null>(null);
  const [customRootPath, setCustomRootPath] = useState('');
  const [selectedPort, setSelectedPort] = useState<number>(3000);

  const isAdmin = user.role === 'ADMINISTRADOR';
  const canSettings = user.role === 'ADMINISTRADOR' || user.permissions.includes('manage_settings');
  const canUsers = user.role === 'ADMINISTRADOR' || user.permissions.includes('manage_users');
  const canResetPasswords = canUsers || user.permissions.includes('reset_user_passwords');
  const canBackups = user.role === 'ADMINISTRADOR' || user.permissions.includes('manage_backups');

  useEffect(() => setCompanyForm(company), [company]);
  useEffect(() => setThemeForm(theme), [theme]);

  const loadAuxData = useCallback(async () => {
    try {
      const [bRes, nRes, sRes] = await Promise.all([
        apiFetch<{ backups: BackupEntry[] }>('/api/backups'),
        apiFetch<NetworkInfo>('/api/system/network-info'),
        apiFetch<{ settings: { backup_config?: { autoDailyEnabled: boolean; autoHour: string; retentionCount: number } } }>(
          '/api/settings'
        ),
      ]);
      setBackups(bRes.backups);
      setNetworkInfo(nRes);
      setCustomRootPath(nRes.paths?.root || '');
      setSelectedPort(nRes.configuredPort || nRes.port || 3000);
      if (sRes.settings.backup_config) {
        setBackupCfg(sRes.settings.backup_config);
      }
    } catch {
      // ignore non-privileged errors
    }

    if (canResetPasswords) {
      try {
        const uRes = await apiFetch<{
          users: ManagedUser[];
          roleDefaults?: Record<UserRole, PermissionKey[]>;
        }>('/api/users');
        setUsers(uRes.users);
        if (uRes.roleDefaults) {
          setRoleDefaultsMap(uRes.roleDefaults);
        }
      } catch {
        // ignore
      }
    }
  }, [canResetPasswords]);

  useEffect(() => {
    loadAuxData();
  }, [loadAuxData]);

  const handleSaveCompany = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    await apiFetch('/api/settings/company', { method: 'PUT', body: JSON.stringify(companyForm) });
    setSaveFeedback('Dados da empresa salvos e aplicados aos PDFs.');
    onRefreshAll();
  };

  const handleSaveTheme = async () => {
    setErrorMsg('');
    await apiFetch('/api/settings/theme', { method: 'PUT', body: JSON.stringify(themeForm) });
    setSaveFeedback('Tema visual atualizado no servidor.');
    onRefreshAll();
  };

  const handleLogoFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCompanyForm((p) => ({ ...p, logoDataUrl: reader.result as string }));
      }
    };
    reader.readAsDataURL(file);
  };

  const handleAddCatalog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!catName.trim()) return;
    await apiFetch('/api/catalogs', {
      method: 'POST',
      body: JSON.stringify({ catalog_type: catType, name: catName.trim(), color: catColor }),
    });
    setCatName('');
    onRefreshAll();
  };

  const handleDeleteCatalog = async (id: number) => {
    await apiFetch(`/api/catalogs/${id}`, { method: 'DELETE' });
    onRefreshAll();
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    try {
      await apiFetch('/api/users', {
        method: 'POST',
        body: JSON.stringify({ ...newUser, permissions: newUserPermissions }),
      });
      setNewUser({ username: '', full_name: '', password: '', role: 'OPERADOR' });
      setNewUserPermissions([...(roleDefaultsMap.OPERADOR || DEFAULT_ROLE_PERMISSIONS.OPERADOR)]);
      setNewPermsCustomized(false);
      setSaveFeedback('Usuário criado com as autorizações selecionadas.');
      await loadAuxData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao criar usuário.');
    }
  };

  const handleNewUserRoleChange = (nextRole: UserRole) => {
    setNewUser((p) => ({ ...p, role: nextRole }));
    if (!newPermsCustomized) {
      setNewUserPermissions([...(roleDefaultsMap[nextRole] || DEFAULT_ROLE_PERMISSIONS[nextRole])]);
    }
  };

  const toggleNewUserPerm = (perm: PermissionKey) => {
    setNewPermsCustomized(true);
    setNewUserPermissions((prev) =>
      prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm]
    );
  };

  const openEditUserModal = (u: ManagedUser) => {
    setEditUserTarget(u);
    setEditUserForm({
      full_name: u.full_name,
      role: u.role,
      permissions: [...u.permissions],
    });
    setEditUserError('');
  };

  const toggleEditUserPerm = (perm: PermissionKey) => {
    setEditUserForm((prev) => ({
      ...prev,
      permissions: prev.permissions.includes(perm)
        ? prev.permissions.filter((p) => p !== perm)
        : [...prev.permissions, perm],
    }));
  };

  const handleSaveEditUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editUserTarget) return;
    setEditUserError('');
    if (!editUserForm.full_name.trim()) {
      setEditUserError('Informe o nome completo do usuário.');
      return;
    }
    setEditUserLoading(true);
    try {
      await apiFetch(`/api/users/${editUserTarget.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          full_name: editUserForm.full_name.trim(),
          role: editUserForm.role,
          permissions: editUserForm.permissions,
        }),
      });
      setSaveFeedback(
        `Autorizações e perfil de ${editUserForm.full_name.trim()} (@${editUserTarget.username}) atualizados (${editUserForm.permissions.length} permissões).`
      );
      const editedSelf = editUserTarget.id === user.id;
      setEditUserTarget(null);
      await loadAuxData();
      if (editedSelf) {
        onRefreshAll();
      }
    } catch (err) {
      setEditUserError(err instanceof Error ? err.message : 'Erro ao atualizar usuário.');
    } finally {
      setEditUserLoading(false);
    }
  };

  const handleToggleUser = async (u: ManagedUser) => {
    await apiFetch(`/api/users/${u.id}`, {
      method: 'PUT',
      body: JSON.stringify({ is_active: !u.is_active }),
    });
    await loadAuxData();
  };

  const openPasswordModal = (u: ManagedUser) => {
    setPasswordTarget(u);
    setNewPassword('');
    setConfirmPassword('');
    setPwError('');
  };

  const handleChangeUserPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordTarget) return;
    setPwError('');
    if (newPassword.length < 4) {
      setPwError('A nova senha deve ter pelo menos 4 caracteres.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwError('A confirmação da senha não confere.');
      return;
    }
    setPwLoading(true);
    try {
      await apiFetch(`/api/users/${passwordTarget.id}/password`, {
        method: 'PUT',
        body: JSON.stringify({ password: newPassword }),
      });
      setSaveFeedback(`Senha de ${passwordTarget.full_name} (@${passwordTarget.username}) alterada com sucesso.`);
      setPasswordTarget(null);
      setNewPassword('');
      setConfirmPassword('');
    } catch (err) {
      setPwError(err instanceof Error ? err.message : 'Erro ao alterar senha.');
    } finally {
      setPwLoading(false);
    }
  };

  const handleCreateBackup = async () => {
    await apiFetch('/api/backups/create', {
      method: 'POST',
      body: JSON.stringify({ notes: 'Backup manual pelo painel' }),
    });
    setSaveFeedback('Backup completo gerado com sucesso na pasta TEC/backups/.');
    await loadAuxData();
  };

  const handleInspectBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await apiFetch<{ valid: boolean; totalEntries: number; manifest: Record<string, unknown> }>(
        '/api/backups/inspect',
        { method: 'POST', body: fd }
      );
      setInspectResult({ file, manifest: res.manifest, totalEntries: res.totalEntries });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Backup inválido.');
    } finally {
      e.target.value = '';
    }
  };

  const handleRestoreConfirmed = async () => {
    if (!inspectResult) return;
    const fd = new FormData();
    fd.append('file', inspectResult.file);
    await apiFetch('/api/backups/restore', { method: 'POST', body: fd });
    setInspectResult(null);
    setSaveFeedback('Backup restaurado com segurança! Snapshot anterior foi salvo automaticamente.');
    onRefreshAll();
    await loadAuxData();
  };

  const handleSaveRootPath = async () => {
    await apiFetch('/api/system/paths', { method: 'PUT', body: JSON.stringify({ root: customRootPath }) });
    setSaveFeedback('Caminho base TEC atualizado.');
    await loadAuxData();
  };

  const handleSavePort = async () => {
    setErrorMsg('');
    try {
      await apiFetch('/api/system/port', { method: 'PUT', body: JSON.stringify({ port: selectedPort }) });
      setSaveFeedback(
        `Porta ${selectedPort} salva! Reinicie o servidor local (ou execute iniciar_servidor.bat ${selectedPort}) para aplicar.`
      );
      await loadAuxData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Porta inválida.');
    }
  };

  return (
    <div className="space-y-4">
      {/* Sub-navigation */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2 flex flex-wrap gap-1">
        {[
          { id: 'empresa', label: 'Empresa & Tema', icon: Building2 },
          { id: 'catalogos', label: 'Status, Condições & Catálogos', icon: Palette },
          { id: 'usuarios', label: 'Usuários & Permissões', icon: Shield },
          { id: 'backups', label: 'Backup & Restauração', icon: Archive },
          { id: 'rede', label: isAdmin ? 'Rede Wi-Fi, Pastas & EXE' : 'Rede Wi-Fi', icon: Wifi },
        ].map((t) => {
          const Icon = t.icon;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id as typeof subTab)}
              className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg transition-colors ${
                subTab === t.id
                  ? 'text-white'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
              style={subTab === t.id ? { backgroundColor: 'var(--tec-button-bg)' } : undefined}
            >
              <Icon className="w-4 h-4" />
              {t.label}
            </button>
          );
        })}
      </div>

      {saveFeedback && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-800 dark:text-emerald-200">
          {saveFeedback}
        </div>
      )}
      {errorMsg && (
        <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {errorMsg}
        </div>
      )}

      {subTab === 'empresa' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <form
            onSubmit={handleSaveCompany}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3 text-sm"
          >
            <h3 className="font-display font-semibold text-base">Dados da Empresa (Cabeçalho de PDFs)</h3>
            <div>
              <label className="block text-xs font-medium mb-1">Nome / Razão Social</label>
              <input
                disabled={!canSettings}
                value={companyForm.name}
                onChange={(e) => setCompanyForm((p) => ({ ...p, name: e.target.value }))}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium mb-1">CNPJ</label>
                <input
                  disabled={!canSettings}
                  value={companyForm.cnpj}
                  onChange={(e) => setCompanyForm((p) => ({ ...p, cnpj: e.target.value }))}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Telefone</label>
                <input
                  disabled={!canSettings}
                  value={companyForm.phone}
                  onChange={(e) => setCompanyForm((p) => ({ ...p, phone: e.target.value }))}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Endereço Completo</label>
              <input
                disabled={!canSettings}
                value={companyForm.address}
                onChange={(e) => setCompanyForm((p) => ({ ...p, address: e.target.value }))}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Logotipo da Empresa</label>
              <div className="flex items-center gap-3">
                {companyForm.logoDataUrl && (
                  <img src={companyForm.logoDataUrl} alt="Logo" className="w-12 h-12 object-contain border rounded" />
                )}
                <input type="file" accept="image/*" disabled={!canSettings} onChange={handleLogoFile} className="text-xs" />
              </div>
            </div>
            {canSettings && (
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-lg"
                style={{ backgroundColor: 'var(--tec-button-bg)' }}
              >
                <Save className="w-4 h-4" />
                Salvar Dados da Empresa
              </button>
            )}
          </form>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 text-sm">
            <h3 className="font-display font-semibold text-base">Tema Visual & Paleta de Cores</h3>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setThemeForm((p) => ({ ...p, mode: 'light' }))}
                className={`px-4 py-2 text-xs font-medium rounded-lg border ${
                  themeForm.mode === 'light' ? 'border-blue-600 bg-blue-50 text-blue-700' : 'border-slate-300 dark:border-slate-700'
                }`}
              >
                Modo Claro
              </button>
              <button
                type="button"
                onClick={() => setThemeForm((p) => ({ ...p, mode: 'dark' }))}
                className={`px-4 py-2 text-xs font-medium rounded-lg border ${
                  themeForm.mode === 'dark' ? 'border-blue-600 bg-blue-950/60 text-blue-300' : 'border-slate-300 dark:border-slate-700'
                }`}
              >
                Modo Escuro
              </button>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
              {[
                { k: 'primary', label: 'Cor Principal' },
                { k: 'secondary', label: 'Cor Secundária' },
                { k: 'buttonBg', label: 'Botões Principais' },
                { k: 'background', label: 'Fundo da Tela' },
                { k: 'surface', label: 'Cartões / Painéis' },
                { k: 'menuBg', label: 'Fundo do Menu' },
              ].map((c) => (
                <label key={c.k} className="flex items-center justify-between gap-2 p-2 rounded-lg border border-slate-200 dark:border-slate-800">
                  <span>{c.label}</span>
                  <input
                    type="color"
                    disabled={!canSettings}
                    value={(themeForm as unknown as Record<string, string>)[c.k] || '#1E40AF'}
                    onChange={(e) => setThemeForm((p) => ({ ...p, [c.k]: e.target.value }))}
                    className="w-7 h-7 rounded cursor-pointer"
                  />
                </label>
              ))}
            </div>
            {canSettings && (
              <button
                type="button"
                onClick={handleSaveTheme}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-lg"
                style={{ backgroundColor: 'var(--tec-button-bg)' }}
              >
                <Save className="w-4 h-4" />
                Aplicar Tema no Sistema
              </button>
            )}
          </div>
        </div>
      )}

      {subTab === 'catalogos' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap gap-2">
            {(['STATUS', 'CONDICAO', 'MARCA', 'CDD', 'MODELO', 'CAMPO_PERSONALIZADO'] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setCatType(t)}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg border ${
                  catType === t ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300' : 'border-slate-200 dark:border-slate-800'
                }`}
              >
                {t.replace('_', ' ')}
              </button>
            ))}
          </div>

          {canSettings && (
            <form onSubmit={handleAddCatalog} className="flex flex-wrap gap-2">
              <input
                value={catName}
                onChange={(e) => setCatName(e.target.value)}
                placeholder={`Novo item para ${catType}...`}
                className="flex-1 min-w-[200px] px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
              />
              <input
                type="color"
                value={catColor}
                onChange={(e) => setCatColor(e.target.value)}
                className="w-10 h-10 rounded border border-slate-300 cursor-pointer"
                title="Cor do indicador"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1 px-4 py-2 text-xs font-medium text-white rounded-lg"
                style={{ backgroundColor: 'var(--tec-button-bg)' }}
              >
                <Plus className="w-4 h-4" />
                Adicionar
              </button>
            </form>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {catalogs
              .filter((c) => c.catalog_type === catType)
              .map((c) => (
                <div
                  key={c.id}
                  className="flex items-center justify-between px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-800 text-xs"
                >
                  <div className="flex items-center gap-2 truncate">
                    <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: c.color }} />
                    <span className="font-medium truncate">{c.name}</span>
                  </div>
                  {canSettings && (
                    <button
                      type="button"
                      onClick={() => handleDeleteCatalog(c.id)}
                      className="text-slate-400 hover:text-red-600"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              ))}
          </div>
        </div>
      )}

      {subTab === 'usuarios' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-5">
          {!canResetPasswords ? (
            <div className="text-sm text-slate-500">
              Apenas Administradores e Supervisores têm acesso ao gerenciamento de usuários e senhas.
            </div>
          ) : (
            <>
              {canUsers ? (
                <form onSubmit={handleCreateUser} className="space-y-3 text-xs border border-slate-200 dark:border-slate-800 rounded-xl p-4 bg-slate-50/70 dark:bg-slate-800/30">
                  <div className="font-semibold text-sm text-slate-800 dark:text-slate-100">
                    Cadastrar Novo Usuário
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-5 gap-2">
                    <input
                      required
                      value={newUser.username}
                      onChange={(e) => setNewUser((p) => ({ ...p, username: e.target.value }))}
                      placeholder="Usuário (login)"
                      className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                    />
                    <input
                      required
                      value={newUser.full_name}
                      onChange={(e) => setNewUser((p) => ({ ...p, full_name: e.target.value }))}
                      placeholder="Nome completo"
                      className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                    />
                    <input
                      required
                      type="password"
                      value={newUser.password}
                      onChange={(e) => setNewUser((p) => ({ ...p, password: e.target.value }))}
                      placeholder="Senha (mín. 4)"
                      className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                    />
                    <select
                      value={newUser.role}
                      onChange={(e) => handleNewUserRoleChange(e.target.value as UserRole)}
                      className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                    >
                      <option value="OPERADOR">OPERADOR</option>
                      <option value="SUPERVISOR">SUPERVISOR</option>
                      <option value="CONSULTA">CONSULTA</option>
                      {isAdmin && <option value="ADMINISTRADOR">ADMINISTRADOR</option>}
                    </select>
                    <button
                      type="submit"
                      className="px-3 py-2 font-medium text-white rounded-lg"
                      style={{ backgroundColor: 'var(--tec-button-bg)' }}
                    >
                      Criar Usuário
                    </button>
                  </div>

                  {/* Seleção individual de autorizações na criação */}
                  <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setNewPermsExpanded((v) => !v)}
                        className="inline-flex items-center gap-1.5 font-semibold text-blue-700 dark:text-blue-300 hover:underline"
                      >
                        <SlidersHorizontal className="w-3.5 h-3.5" />
                        Autorizações individuais ({newUserPermissions.length} de {PERMISSION_META.length} selecionadas)
                      </button>
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setNewPermsCustomized(false);
                            setNewUserPermissions([
                              ...(roleDefaultsMap[newUser.role] || DEFAULT_ROLE_PERMISSIONS[newUser.role]),
                            ]);
                          }}
                          className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100"
                        >
                          Padrão ({newUser.role})
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setNewPermsCustomized(true);
                            setNewUserPermissions(PERMISSION_META.map((p) => p.key));
                          }}
                          className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100"
                        >
                          Marcar todas
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setNewPermsCustomized(true);
                            setNewUserPermissions([]);
                          }}
                          className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100"
                        >
                          Limpar todas
                        </button>
                      </div>
                    </div>

                    {newPermsExpanded && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 pt-1">
                        {PERMISSION_META.map((perm) => {
                          const checked = newUserPermissions.includes(perm.key);
                          return (
                            <label
                              key={perm.key}
                              className={`flex items-start gap-2 p-2 rounded-lg border cursor-pointer transition-colors ${
                                checked
                                  ? 'border-blue-400 bg-blue-50/70 dark:bg-blue-950/30 dark:border-blue-800'
                                  : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleNewUserPerm(perm.key)}
                                className="mt-0.5 rounded accent-blue-600"
                              />
                              <span className="leading-tight">
                                <span className="block font-medium text-slate-800 dark:text-slate-100">{perm.label}</span>
                                <span className="block text-[10px] text-slate-500">{perm.group}</span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </form>
              ) : (
                <div className="p-3 rounded-lg bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900 text-xs text-blue-800 dark:text-blue-200">
                  Perfil <strong>{user.role}</strong>: você pode redefinir a senha dos usuários da operação (Operadores, Consulta e Supervisores). Contas de Administradores são alteradas apenas por Administradores.
                </div>
              )}

              <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl">
                {users.map((u) => {
                  const canEditThisPassword =
                    user.role === 'ADMINISTRADOR' || (canResetPasswords && u.role !== 'ADMINISTRADOR');
                  const canEditThisUserPerms =
                    canUsers && (user.role === 'ADMINISTRADOR' || u.role !== 'ADMINISTRADOR');
                  return (
                    <div key={u.id} className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div>
                        <span className="font-semibold text-sm">{u.full_name}</span>{' '}
                        <span className="font-mono text-slate-500">(@{u.username})</span>
                        <div className="text-slate-500 mt-0.5">
                          Perfil: <strong>{u.role}</strong> · {u.permissions.length} permissões ativas
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {canEditThisUserPerms && (
                          <button
                            type="button"
                            onClick={() => openEditUserModal(u)}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-indigo-300 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 font-medium"
                          >
                            <SlidersHorizontal className="w-3.5 h-3.5" />
                            Editar / Autorizações
                          </button>
                        )}
                        {canEditThisPassword && (
                          <button
                            type="button"
                            onClick={() => openPasswordModal(u)}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-blue-300 dark:border-blue-800 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/40 font-medium"
                          >
                            <KeyRound className="w-3.5 h-3.5" />
                            Alterar Senha
                          </button>
                        )}
                        {canUsers && (
                          <button
                            type="button"
                            disabled={u.id === user.id}
                            onClick={() => handleToggleUser(u)}
                            className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border font-medium disabled:opacity-50 ${
                              u.is_active
                                ? 'border-emerald-300 text-emerald-700 dark:text-emerald-300'
                                : 'border-red-300 text-red-700 dark:text-red-300'
                            }`}
                          >
                            {u.is_active ? <UserCheck className="w-3.5 h-3.5" /> : <UserX className="w-3.5 h-3.5" />}
                            {u.is_active ? 'Ativo (Clique p/ Bloquear)' : 'Bloqueado (Reativar)'}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {subTab === 'backups' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-display font-semibold text-base">Backup Completo e Restauração (.zip)</h3>
              <p className="text-xs text-slate-500">
                Inclui banco de dados SQLite, fotografias, PDFs, XMLs, planilhas importadas e configurações para migração entre computadores.
              </p>
            </div>
            {canBackups && (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={handleCreateBackup}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-lg"
                  style={{ backgroundColor: 'var(--tec-button-bg)' }}
                >
                  <Archive className="w-4 h-4" />
                  Gerar Backup Agora
                </button>
                <label className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
                  <Upload className="w-4 h-4" />
                  Restaurar de Arquivo .zip
                  <input type="file" accept=".zip" onChange={handleInspectBackup} className="hidden" />
                </label>
              </div>
            )}
          </div>

          {canSettings && (
            <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-4 text-xs">
              <label className="inline-flex items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  checked={backupCfg.autoDailyEnabled}
                  onChange={(e) => setBackupCfg((p) => ({ ...p, autoDailyEnabled: e.target.checked }))}
                />
                Backup Automático Diário
              </label>
              <label className="inline-flex items-center gap-1.5">
                Horário:
                <input
                  type="time"
                  value={backupCfg.autoHour}
                  onChange={(e) => setBackupCfg((p) => ({ ...p, autoHour: e.target.value }))}
                  className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                />
              </label>
              <label className="inline-flex items-center gap-1.5">
                Manter últimos:
                <input
                  type="number"
                  min={3}
                  max={60}
                  value={backupCfg.retentionCount}
                  onChange={(e) => setBackupCfg((p) => ({ ...p, retentionCount: Number(e.target.value) }))}
                  className="w-16 px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                />
              </label>
              <button
                type="button"
                onClick={() => apiFetch('/api/settings/backup_config', { method: 'PUT', body: JSON.stringify(backupCfg) })}
                className="px-3 py-1.5 rounded bg-slate-800 text-white dark:bg-slate-200 dark:text-slate-900 font-medium"
              >
                Salvar Regra
              </button>
            </div>
          )}

          {inspectResult && (
            <div className="p-4 rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 space-y-2 text-xs">
              <div className="font-semibold text-amber-900 dark:text-amber-200">
                Pacote validado: {inspectResult.file.name} ({inspectResult.totalEntries} arquivos)
              </div>
              <div>
                Equipamentos ativos no backup: {String(inspectResult.manifest.activeEquipments ?? 'N/D')} · Criado em:{' '}
                {String(inspectResult.manifest.createdAt ?? '')}
              </div>
              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleRestoreConfirmed}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-amber-600 text-white font-medium"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Confirmar Restauração Completa
                </button>
                <button
                  type="button"
                  onClick={() => setInspectResult(null)}
                  className="px-3 py-1.5 rounded border border-slate-300"
                >
                  Cancelar
                </button>
              </div>
            </div>
          )}

          <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl text-xs">
            {backups.map((b) => (
              <div key={b.id} className="p-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-semibold">{b.filename}</span> ·{' '}
                  <span className="text-slate-500">
                    {(b.size_bytes / 1024 / 1024).toFixed(2)} MB · {b.backup_type} · {b.created_by}
                  </span>
                </div>
                {canBackups && (
                  <a
                    href={buildAuthenticatedFileUrl(`/api/backups/${encodeURIComponent(b.filename)}/download`)}
                    className="inline-flex items-center gap-1 text-blue-600 hover:underline font-medium"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Baixar .zip
                  </a>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {subTab === 'rede' && (
        <div className={`grid grid-cols-1 ${isAdmin ? 'lg:grid-cols-2' : ''} gap-4`}>
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
            <h3 className="font-display font-semibold text-base flex items-center gap-2">
              <Wifi className="w-5 h-5 text-blue-600" />
              Acesso pelo Celular na Rede Wi-Fi Local
            </h3>
            <p className="text-xs text-slate-500">
              Abra o Chrome ou Edge no celular conectado ao mesmo Wi-Fi deste computador e acesse o endereço ou leia o QR Code abaixo (não requer instalar aplicativo).
            </p>
            {networkInfo && (
              <div className="flex flex-col sm:flex-row items-center gap-4">
                <img
                  src={networkInfo.qrDataUrl}
                  alt="QR Code Acesso Wi-Fi"
                  className="w-40 h-40 border border-slate-200 rounded-lg bg-white p-1"
                />
                <div className="space-y-2 text-xs flex-1">
                  <div className="font-semibold">
                    Porta em execução: <span className="font-mono">{networkInfo.port}</span> · Configurada:{' '}
                    <span className="font-mono">{networkInfo.configuredPort || networkInfo.port}</span>
                  </div>
                  {networkInfo.lanIps.length === 0 ? (
                    <div className="font-mono text-slate-600">{networkInfo.primaryUrl}</div>
                  ) : (
                    networkInfo.lanIps.map((ip) => (
                      <div key={ip.ip} className="p-2 rounded border border-slate-200 dark:border-slate-800 font-mono space-y-0.5">
                        <div>
                          {ip.url} <span className="text-slate-400">({ip.interface})</span>
                        </div>
                        {ip.configuredUrl && ip.configuredUrl !== ip.url && (
                          <div className="text-[11px] text-blue-600 dark:text-blue-400">
                            Próxima inicialização: {ip.configuredUrl}
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5 text-xs">
              <div className="font-semibold">Opções de Porta do Servidor Local (Wi-Fi / Windows):</div>
              <div className="flex flex-wrap gap-1.5">
                {(networkInfo?.availablePorts || [3000, 5000, 8000, 8080, 8888]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    disabled={!canSettings}
                    onClick={() => setSelectedPort(p)}
                    className={`px-3 py-1.5 rounded-lg font-mono border transition-colors ${
                      selectedPort === p
                        ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-semibold'
                        : 'border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    :{p}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  disabled={!canSettings}
                  value={selectedPort}
                  onChange={(e) => setSelectedPort(Number(e.target.value))}
                  placeholder="Outra porta (1024-65535)"
                  className="w-44 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono"
                />
                {canSettings && (
                  <button
                    type="button"
                    onClick={handleSavePort}
                    className="px-3.5 py-2 rounded-lg font-medium text-white"
                    style={{ backgroundColor: 'var(--tec-button-bg)' }}
                  >
                    Salvar Porta
                  </button>
                )}
              </div>
              <p className="text-[11px] text-slate-500">
                Se a porta padrão 3000 estiver ocupada no computador, escolha 5000, 8000, 8080, 8888 ou digite qualquer porta livre (1024–65535). O executável Windows também troca automaticamente para uma porta livre se a configurada estiver em uso.
              </p>
            </div>
          </div>

          {isAdmin && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 text-xs">
              <h3 className="font-display font-semibold text-base flex items-center gap-2">
                <FolderCog className="w-5 h-5 text-blue-600" />
                Pastas TEC & Pacote Windows .EXE (GitHub)
              </h3>
              <div className="space-y-2">
                <label className="block font-medium">Diretório Base Configurável (`TEC/`):</label>
                <div className="flex gap-2">
                  <input
                    value={customRootPath}
                    onChange={(e) => setCustomRootPath(e.target.value)}
                    className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono"
                  />
                  <button
                    type="button"
                    onClick={handleSaveRootPath}
                    className="px-3 py-2 rounded-lg font-medium text-white"
                    style={{ backgroundColor: 'var(--tec-button-bg)' }}
                  >
                    Salvar Caminho
                  </button>
                </div>
              </div>

              <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 space-y-2">
                <div className="font-semibold">Pacote Python FastAPI + GitHub Actions (.exe Windows 10/11 64-bit)</div>
                <p className="text-slate-500">
                  Baixe os códigos completos do servidor Python FastAPI, workflow `.github/workflows/build-exe.yml`, scripts `.bat` do Windows e manuais para publicar no GitHub e gerar o executável `.exe`.
                </p>
                <a
                  href={buildAuthenticatedFileUrl('/api/system/download-windows-kit')}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg font-medium text-white"
                  style={{ backgroundColor: 'var(--tec-button-bg)' }}
                >
                  <Download className="w-4 h-4" />
                  Baixar Kit Windows + GitHub EXE (.zip)
                </a>
              </div>
            </div>
          )}
        </div>
      )}
      {passwordTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <form
            onSubmit={handleChangeUserPassword}
            className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-display font-semibold text-base flex items-center gap-2">
                  <KeyRound className="w-4 h-4 text-blue-600" />
                  Alterar Senha de Usuário
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {passwordTarget.full_name} (@{passwordTarget.username}) · {passwordTarget.role}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPasswordTarget(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-medium mb-1">Nova Senha (mín. 4 caracteres)</label>
                <input
                  type="password"
                  required
                  minLength={4}
                  maxLength={128}
                  autoFocus
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Digite a nova senha"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Confirmar Nova Senha</label>
                <input
                  type="password"
                  required
                  minLength={4}
                  maxLength={128}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Repita a nova senha"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                />
              </div>
              {pwError && (
                <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300">
                  {pwError}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setPasswordTarget(null)}
                className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={pwLoading}
                className="px-4 py-2 text-xs font-medium text-white rounded-lg disabled:opacity-60"
                style={{ backgroundColor: 'var(--tec-button-bg)' }}
              >
                {pwLoading ? 'Salvando...' : 'Salvar Nova Senha'}
              </button>
            </div>
          </form>
        </div>
      )}

      {editUserTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 overflow-y-auto">
          <form
            onSubmit={handleSaveEditUser}
            className="w-full max-w-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 shadow-xl my-8"
          >
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-display font-semibold text-base flex items-center gap-2">
                  <SlidersHorizontal className="w-4 h-4 text-indigo-600" />
                  Editar Usuário e Autorizações Individuais
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  @{editUserTarget.username} · {editUserForm.permissions.length} de {PERMISSION_META.length} autorizações selecionadas
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditUserTarget(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block font-medium mb-1">Nome Completo</label>
                <input
                  type="text"
                  required
                  value={editUserForm.full_name}
                  onChange={(e) => setEditUserForm((p) => ({ ...p, full_name: e.target.value }))}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Perfil Base</label>
                <select
                  value={editUserForm.role}
                  onChange={(e) => setEditUserForm((p) => ({ ...p, role: e.target.value as UserRole }))}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                >
                  <option value="OPERADOR">OPERADOR</option>
                  <option value="SUPERVISOR">SUPERVISOR</option>
                  <option value="CONSULTA">CONSULTA</option>
                  {isAdmin && <option value="ADMINISTRADOR">ADMINISTRADOR</option>}
                </select>
              </div>
            </div>

            <div className="space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-700 dark:text-slate-200">
                  Selecione as autorizações uma por uma:
                </span>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setEditUserForm((p) => ({
                        ...p,
                        permissions: [...(roleDefaultsMap[p.role] || DEFAULT_ROLE_PERMISSIONS[p.role])],
                      }))
                    }
                    className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    Aplicar padrão ({editUserForm.role})
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setEditUserForm((p) => ({ ...p, permissions: PERMISSION_META.map((m) => m.key) }))
                    }
                    className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    Marcar todas
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditUserForm((p) => ({ ...p, permissions: [] }))}
                    className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    Desmarcar todas
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-72 overflow-y-auto pr-1">
                {PERMISSION_META.map((perm) => {
                  const checked = editUserForm.permissions.includes(perm.key);
                  return (
                    <label
                      key={perm.key}
                      className={`flex items-start gap-2 p-2.5 rounded-lg border cursor-pointer transition-colors ${
                        checked
                          ? 'border-indigo-400 bg-indigo-50/70 dark:bg-indigo-950/30 dark:border-indigo-800'
                          : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleEditUserPerm(perm.key)}
                        className="mt-0.5 rounded accent-indigo-600"
                      />
                      <span className="leading-tight">
                        <span className="block font-medium text-slate-800 dark:text-slate-100">{perm.label}</span>
                        <span className="block text-[10px] text-slate-500">{perm.group}</span>
                      </span>
                    </label>
                  );
                })}
              </div>

              {editUserForm.role === 'ADMINISTRADOR' && (
                <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200">
                  Nota: usuários com perfil <strong>ADMINISTRADOR</strong> possuem acesso administrativo completo por padrão. Para restringir módulos específicos, selecione <strong>SUPERVISOR</strong>, <strong>OPERADOR</strong> ou <strong>CONSULTA</strong> e marque apenas as autorizações desejadas.
                </div>
              )}

              {editUserError && (
                <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300">
                  {editUserError}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setEditUserTarget(null)}
                className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={editUserLoading}
                className="px-4 py-2 text-xs font-medium text-white rounded-lg disabled:opacity-60"
                style={{ backgroundColor: 'var(--tec-button-bg)' }}
              >
                {editUserLoading ? 'Salvando...' : 'Salvar Autorizações'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
