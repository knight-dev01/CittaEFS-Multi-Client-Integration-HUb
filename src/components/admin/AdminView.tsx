import { useHubNav, ADMIN_TABS } from '../../lib/navigation';
import { AdminOverview } from './AdminOverview';
import { AdminWorkspaces } from './AdminWorkspaces';
import { AuditLogTab } from '../AuditLogTab';

/** The gateway-wide admin level: everything across all ERP workspaces. */
export function AdminView() {
  const { tab } = useHubNav();
  const activeTab = ADMIN_TABS.some(t => t.id === tab) ? tab : 'overview';
  return (
    <div className="space-y-6">
      {activeTab === 'overview' && <AdminOverview />}
      {activeTab === 'workspaces' && <AdminWorkspaces />}
      {activeTab === 'audit' && <AuditLogTab allWorkspaces />}
    </div>
  );
}
