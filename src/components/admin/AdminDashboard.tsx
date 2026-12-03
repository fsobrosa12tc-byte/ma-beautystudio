'use client';

import React, { useState } from 'react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { LogOut } from 'lucide-react';
import { createSupabaseBrowserClient } from '@/lib/supabase-browser';
import { WhatsAppPanel } from './WhatsAppPanel';
import { AgendaPanel } from './AgendaPanel';

export const AdminDashboard: React.FC<{ email: string }> = ({ email }) => {
  const router = useRouter();
  const [leaving, setLeaving] = useState(false);

  const handleLogout = async () => {
    setLeaving(true);
    await createSupabaseBrowserClient().auth.signOut();
    router.replace('/admin/login');
    router.refresh();
  };

  return (
    <main className="max-w-3xl mx-auto px-4 py-6 sm:py-10">
      <header className="flex items-center justify-between gap-3 mb-8">
        <div className="flex items-center gap-3 min-w-0">
          <div className="relative w-11 h-11 rounded-full overflow-hidden border border-[#D4AF37]/40 shrink-0">
            <Image src="/logo-ma-studio.png" alt="MA Studio Beauty" fill className="object-cover" sizes="44px" />
          </div>
          <div className="min-w-0">
            <h1 className="font-serif text-xl text-[#FAF7F5] leading-tight truncate">Painel da Cida</h1>
            <p className="text-[11px] text-[#C08478] truncate">{email}</p>
          </div>
        </div>
        <button
          onClick={handleLogout}
          disabled={leaving}
          className="min-h-[44px] px-3 inline-flex items-center gap-2 rounded-xl border border-[#272425] text-xs text-[#D5D0CC] hover:border-[#D4AF37]/50 hover:text-[#D4AF37] transition"
        >
          <LogOut className="w-4 h-4" />
          <span>Sair</span>
        </button>
      </header>

      <div className="space-y-8">
        <WhatsAppPanel />
        <AgendaPanel />
      </div>
    </main>
  );
};
