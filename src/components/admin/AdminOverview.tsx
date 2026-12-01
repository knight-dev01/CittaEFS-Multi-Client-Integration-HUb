import { useCallback, useEffect, useMemo, useState } from 'react';
import { useHub } from '../../lib/store';
import { fetchWithAuth, parseJsonResponse } from '../../lib/api';
import { useHubNav, ATTENTION_STATUSES, IN_FLIGHT_STATUSES } from '../../lib/navigation';
import { getErpForTenant } from '../../config/erpRegistry';
import type { SystemMetrics } from '../../types';
import { PageHeader } from '../ui/PageHeader';
import { Card, CardHeader } from '../ui/Card';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { Notice } from '../ui/Notice';
import { StatusBadge } from '../ui/StatusBadge';
import { ConnectivityUptimeCard } from '../ConnectivityUptimeCard';
import { ArrowRight, Layers, Plus, RefreshCw } from 'lucide-react';

function StatTile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-lg border border-line bg-panel px-4 py-3">
      <p className="text-xs text-ink-soft">{label}</p>
      <p className="mt-1 text-2xl font-semibold tracking-tight text-ink">{value}</p>
      {note && <p className="mt-0.5 text-xs text-ink-faint">{note}</p>}
    </div>
  );
}

/** Per-workspace counts the cards show, from the ledger already loaded in the store. */
export function useWorkspaceCounts() {
  const { invoices, validationErrors } = useHub() as any;
  return useMemo(() => {
    const counts = new Map<string, { attention: number; inFlight: number; openErrors: number }>();
    const get = (id: string) => {
      if (!counts.has(id)) counts.set(id, { attention: 0, inFlight: 0, openErrors: 0 });
      return counts.get(id)!;
    };
    for (const inv of invoices || []) {
      if (ATTENTION_STATUSES.includes(inv.status)) get(inv.tenantId).attention += 1;
      else if (IN_FLIGHT_STATUSES.includes(inv.status)) get(inv.tenantId).inFlight += 1;
    }
    for (const err of validationErrors || []) {
      if (err.status === 'OPEN') get(err.tenantId).openErrors += 1;
    }
    return (tenantId: string) => counts.get(tenantId) ?? { attention: 0, inFlight: 0, openErrors: 0 };
  }, [invoices, validationErrors]);
}

export function AdminOverview() {
  const { tenants, isBgRefreshing } = useHub() as any;
  const { openWorkspace, openOnboard } = useHubNav();
  const countsFor = useWorkspaceCounts();
  const [total, setTotal] = useState<SystemMetrics | null>(null);
  const [perWorkspace, setPerWorkspace] = useState<Record<string, SystemMetrics>>({});
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const tenantIds = useMemo(() => (tenants || []).map((t: any) => t.id).join(','), [tenants]);

  const load = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const all = await parseJsonResponse<SystemMetrics>(await fetchWithAuth('/api/metrics'));
      setTotal(all);
      const ids = tenantIds ? tenantIds.split(',') : [];
      const entries = await Promise.all(ids.map(async id => {
        try {
          const res = await fetchWithAuth(`/api/metrics?tenantId=${encodeURIComponent(id)}`);
          return [id, await parseJsonResponse<SystemMetrics>(res)] as const;
        } catch {
          return null;
        }
      }));
      setPerWorkspace(Object.fromEntries(entries.filter(Boolean) as any));
    } catch (e: any) {
      setLoadError(e?.message || 'Could not load metrics');
    } finally {
      setIsLoading(false);
    }
  }, [tenantIds]);

  useEffect(() => { load(); }, [load]);

  const busy = isLoading || isBgRefreshing;
  const attentionTotal = (tenants || []).reduce((sum: number, t: any) => sum + countsFor(t.id).attention, 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Gateway overview"
        subtitle="Every ERP workspace sending invoices through the hub. Open a workspace to work on its invoices."
        actions={(
          <>
            <Button variant="secondary" onClick={load} disabled={busy}>
              <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
              {busy ? 'Refreshing…' : 'Refresh'}
            </Button>
            <Button onClick={() => openOnboard()}>
              <Plus className="h-3.5 w-3.5" />
              Onboard ERP
            </Button>
          </>
        )}
      />

      {loadError && <Notice tone="fail" title="Metrics unavailable">{loadError}</Notice>}

      {total && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <StatTile label="ERP workspaces" value={String((tenants || []).length)} note={`Gateway ${total.cittaGatewayStatus.toLowerCase()}`} />
          <StatTile label="Invoices processed" value={total.totalInvoicesProcessed.toLocaleString()} note="All workspaces" />
          <StatTile label="Stamp success rate" value={`${total.nrsStampSuccessRate}%`} note="APPROVED or SIGNED of all invoices" />
          <StatTile
            label="Need attention"
            value={attentionTotal.toLocaleString()}
            note={`${total.pendingValidationCount.toLocaleString()} open validation error${total.pendingValidationCount === 1 ? '' : 's'}`}
          />
        </div>
      )}

      <Card>
        <CardHeader title="ERP workspaces" meta="Click a workspace to open it" />
        {(tenants || []).length === 0 ? (
          <EmptyState
            icon={Layers}
            title="No ERP connected yet"
            description="Connect QuickBooks Online or Odoo to start sending invoices to CittaEFS."
            action={<Button onClick={() => openOnboard()}>Connect an ERP</Button>}
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-2 xl:grid-cols-3">
            {(tenants || []).map((t: any) => {
              const erp = getErpForTenant(t.platformType);
              const Icon = erp.icon;
              const m = perWorkspace[t.id];
              const c = countsFor(t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => openWorkspace(t.id)}
                  className="group flex cursor-pointer flex-col rounded-lg border border-line bg-panel p-4 text-left transition-colors hover:border-accent hover:bg-panel-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line bg-panel-muted text-ink-soft">
                        <Icon className="h-4 w-4" />
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-ink">{t.name}</p>
                        <p className="truncate text-xs text-ink-faint">{erp.label}</p>
                      </div>
                    </div>
                    <ArrowRight className="mt-1 h-4 w-4 shrink-0 text-ink-faint transition-colors group-hover:text-accent" />
                  </div>
                  <dl className="mt-4 grid grid-cols-4 gap-2 text-xs">
                    <div><dt className="text-ink-faint">Invoices</dt><dd className="font-medium text-ink">{m ? m.totalInvoicesProcessed.toLocaleString() : '—'}</dd></div>
                    <div><dt className="text-ink-faint">Stamped</dt><dd className="font-medium text-ink">{m ? `${m.nrsStampSuccessRate}%` : '—'}</dd></div>
                    <div><dt className="text-ink-faint">In flight</dt><dd className="font-medium text-ink">{c.inFlight}</dd></div>
                    <div><dt className="text-ink-faint">Attention</dt><dd className={`font-medium ${c.attention ? 'text-rose-700' : 'text-ink'}`}>{c.attention}</dd></div>
                  </dl>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {c.openErrors > 0
                      ? <StatusBadge tone="fail">{c.openErrors} open validation</StatusBadge>
                      : <StatusBadge tone="ok">No open validation</StatusBadge>}
                    {m && <StatusBadge tone={m.cittaGatewayStatus === 'ONLINE' ? 'ok' : m.cittaGatewayStatus === 'DEGRADED' ? 'fail' : 'neutral'}>{m.cittaGatewayStatus}</StatusBadge>}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </Card>

      <ConnectivityUptimeCard />
    </div>
  );
}
