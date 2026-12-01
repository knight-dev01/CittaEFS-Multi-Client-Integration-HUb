import { useState, useEffect, useMemo } from 'react';
import { HubProvider, useHub } from './lib/store';
import { LoginScreen } from './components/LoginScreen';
import { Navbar } from './components/Navbar';
import { ErpWorkspace } from './components/erp/ErpWorkspace';
import { AdminView } from './components/admin/AdminView';
import { HubNavContext, type HubNav, type HubScope } from './lib/navigation';
import { OnboardClientModal } from './components/OnboardClientModal';
import { Layers } from 'lucide-react';
import { ToastProvider, useToast, setGlobalToast } from './components/ui/Toast';
import { Button } from './components/ui/Button';
import { Card } from './components/ui/Card';
import { EmptyState } from './components/ui/EmptyState';
import { ConfirmProvider } from './components/ui/ConfirmDialog';
import { ApiDocsPage } from './components/ApiDocsPage';

function LoadingScreen() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-canvas">
      <Layers className="mb-3 h-8 w-8 text-accent" strokeWidth={1.5} />
      <p className="text-sm text-ink-soft">Loading workspace</p>
    </div>
  );
}

function readStored(key: string): string | null {
  try { return typeof window !== 'undefined' ? localStorage.getItem(key) : null; } catch { return null; }
}
function writeStored(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch {}
}

