import { redirect } from 'next/navigation';
import { getAuthorizedAdmin } from '@/lib/admin-auth';
import { LoginForm } from '@/components/admin/LoginForm';

export const dynamic = 'force-dynamic';

export default async function AdminLoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const user = await getAuthorizedAdmin();
  if (user) redirect('/admin');

  const { error } = await searchParams;
  return <LoginForm initialError={error === '403' ? 'forbidden' : null} />;
}
