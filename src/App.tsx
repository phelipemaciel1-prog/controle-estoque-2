import React, { useCallback, useEffect, useState } from 'react';
import {
  ClipboardCheck,
  FileSpreadsheet,
  FileText,
  History,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  Recycle,
  ScanBarcode,
  Settings,
  Sun,
  Wifi,
  WifiOff,
  Wrench,
  X,
} from 'lucide-react';
import { EquipmentDetailModal } from './components/EquipmentDetailModal';
import { ExitsView } from './components/ExitsView';
import { ImportView } from './components/ImportView';
import { InventoryView } from './components/InventoryView';
import { LoginView } from './components/LoginView';
import { OficinaView } from './oficina/OficinaView';
import { ReportsView } from './components/ReportsView';
import { ScannerOcrView } from './components/ScannerOcrView';
import { ScrapFiscalView } from './components/ScrapFiscalView';
import { SettingsBackupView } from './components/SettingsBackupView';
import { StockDashboard } from './components/StockDashboard';
import { apiFetch, getAuthToken, setAuthToken, useLiveSync } from './lib/api';
import type { AuthUser, CatalogItem, CompanySettings, ThemeSettings } from './types';

type NavTab =
  | 'estoque'
  | 'oficina'
  | 'importar'
  | 'scanner'
  | 'inventario'
  | 'sucatas'
  | 'saidas'
  | 'relatorios'
  | 'configuracoes';

const DEFAULT_COMPANY: CompanySettings = {
  name: 'REFRIMAXX - BRASÍLIA · Oficina TEC',
  cnpj: '',
  address: '',
  phone: '',
  logoDataUrl: '',
};

const DEFAULT_THEME: ThemeSettings = {
  mode: 'light',
  primary: '#1E40AF',
  secondary: '#0F766E',
  background: '#F4F5F7',
  surface: '#FFFFFF',
  menuBg: '#FFFFFF',
  buttonBg: '#1E40AF',
};

