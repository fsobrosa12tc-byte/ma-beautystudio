import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Área Restrita | MA Studio Beauty',
  robots: { index: false, follow: false, nocache: true },
};

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return <div className="min-h-screen bg-[#141213] text-[#FAF7F5]">{children}</div>;
}
