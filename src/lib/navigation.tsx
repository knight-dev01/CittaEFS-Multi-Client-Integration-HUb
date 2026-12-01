import { createContext, useContext } from 'react';
import {
  LayoutDashboard, Plug, FileText, ShieldAlert, Boxes, Settings, ScrollText, Building2,
  type LucideIcon,
} from 'lucide-react';

/**
 * The hub has two levels:
 *  - admin: the whole gateway across every ERP workspace (admins only);
 *  - workspace: one ERP workspace (a client's QuickBooks or Odoo company),
 *    where every tab is scoped to that workspace alone.
 */
export type HubScope = 'admin' | 'workspace';

export interface HubTab {
  id: string;
  label: string;
  icon: LucideIcon;
  roles: string[];
}

export const ADMIN_TABS: HubTab[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard, roles: ['ADMIN'] },
  { id: 'workspaces', label: 'Workspaces', icon: Building2, roles: ['ADMIN'] },
  { id: 'audit', label: 'Audit log', icon: ScrollText, roles: ['ADMIN'] },
];

export const WORKSPACE_TABS: HubTab[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard, roles: ['ADMIN', 'OPERATOR'] },
  { id: 'invoices', label: 'Invoices', icon: FileText, roles: ['ADMIN', 'OPERATOR'] },
  { id: 'validation', label: 'Validation', icon: ShieldAlert, roles: ['ADMIN', 'OPERATOR'] },
  { id: 'directories', label: 'Directories', icon: Boxes, roles: ['ADMIN', 'OPERATOR'] },
  { id: 'connections', label: 'Connection', icon: Plug, roles: ['ADMIN'] },
  { id: 'settings', label: 'Settings', icon: Settings, roles: ['ADMIN'] },
  { id: 'audit', label: 'Audit log', icon: ScrollText, roles: ['ADMIN', 'OPERATOR'] },
];

export function tabsFor(scope: HubScope, role: string): HubTab[] {
  return (scope === 'admin' ? ADMIN_TABS : WORKSPACE_TABS).filter(t => t.roles.includes(role));
}

/** Invoices that need someone to look at them. */
export const ATTENTION_STATUSES = ['REJECTED', 'FAILED', 'NEEDS_EFS_REGISTRATION'];
/** Sent or about to be sent, no stamp yet. */
export const IN_FLIGHT_STATUSES = ['PENDING_NRS_STAMP', 'PENDING', 'QUEUED'];

export interface HubNav {
  scope: HubScope;
  tab: string;
  setTab: (tab: string) => void;
  openAdmin: (tab?: string) => void;
  openWorkspace: (tenantId: string, tab?: string) => void;
  openOnboard: (resumeTenant?: any) => void;
}

export const HubNavContext = createContext<HubNav | null>(null);

export function useHubNav(): HubNav {
  const nav = useContext(HubNavContext);
  if (!nav) throw new Error('useHubNav must be used inside HubNavContext');
  return nav;
}