export default function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  const [activeTab, setActiveTab] = useState<NavTab>('estoque');
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);

  const [company, setCompany] = useState<CompanySettings>(DEFAULT_COMPANY);
  const [theme, setTheme] = useState<ThemeSettings>(DEFAULT_THEME);
  const [catalogs, setCatalogs] = useState<CatalogItem[]>([]);
  const [syncTrigger, setSyncTrigger] = useState(0);

  // Modal equipment sheet
  const [openRg, setOpenRg] = useState<string | null>(null);
  const [openRgTab, setOpenRgTab] = useState<'dados' | 'observacoes' | 'anexos' | 'fiscal' | 'historico'>('dados');
  const [preselectedExportRgs, setPreselectedExportRgs] = useState<string[]>([]);

  // Apply theme CSS variables and dark mode class
  useEffect(() => {
    const root = document.documentElement;
    if (theme.mode === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    root.style.setProperty('--tec-primary', theme.primary || '#1E40AF');
    root.style.setProperty('--tec-secondary', theme.secondary || '#0F766E');
    root.style.setProperty('--tec-button-bg', theme.buttonBg || theme.primary || '#1E40AF');
    if (theme.mode === 'light') {
      root.style.setProperty('--tec-bg', theme.background || '#F4F5F7');
      root.style.setProperty('--tec-surface', theme.surface || '#FFFFFF');
      root.style.setProperty('--tec-menu-bg', theme.menuBg || '#FFFFFF');
    } else {
      root.style.setProperty('--tec-bg', '#0F172A');
      root.style.setProperty('--tec-surface', '#1E293B');
      root.style.setProperty('--tec-menu-bg', '#111827');
    }
  }, [theme]);

  const loadBootstrap = useCallback(async () => {
    try {
      const boot = await apiFetch<{ company?: CompanySettings; theme?: ThemeSettings }>('/api/settings/bootstrap');
      if (boot.company) setCompany({ ...DEFAULT_COMPANY, ...boot.company });
      if (boot.theme) setTheme({ ...DEFAULT_THEME, ...boot.theme });
    } catch {
      // ignore
    }
  }, []);

  const loadAuthenticatedContext = useCallback(async () => {
    try {
      const [catRes, setRes] = await Promise.all([
        apiFetch<{ catalogs: CatalogItem[] }>('/api/catalogs'),
        apiFetch<{ settings: { company?: CompanySettings; theme?: ThemeSettings } }>('/api/settings'),
      ]);
      setCatalogs(catRes.catalogs);
      if (setRes.settings.company) setCompany({ ...DEFAULT_COMPANY, ...setRes.settings.company });
      if (setRes.settings.theme) setTheme({ ...DEFAULT_THEME, ...setRes.settings.theme });
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    loadBootstrap();
    const token = getAuthToken();
    if (!token) {
      setAuthChecked(true);
      return;
    }
    apiFetch<{ user: AuthUser }>('/api/auth/me')
      .then((res) => {
        setUser(res.user);
        return loadAuthenticatedContext();
      })
      .catch(() => {
        setAuthToken(null);
        setUser(null);
      })
      .finally(() => setAuthChecked(true));
  }, [loadBootstrap, loadAuthenticatedContext]);

  const { connected: wsConnected } = useLiveSync(Boolean(user), () => {
    setSyncTrigger((n) => n + 1);
    loadAuthenticatedContext();
  });

  const handleLogout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    setAuthToken(null);
    setUser(null);
  };

  const toggleQuickDarkMode = async () => {
    const next: ThemeSettings = { ...theme, mode: theme.mode === 'dark' ? 'light' : 'dark' };
    setTheme(next);
    if (user && (user.role === 'ADMINISTRADOR' || user.permissions.includes('manage_settings'))) {
      try {
        await apiFetch('/api/settings/theme', { method: 'PUT', body: JSON.stringify(next) });
      } catch {
        // ignore if non-admin
      }
    }
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-500">
        Conectando ao servidor ESTOQUE TEC. MOVIMENTAÇÃO...
      </div>
    );
  }

  if (!user) {
    return (
      <LoginView
        company={company}
        onSuccess={(u) => {
          setUser(u);
          loadAuthenticatedContext();
        }}
      />
    );
  }

  const navItems: Array<{ id: NavTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'estoque', label: 'Painel de Estoque', icon: LayoutDashboard },
    { id: 'oficina', label: 'Oficina (OS)', icon: Wrench },
    { id: 'importar', label: 'Importar Log Smart', icon: FileSpreadsheet },
    { id: 'scanner', label: 'Scanner / OCR', icon: ScanBarcode },
    { id: 'inventario', label: 'Inventário', icon: ClipboardCheck },
    { id: 'sucatas', label: 'Sucatas & Fiscal', icon: Recycle },
    { id: 'saidas', label: 'Histórico de Saídas', icon: History },
    { id: 'relatorios', label: 'Relatórios & PDF', icon: FileText },
    { id: 'configuracoes', label: 'Configurações & Backup', icon: Settings },
  ];

  const activeNavObj = navItems.find((n) => n.id === activeTab);

  return (
    <div className="min-h-screen flex flex-col md:flex-row text-slate-900 dark:text-slate-100">
      {/* Desktop Sidebar */}
      <aside
        className="no-print hidden md:flex md:w-64 md:flex-col md:fixed md:inset-y-0 border-r border-slate-200 dark:border-slate-800 z-30"
        style={{ backgroundColor: 'var(--tec-menu-bg)' }}
      >
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-3">
          {company.logoDataUrl ? (
            <img src={company.logoDataUrl} alt="Logo" className="w-9 h-9 rounded-lg object-contain bg-white border" />
          ) : (
            <div
              className="w-9 h-9 rounded-lg flex items-center justify-center text-white font-display font-bold text-sm shrink-0"
              style={{ backgroundColor: 'var(--tec-primary)' }}
            >
              TEC
            </div>
          )}
          <div className="min-w-0">
            <div className="font-display font-bold text-xs leading-tight truncate" title="ESTOQUE TEC. MOVIMENTAÇÃO">
              ESTOQUE TEC. MOVIMENTAÇÃO
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">{company.name}</div>
          </div>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-xs font-medium transition-colors text-left ${
                  active
                    ? 'text-white'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
                style={active ? { backgroundColor: 'var(--tec-primary)' } : undefined}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-slate-200 dark:border-slate-800 space-y-2 text-xs">
          <div className="flex items-center justify-between px-2 py-1 rounded bg-slate-100 dark:bg-slate-800/60">
            <span className="flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300">
              {wsConnected ? (
                <Wifi className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <WifiOff className="w-3.5 h-3.5 text-amber-600" />
              )}
              {wsConnected ? 'Sincronizado (Wi-Fi)' : 'Reconectando...'}
            </span>
            <button
              type="button"
              onClick={toggleQuickDarkMode}
              className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700"
              title="Alternar Claro / Escuro"
            >
              {theme.mode === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            </button>
          </div>
          <div className="flex items-center justify-between px-2">
            <div className="min-w-0">
              <div className="font-medium truncate">{user.full_name}</div>
              <div className="text-[10px] text-slate-500 font-mono">{user.role}</div>
            </div>
            <button
              type="button"
              onClick={handleLogout}
              className="p-1.5 rounded-lg text-slate-500 hover:text-red-600 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="Sair"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="print-main flex-1 md:pl-64 flex flex-col min-h-screen pb-16 md:pb-0">
        {/* Top Bar */}
        <header className="no-print sticky top-0 z-20 bg-white/95 dark:bg-slate-900/95 backdrop-blur border-b border-slate-200 dark:border-slate-800 px-4 py-3 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="md:hidden text-[10px] font-bold uppercase tracking-wider text-blue-700 dark:text-blue-400 truncate">
              ESTOQUE TEC. MOVIMENTAÇÃO
            </div>
            <h1 className="font-display font-bold text-base sm:text-lg truncate">
              {activeNavObj?.label}
            </h1>
          </div>
          <div className="flex items-center gap-2 md:hidden">
            <span className="text-[11px] font-mono text-slate-500">{user.username}</span>
            <button
              type="button"
              onClick={toggleQuickDarkMode}
              className="p-2 rounded-lg border border-slate-200 dark:border-slate-700"
            >
              {theme.mode === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
        </header>

        <main className="flex-1 p-3 sm:p-5 max-w-[1600px] w-full mx-auto">
          {activeTab === 'estoque' && (
            <StockDashboard
              user={user}
              company={company}
              catalogs={catalogs}
              syncTrigger={syncTrigger}
              onOpenEquipment={(rg) => {
                setOpenRgTab('dados');
                setOpenRg(rg);
              }}
              onQuickExportSelected={(rgs) => {
                setPreselectedExportRgs(rgs);
                setActiveTab('relatorios');
              }}
            />
          )}

          {activeTab === 'oficina' && (
            <OficinaView
              user={user}
              syncTrigger={syncTrigger}
              onOpenEquipmentInStock={(rg) => {
                setOpenRgTab('dados');
                setOpenRg(rg);
              }}
              onStockUpdated={() => setSyncTrigger((n) => n + 1)}
            />
          )}

          {activeTab === 'importar' && <ImportView user={user} syncTrigger={syncTrigger} />}

          {activeTab === 'scanner' && (
            <ScannerOcrView
              syncTrigger={syncTrigger}
              onOpenEquipment={(rg) => {
                setOpenRgTab('dados');
                setOpenRg(rg);
              }}
            />
          )}

          {activeTab === 'inventario' && (
            <InventoryView
              user={user}
              catalogs={catalogs}
              syncTrigger={syncTrigger}
              onOpenEquipment={(rg) => {
                setOpenRgTab('dados');
                setOpenRg(rg);
              }}
            />
          )}

          {activeTab === 'sucatas' && (
            <ScrapFiscalView
              syncTrigger={syncTrigger}
              onOpenFiscalSheet={(rg) => {
                setOpenRgTab('fiscal');
                setOpenRg(rg);
              }}
            />
          )}

          {activeTab === 'saidas' && (
            <ExitsView
              user={user}
              syncTrigger={syncTrigger}
              onOpenEquipment={(rg) => {
                setOpenRgTab('historico');
                setOpenRg(rg);
              }}
            />
          )}

          {activeTab === 'relatorios' && (
            <ReportsView
              company={company}
              catalogs={catalogs}
              preselectedRgs={preselectedExportRgs}
            />
          )}

          {activeTab === 'configuracoes' && (
            <SettingsBackupView
              user={user}
              company={company}
              theme={theme}
              catalogs={catalogs}
              onRefreshAll={() => {
                loadAuthenticatedContext();
                setSyncTrigger((n) => n + 1);
              }}
            />
          )}
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <nav className="no-print md:hidden fixed bottom-0 inset-x-0 z-30 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 grid grid-cols-5 h-16">
        {[
          { id: 'estoque' as NavTab, label: 'Estoque', icon: LayoutDashboard },
          { id: 'scanner' as NavTab, label: 'Scanner', icon: ScanBarcode },
          { id: 'inventario' as NavTab, label: 'Inventário', icon: ClipboardCheck },
          { id: 'importar' as NavTab, label: 'Planilha', icon: FileSpreadsheet },
        ].map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setActiveTab(item.id);
                setMobileMoreOpen(false);
              }}
              className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
                active ? 'text-blue-600 dark:text-blue-400' : 'text-slate-500'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span>{item.label}</span>
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => setMobileMoreOpen((v) => !v)}
          className="flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium text-slate-500"
        >
          <Menu className="w-5 h-5" />
          <span>Mais</span>
        </button>
      </nav>

      {/* Mobile More Drawer */}
      {mobileMoreOpen && (
        <div className="md:hidden fixed inset-0 z-40 bg-slate-950/50 flex items-end">
          <div className="w-full bg-white dark:bg-slate-900 rounded-t-2xl p-4 space-y-2 border-t border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-slate-800">
              <span className="font-display font-semibold text-sm">Módulos & Sistema</span>
              <button type="button" onClick={() => setMobileMoreOpen(false)}>
                <X className="w-5 h-5" />
              </button>
            </div>
            {[
              { id: 'oficina' as NavTab, label: 'Oficina (Controle de OS)', icon: Wrench },
              { id: 'sucatas' as NavTab, label: 'Sucatas & Controle Fiscal', icon: Recycle },
              { id: 'saidas' as NavTab, label: 'Histórico de Saídas', icon: History },
              { id: 'relatorios' as NavTab, label: 'Relatórios & PDF', icon: FileText },
              { id: 'configuracoes' as NavTab, label: 'Configurações, Wi-Fi & Backup', icon: Settings },
            ].map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setActiveTab(item.id);
                    setMobileMoreOpen(false);
                  }}
                  className="w-full flex items-center gap-3 px-3 py-3 rounded-lg text-sm font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Icon className="w-4 h-4 text-blue-600" />
                  {item.label}
                </button>
              );
            })}
            <button
              type="button"
              onClick={handleLogout}
              className="w-full flex items-center gap-3 px-3 py-3 rounded-lg text-sm font-medium text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
            >
              <LogOut className="w-4 h-4" />
              Sair ({user.full_name})
            </button>
          </div>
        </div>
      )}

      {/* Global Technical Sheet Modal */}
      <EquipmentDetailModal
        rg={openRg}
        initialTab={openRgTab}
        user={user}
        company={company}
        catalogs={catalogs}
        syncTrigger={syncTrigger}
        onClose={() => setOpenRg(null)}
        onUpdated={() => setSyncTrigger((n) => n + 1)}
        onOpenInOficina={() => {
          setOpenRg(null);
          setActiveTab('oficina');
        }}
      />
    </div>
  );
}
