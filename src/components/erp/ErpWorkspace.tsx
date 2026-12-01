import { useHub } from '../../lib/store';
import { useHubNav, tabsFor, ATTENTION_STATUSES } from '../../lib/navigation';
import { getErpForTenant } from '../../config/erpRegistry';
import { OverviewTab } from '../OverviewTab';
import { ConnectionsTab } from '../ConnectionsTab';
import { InvoicesTab } from '../InvoicesTab';
import { ValidationTab } from '../ValidationTab';
import { DirectoriesTab } from '../DirectoriesTab';
import { SettingsTab } from '../SettingsTab';
import { AuditLogTab } from '../AuditLogTab';
import { ChevronLeft } from 'lucide-react';

/**
 * One ERP workspace: its own header and tabs, every tab scoped to this
 * workspace. Admins get a way back to the gateway overview.
 */
export function ErpWorkspace() {
  const { activeTenant, currentUser, invoices, validationErrors } = useHub() as any;
  const { tab, setTab, openAdmin, openOnboard } = useHubNav();
  if (!activeTenant) return <p className="py-16 text-center text-sm text-ink-soft">Loading workspace…</p>;

  const role = currentUser?.role || 'OPERATOR';
  const tabs = tabsFor('workspace', role);
  const activeTab = tabs.some(t => t.id === tab) ? tab : 'overview';
  const erp = getErpForTenant(activeTenant.platformType);
  const ErpIcon = erp.icon;

  const attention = (invoices || []).filter((i: any) => i.tenantId === activeTenant.id && ATTENTION_STATUSES.includes(i.status)).length;
  const openErrors = (validationErrors || []).filter((e: any) => e.tenantId === activeTenant.id && e.status === 'OPEN').length;
  const badge: Record<string, number> = { invoices: attention, validation: openErrors };

  return (
    <div className="space-y-6">
      <div className="rounded-lg border border-line bg-panel">
        <div className="flex flex-col gap-3 px-5 pt-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            {role === 'ADMIN' && (
              <button
                type="button"
                onClick={() => openAdmin('overview')}
                className="mb-1 inline-flex cursor-pointer items-center gap-1 text-xs text-ink-soft hover:text-accent"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                All workspaces
              </button>
            )}
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-panel-muted text-ink-soft">
                <ErpIcon className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <p className="truncate text-base font-semibold text-ink">{activeTenant.name}</p>
                <p className="truncate text-xs text-ink-faint">{erp.label} workspace</p>
              </div>
            </div>
          </div>
        </div>
        <nav className="mt-3 flex gap-1 overflow-x-auto px-3" aria-label="Workspace sections">
          {tabs.map(t => {
            const Icon = t.icon;
            const isActive = activeTab === t.id;
            const count = badge[t.id] ?? 0;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors ${
                  isActive ? 'border-accent text-ink' : 'border-transparent text-ink-soft hover:text-ink'
                }`}
              >
                <Icon className="h-4 w-4" />
                {t.label}
                {count > 0 && (
                  <span className="rounded-full border border-rose-200 bg-rose-50 px-1.5 text-xs font-semibold text-rose-700">{count}</span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      {activeTab === 'overview' && <OverviewTab />}
      {activeTab === 'connections' && <ConnectionsTab onResumeConnect={() => openOnboard(activeTenant)} />}
      {activeTab === 'invoices' && <InvoicesTab />}
      {activeTab === 'validation' && <ValidationTab />}
      {activeTab === 'directories' && <DirectoriesTab />}
      {activeTab === 'settings' && <SettingsTab />}
      {activeTab === 'audit' && <AuditLogTab />}
    </div>
  );
}