function HubMainContent() {
  const { currentUser, login, isBgRefreshing, isInitialized, tenants, activeTenant, setActiveTenantId } = useHub() as any;
  const [isInitializing, setIsInitializing] = useState(true);

  // All useState calls must be at the top (React Rules of Hooks).
  // Two levels: the gateway admin view, and one ERP workspace at a time.
  const [scope, setScopeState] = useState<HubScope>(() => (readStored('citta_scope') === 'workspace' ? 'workspace' : 'admin'));
  const [adminTab, setAdminTab] = useState<string>(() => readStored('citta_admin_tab') || 'overview');
  const [workspaceTab, setWorkspaceTab] = useState<string>(() => readStored('citta_workspace_tab') || 'overview');
  const [isOnboardModalOpen, setIsOnboardModalOpen] = useState(false);
  const [onboardResumeTenant, setOnboardResumeTenant] = useState<any | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readStored('citta_sidebar_collapsed') === '1');

  useEffect(() => {
    if (typeof window !== 'undefined') {
      // Returning from the QuickBooks OAuth flow (or a deep link): land on the
      // active workspace's Connection tab.
      const params = new URLSearchParams(window.location.search);
      const path = window.location.pathname;
      if (
        path === '/connect-quickbooks' ||
        params.get('tab') === 'connectors' ||
        params.get('tab') === 'connections' ||
        params.has('qbo') ||
        params.get('connect') === 'qbo'
      ) {
        setScopeState('workspace');
        setWorkspaceTab('connections');
      }
    }
    const timer = setTimeout(() => setIsInitializing(false), 50);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    const handler = (e: any) => setSidebarCollapsed(!!e.detail);
    const onStorage = () => setSidebarCollapsed(readStored('citta_sidebar_collapsed') === '1');
    window.addEventListener('citta_sidebar_collapsed' as any, handler);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('citta_sidebar_collapsed' as any, handler);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // Opens the onboarding modal: with no args for a brand-new client, or with an
  // existing tenant to resume its step-2 connect flow.
  const openOnboardModal = (resumeTenant?: any) => {
    setOnboardResumeTenant(resumeTenant || null);
    setIsOnboardModalOpen(true);
  };
  const closeOnboardModal = () => {
    setIsOnboardModalOpen(false);
    setOnboardResumeTenant(null);
  };

  const hasTenant = tenants && tenants.length > 0;

  useEffect(() => {
    const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const hasQboRedirect = params?.has('qbo') || params?.get('tab') === 'connectors' || params?.get('connect') === 'qbo';
    if (isInitialized && !hasTenant && currentUser && !hasQboRedirect) openOnboardModal();
  }, [isInitialized, hasTenant, currentUser]);

  const userRole = currentUser?.role || 'OPERATOR';
  // Operators belong to one workspace; only admins see the gateway level.
  const effectiveScope: HubScope = userRole === 'ADMIN' && (scope === 'admin' || !activeTenant) ? 'admin' : 'workspace';

  const nav: HubNav = useMemo(() => ({
    scope: effectiveScope,
    tab: effectiveScope === 'admin' ? adminTab : workspaceTab,
    setTab: (tab: string) => {
      if (effectiveScope === 'admin') { setAdminTab(tab); writeStored('citta_admin_tab', tab); }
      else { setWorkspaceTab(tab); writeStored('citta_workspace_tab', tab); }
    },
    openAdmin: (tab = 'overview') => {
      setScopeState('admin'); writeStored('citta_scope', 'admin');
      setAdminTab(tab); writeStored('citta_admin_tab', tab);
    },
    openWorkspace: (tenantId: string, tab = 'overview') => {
      setActiveTenantId(tenantId);
      setScopeState('workspace'); writeStored('citta_scope', 'workspace');
      setWorkspaceTab(tab); writeStored('citta_workspace_tab', tab);
    },
    openOnboard: openOnboardModal,
  }), [effectiveScope, adminTab, workspaceTab, setActiveTenantId]);

  if (isInitializing && currentUser) return <LoadingScreen />;
  if (!currentUser) return <LoginScreen onLogin={login} />;

  return (
    <HubNavContext.Provider value={nav}>
      <div className="flex min-h-screen flex-col bg-canvas text-ink selection:bg-accent-soft selection:text-ink">
        {/* Background refresh indicator: 1px, no layout shift */}
        {isBgRefreshing && (
          <div className="pointer-events-none fixed left-0 right-0 top-0 z-50 h-0.5 overflow-hidden bg-accent-soft">
            <div className="animate-indeterminate h-full bg-accent" />
          </div>
        )}

        <Navbar />

        <div className={`flex min-w-0 flex-1 flex-col ${sidebarCollapsed ? 'lg:pl-16' : 'lg:pl-64 xl:pl-72'}`}>
          <main className="mx-auto w-full max-w-6xl flex-1 space-y-6 px-4 py-8 sm:px-6 lg:px-8">
            {effectiveScope === 'admin' ? (
              <AdminView />
            ) : !activeTenant ? (
              !isInitialized ? (
                <p className="py-16 text-center text-sm text-ink-soft">Loading workspace…</p>
              ) : (
                <Card>
                  <EmptyState
                    icon={Layers}
                    title="No ERP connected yet"
                    description="Connect QuickBooks Online or Odoo to start normalising invoices for CittaEFS."
                    action={userRole === 'ADMIN' ? <Button onClick={() => openOnboardModal()}>Connect an ERP</Button> : undefined}
                  />
                </Card>
              )
            ) : (
              <ErpWorkspace />
            )}
          </main>
        </div>

        {isOnboardModalOpen && (
          <OnboardClientModal onClose={closeOnboardModal} resumeTenant={onboardResumeTenant} />
        )}
      </div>
    </HubNavContext.Provider>
  );
}

function ToastBridge({ children }: { children: React.ReactNode }) {
  const t = useToast();
  useEffect(() => { setGlobalToast(t); }, [t]);
  return <>{children}</>;
}

export default function App() {
  // Public developer docs: no login, no workspace data.
  if (typeof window !== 'undefined' && /^\/docs\/?$/.test(window.location.pathname)) {
    return <ApiDocsPage />;
  }
  return (
    <ToastProvider>
      <ToastBridge>
        <ConfirmProvider>
          <HubProvider>
            <HubMainContent />
          </HubProvider>
        </ConfirmProvider>
      </ToastBridge>
    </ToastProvider>
  );
}
