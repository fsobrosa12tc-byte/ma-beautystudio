import { redirect } from 'next/navigation';
import { getAuthorizedAdmin } from '@/lib/admin-auth';
import { AdminDashboard } from '@/components/admin/AdminDashboard';

export const dynamic = 'force-dynamic';

export default async function AdminPage() {
  // Trava dupla: sessão válida + e-mail único autorizado (além do middleware)
  const user = await getAuthorizedAdmin();
  if (!user) redirect('/admin/login?error=403');

  return <AdminDashboard email={user.email || ''} />;
}
