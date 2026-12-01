import { useState, useMemo } from 'react';
import { useHub } from '../lib/store';
import { useHubNav, tabsFor, ATTENTION_STATUSES } from '../lib/navigation';
import { getErpForTenant, groupTenantsByErp } from '../config/erpRegistry';
import {
  Layers,
  Menu,
  X,
  LogOut,
  RefreshCw,
  Plus,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';

/**
 * Sidebar: the gateway (admin) section and the list of ERP workspaces.
 * Clicking a workspace opens it; its own tabs live in the workspace header.
 */
export function Navbar() {
  const {
    activeTenantId,
    activeTenant,
    tenants,
    invoices,
    validationErrors,
    refreshAll,
    currentUser,
    logout,
  } = useHub() as any;
  const { scope, tab, openAdmin, openWorkspace, openOnboard } = useHubNav();

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isCollapsed, setIsCollapsed] = useState(() => {
    try { return localStorage.getItem('citta_sidebar_collapsed') === '1'; } catch { return false; }
  });

  const userRole = currentUser?.role || 'OPERATOR';
  const isAdmin = userRole === 'ADMIN';
  const adminTabs = tabsFor('admin', userRole);
  const grouped = useMemo(() => groupTenantsByErp(tenants as any), [tenants]);

  // Needs-attention count per workspace: rejected/failed invoices + open validation errors.
  const attentionFor = useMemo(() => {
    const counts = new Map<string, number>();
    for (const i of invoices || []) {
      if (ATTENTION_STATUSES.includes(i.status)) counts.set(i.tenantId, (counts.get(i.tenantId) || 0) + 1);
    }
    for (const e of validationErrors || []) {
      if (e.status === 'OPEN') counts.set(e.tenantId, (counts.get(e.tenantId) || 0) + 1);
    }
    return (id: string) => counts.get(id) || 0;
  }, [invoices, validationErrors]);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    await refreshAll();
    setTimeout(() => setIsRefreshing(false), 500);
  };

  const toggleCollapsed = () => {
    setIsCollapsed(v => {
      const nv = !v;
      try { localStorage.setItem('citta_sidebar_collapsed', nv ? '1' : '0'); } catch {}
      try { window.dispatchEvent(new CustomEvent('citta_sidebar_collapsed', { detail: nv })); } catch {}
      return nv;
    });
  };

  const goAdmin = (id: string) => { openAdmin(id); setIsMobileMenuOpen(false); };
  const goWorkspace = (id: string) => { openWorkspace(id); setIsMobileMenuOpen(false); };

  const locationLabel = scope === 'admin' ? 'Gateway' : (activeTenant?.name || 'No workspace');

  // A plain render function, deliberately NOT a nested component: a nested
  // component gets a new identity every render and React would remount the
  // whole sidebar (scroll reset, lost focus) on every data refresh.
  const renderSidebarContent = () => (
    <div className="flex h-full max-h-screen flex-col overflow-hidden border-r border-chrome-line bg-chrome font-sans text-chrome-ink shadow-xl">
      <div className="shrink-0 border-b border-chrome-line p-5">
        <div className="flex items-center space-x-3">
          <div className="flex shrink-0 items-center justify-center rounded-lg bg-accent p-2 text-white">
            <Layers className="h-5 w-5 text-white" />
          </div>
          <h1 className="text-sm font-bold leading-none tracking-tight text-white">Citta Gateway</h1>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overflow-x-hidden px-3 py-4">
        {isAdmin && (
          <div>
            <p className="mb-1.5 px-3 text-xs font-semibold uppercase tracking-wider text-chrome-ink-soft">Gateway</p>
            <div className="space-y-1">
              {adminTabs.map(t => {
                const Icon = t.icon;
                const isActive = scope === 'admin' && tab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => goAdmin(t.id)}
                    aria-current={isActive ? 'page' : undefined}
                    className={`flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                      isActive ? 'bg-accent text-white' : 'text-chrome-ink-soft hover:bg-chrome-line/60 hover:text-white'
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    <span>{t.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div>
          <p className="mb-1.5 px-3 text-xs font-semibold uppercase tracking-wider text-chrome-ink-soft">ERP workspaces</p>
          {(tenants || []).length === 0 ? (
            <p className="px-3 text-xs text-chrome-ink-soft">No workspaces yet.</p>
          ) : (
            <div className="space-y-3">
              {Object.entries(grouped).map(([groupLabel, groupTenants]: any) => (
                <div key={groupLabel}>
                  <p className="px-3 pb-1 text-[11px] font-medium text-chrome-ink-soft/80">{groupLabel}</p>
                  <div className="space-y-1">
                    {groupTenants.map((t: any) => {
                      const Icon = getErpForTenant(t.platformType).icon;
                      const isActive = scope === 'workspace' && activeTenantId === t.id;
                      const count = attentionFor(t.id);
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => goWorkspace(t.id)}
                          aria-current={isActive ? 'page' : undefined}
                          title={t.name}
                          className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                            isActive ? 'bg-accent text-white' : 'text-chrome-ink-soft hover:bg-chrome-line/60 hover:text-white'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <Icon className="h-4 w-4 shrink-0" />
                            <span className="truncate">{t.name}</span>
                          </span>
                          {count > 0 && (
                            <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-bold ${
                              isActive ? 'bg-white/20 text-white' : 'border border-rose-500/30 bg-rose-500/20 text-rose-300'
                            }`}>
                              {count}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {isAdmin && (
        <div className="shrink-0 border-t border-chrome-line bg-black/20 p-4">
          <button
            type="button"
            onClick={() => { openOnboard(); setIsMobileMenuOpen(false); }}
            className="flex w-full cursor-pointer items-center justify-center space-x-2 rounded-lg bg-accent py-2 text-xs font-semibold text-white shadow-sm transition-all hover:bg-accent-strong"
          >
            <Plus className="h-4 w-4 text-white" />
            <span>Onboard ERP</span>
          </button>
        </div>
      )}

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-chrome-line bg-black/25 p-4 text-xs">
        <div className="flex max-w-[140px] shrink-0 items-center space-x-2.5 truncate">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-accent/30 bg-accent/20 text-xs font-bold text-accent-bright">
            {currentUser?.name?.substring(0, 2).toUpperCase() || 'OP'}
          </div>
          <div className="flex flex-col truncate text-left">
            <span className="truncate font-semibold leading-tight text-white">{currentUser?.name}</span>
            <span className="text-xs font-medium capitalize text-chrome-ink-soft">{currentUser?.role?.toLowerCase()}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" onClick={handleRefresh} title="Refresh" className="cursor-pointer rounded-lg bg-chrome-line p-1.5 text-chrome-ink transition-colors hover:text-white">
            <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin text-accent-bright' : ''}`} />
          </button>
          <button type="button" onClick={logout} title="Log out" className="cursor-pointer rounded-lg bg-chrome-line p-1.5 text-chrome-ink transition-colors hover:bg-rose-600 hover:text-white">
            <LogOut className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <header className="sticky top-0 z-40 flex h-14 items-center justify-between border-b border-chrome-line bg-chrome px-4 font-sans text-white shadow-sm lg:hidden">
        <div className="flex items-center space-x-2.5">
          <button
            type="button"
            onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)}
            aria-label={isMobileMenuOpen ? 'Close navigation' : 'Open navigation'}
            className="cursor-pointer rounded-lg border border-chrome-line bg-chrome-line/80 p-1.5 text-chrome-ink transition-colors hover:text-white focus:outline-none"
          >
            {isMobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
          <div className="flex items-center space-x-2">
            <div className="flex shrink-0 items-center justify-center rounded-lg bg-accent p-1.5 font-bold text-white">
              <Layers className="h-4 w-4 text-white" />
            </div>
            <span className="text-sm font-bold tracking-tight text-white">Citta Gateway</span>
          </div>
        </div>
        <div className="flex items-center space-x-2">
          <span className="max-w-[120px] truncate rounded-full border border-chrome-line bg-chrome-line px-2.5 py-1 text-xs font-medium text-chrome-ink">
            {locationLabel}
          </span>
          <button type="button" onClick={handleRefresh} aria-label="Refresh" className="cursor-pointer rounded-lg border border-chrome-line bg-chrome-line/80 p-1.5 text-chrome-ink transition-colors hover:text-white">
            <RefreshCw className={`h-4 w-4 ${isRefreshing ? 'animate-spin text-accent-bright' : ''}`} />
          </button>
        </div>
      </header>

      {isMobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="fixed inset-0 bg-ink/70" onClick={() => setIsMobileMenuOpen(false)} />
          <div className="relative flex h-full w-full max-w-xs flex-1 flex-col bg-chrome shadow-xl">
            <button
              type="button"
              onClick={() => setIsMobileMenuOpen(false)}
              aria-label="Close navigation"
              className="absolute right-3 top-3 z-10 flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg border border-chrome-line bg-chrome-line/80 text-chrome-ink transition-colors hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
            <div className="flex h-full min-h-0 flex-col overflow-y-auto">{renderSidebarContent()}</div>
          </div>
        </div>
      )}

      <aside className={`fixed inset-y-0 left-0 z-30 hidden lg:flex lg:flex-shrink-0 ${isCollapsed ? 'lg:w-16' : 'lg:w-64 xl:w-72'}`}>
        <div className="relative flex h-full w-full flex-col">
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!isCollapsed}
            title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="absolute -right-3.5 top-6 z-40 flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-line-strong bg-panel text-ink-soft shadow-sm transition-colors hover:border-accent hover:text-accent"
          >
            {isCollapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
          </button>
          {/* h-full is load-bearing: the sidebar sizes itself with h-full. */}
          <div className={isCollapsed ? 'hidden h-full min-h-0' : 'h-full min-h-0'}>{renderSidebarContent()}</div>
          {isCollapsed && (
            <div className="flex h-full flex-col border-r border-chrome-line bg-chrome text-chrome-ink">
              <div className="flex flex-col items-center gap-2 border-b border-chrome-line p-3">
                <div className="rounded-lg bg-accent p-2 text-white"><Layers className="h-4 w-4" /></div>
              </div>
              <div className="flex-1 space-y-1 overflow-y-auto py-3">
                {adminTabs.map(t => {
                  const Icon = t.icon;
                  const isActive = scope === 'admin' && tab === t.id;
                  return (
                    <button key={t.id} type="button" onClick={() => goAdmin(t.id)} title={t.label} className={`flex w-full cursor-pointer justify-center py-2.5 ${isActive ? 'bg-white/10 text-white' : 'text-chrome-ink-soft hover:bg-chrome-line hover:text-white'}`}>
                      <Icon className="h-4 w-4" />
                    </button>
                  );
                })}
                {isAdmin && (tenants || []).length > 0 && <div className="mx-3 my-2 border-t border-chrome-line" />}
                {(tenants || []).map((t: any) => {
                  const Icon = getErpForTenant(t.platformType).icon;
                  const isActive = scope === 'workspace' && activeTenantId === t.id;
                  return (
                    <button key={t.id} type="button" onClick={() => goWorkspace(t.id)} title={t.name} className={`flex w-full cursor-pointer justify-center py-2.5 ${isActive ? 'bg-white/10 text-white' : 'text-chrome-ink-soft hover:bg-chrome-line hover:text-white'}`}>
                      <Icon className="h-4 w-4" />
                    </button>
                  );
                })}
              </div>
              <div className="flex flex-col items-center gap-2 border-t border-chrome-line p-2">
                <button type="button" onClick={handleRefresh} title="Refresh" className="cursor-pointer rounded-lg bg-chrome-line p-2 text-chrome-ink"><RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} /></button>
                <button type="button" onClick={logout} title="Log out" className="cursor-pointer rounded-lg bg-chrome-line p-2 text-chrome-ink hover:bg-rose-600 hover:text-white"><LogOut className="h-3.5 w-3.5" /></button>
              </div>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
