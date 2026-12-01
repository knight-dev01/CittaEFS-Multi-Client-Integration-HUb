import { useState } from 'react';
import { useHub } from '../../lib/store';
import { useHubNav } from '../../lib/navigation';
import { getErpForTenant } from '../../config/erpRegistry';
import { useWorkspaceCounts } from './AdminOverview';
import { PageHeader } from '../ui/PageHeader';
import { Card } from '../ui/Card';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { StatusBadge } from '../ui/StatusBadge';
import { useConfirm } from '../ui/ConfirmDialog';
import { toastGlobal } from '../ui/Toast';
import { Building2, Plus, Trash2 } from 'lucide-react';

function formatWhen(value?: string | null): string {
  if (!value) return 'never';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

/** Admin list of ERP workspaces: open, onboard and remove. */
export function AdminWorkspaces() {
  const { tenants, deleteTenant } = useHub() as any;
  const { openWorkspace, openOnboard } = useHubNav();
  const countsFor = useWorkspaceCounts();
  const confirm = useConfirm();
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const remove = async (t: any) => {
    const proceed = await confirm({
      title: `Delete "${t.name}"?`,
      message: `This permanently deletes the workspace (${t.id}) and all of its invoices, customers, items, queue jobs and integrations. This cannot be undone.`,
      confirmLabel: 'Delete workspace',
      tone: 'danger',
      requireText: 'DELETE',
    });
    if (!proceed) return;
    setDeletingId(t.id);
    try {
      await deleteTenant(t.id);
    } catch (e: any) {
      toastGlobal('error', 'Could not delete workspace', e?.message || 'Failed to delete workspace');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Workspaces"
        subtitle="One workspace per connected ERP company. Each has its own invoices, validation queue, directories and settings."
        actions={(
          <Button onClick={() => openOnboard()}>
            <Plus className="h-3.5 w-3.5" />
            Onboard ERP
          </Button>
        )}
      />

      <Card>
        {(tenants || []).length === 0 ? (
          <EmptyState
            icon={Building2}
            title="No workspaces yet"
            description="Onboard a QuickBooks Online or Odoo company to create its workspace."
            action={<Button onClick={() => openOnboard()}>Onboard ERP</Button>}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-line bg-panel-muted text-xs font-medium text-ink-soft">
                  <th className="py-3 pl-5 pr-4">Workspace</th>
                  <th className="py-3 pr-4">ERP</th>
                  <th className="py-3 pr-4">Stage</th>
                  <th className="py-3 pr-4">Last sync</th>
                  <th className="py-3 pr-4">Attention</th>
                  <th className="py-3 pr-5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {(tenants || []).map((t: any) => {
                  const erp = getErpForTenant(t.platformType);
                  const c = countsFor(t.id);
                  return (
                    <tr key={t.id} className="hover:bg-panel-muted">
                      <td className="py-3 pl-5 pr-4">
                        <button type="button" onClick={() => openWorkspace(t.id)} className="cursor-pointer text-left font-medium text-ink hover:text-accent">
                          {t.name}
                        </button>
                        <p className="font-mono text-xs text-ink-faint">{t.id}</p>
                      </td>
                      <td className="py-3 pr-4 text-ink-soft">{erp.label}</td>
                      <td className="py-3 pr-4"><StatusBadge tone="neutral">{String(t.onboardingStatus || '—').replaceAll('_', ' ')}</StatusBadge></td>
                      <td className="py-3 pr-4 text-xs text-ink-soft">{formatWhen(t.lastSyncAt)}</td>
                      <td className="py-3 pr-4">
                        {c.attention + c.openErrors > 0
                          ? <StatusBadge tone="fail">{c.attention} invoice{c.attention === 1 ? '' : 's'} · {c.openErrors} validation</StatusBadge>
                          : <StatusBadge tone="ok">Clear</StatusBadge>}
                      </td>
                      <td className="py-3 pr-5">
                        <div className="flex justify-end gap-2">
                          <Button variant="secondary" size="sm" onClick={() => openWorkspace(t.id)}>Open</Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => remove(t)}
                            disabled={deletingId === t.id}
                            aria-label={`Delete workspace ${t.name}`}
                            title="Delete workspace"
                          >
                            <Trash2 className={`h-3.5 w-3.5 ${deletingId === t.id ? 'animate-pulse' : ''}`} />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
