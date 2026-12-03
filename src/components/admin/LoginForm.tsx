'use client';

import React, { useState } from 'react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { Eye, EyeOff, Lock, Mail, Loader2 } from 'lucide-react';
import { createSupabaseBrowserClient } from '@/lib/supabase-browser';

export const LoginForm: React.FC<{ initialError: 'forbidden' | null }> = ({ initialError }) => {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(
    initialError === 'forbidden' ? 'Acesso negado (403). Este e-mail não possui autorização.' : null
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    const supabase = createSupabaseBrowserClient();
    const { error: signInError } = await supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    });

    if (signInError) {
      setError('E-mail ou senha inválidos.');
      setLoading(false);
      return;
    }

    // A trava definitiva ocorre no servidor (middleware + rotas); aqui apenas navegamos.
    router.replace('/admin');
    router.refresh();
  };

  return (
    <main className="min-h-screen flex items-center justify-center px-4 py-10 bg-[#141213]">
      <div className="w-full max-w-sm rounded-2xl border border-[#D4AF37]/30 bg-[#1c191a]/70 backdrop-blur-md p-6 sm:p-8 shadow-luxury">
        <div className="flex flex-col items-center text-center mb-8">
          <div className="relative w-20 h-20 rounded-full overflow-hidden border border-[#D4AF37]/40 mb-4">
            <Image src="/logo-ma-studio.png" alt="MA Studio Beauty" fill className="object-cover" sizes="80px" priority />
          </div>
          <h1 className="font-serif text-2xl text-[#FAF7F5] tracking-wide">Área Restrita</h1>
          <p className="text-xs text-[#C08478] uppercase tracking-widest mt-1">MA Studio Beauty</p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <label className="block">
            <span className="text-xs text-[#D5D0CC] mb-1.5 block">E-mail</span>
            <div className="relative">
              <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#D4AF37]/70" />
              <input
                type="email"
                autoComplete="username"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full min-h-[48px] pl-10 pr-3 rounded-xl bg-[#141213] border border-[#272425] focus:border-[#D4AF37] outline-none text-sm text-[#FAF7F5] placeholder:text-[#FAF7F5]/30"
                placeholder="seu@email.com"
              />
            </div>
          </label>

          <label className="block">
            <span className="text-xs text-[#D5D0CC] mb-1.5 block">Senha</span>
            <div className="relative">
              <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#D4AF37]/70" />
              <input
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full min-h-[48px] pl-10 pr-12 rounded-xl bg-[#141213] border border-[#272425] focus:border-[#D4AF37] outline-none text-sm text-[#FAF7F5] placeholder:text-[#FAF7F5]/30"
                placeholder="••••••••"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Ocultar senha' : 'Exibir senha'}
                className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 flex items-center justify-center text-[#D5D0CC] hover:text-[#D4AF37]"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </label>

          {error && (
            <p role="alert" className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={loading || !email || !password}
            className="w-full min-h-[48px] rounded-xl bg-[#D4AF37] text-[#141213] text-sm font-semibold tracking-wider uppercase flex items-center justify-center gap-2 disabled:opacity-60 hover:opacity-95 active:scale-[0.99] transition"
          >
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
            <span>{loading ? 'Entrando…' : 'Entrar'}</span>
          </button>
        </form>
      </div>
    </main>
  );
};
