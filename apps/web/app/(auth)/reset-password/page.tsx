'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeft, Loader2, KeyRound, CheckCircle2, AlertCircle } from 'lucide-react';
import { api } from '@/lib/api';

function ResetForm() {
  const router = useRouter();
  const token = useSearchParams().get('token') || '';
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    if (password.length < 8) { setError('Le mot de passe doit contenir au moins 8 caractères.'); return; }
    if (password !== confirm) { setError('Les deux mots de passe ne correspondent pas.'); return; }
    setLoading(true);
    try {
      await api.post('/auth/reset-password', { token, password });
      setDone(true);
      setTimeout(() => router.push('/login'), 2500);
    } catch (err) {
      // Le détail de validation (ex. « au moins 8 caractères ») est plus utile
      // que le générique « Validation échouée ».
      const data = (err as { response?: { data?: { error?: string; details?: Record<string, string[]> } } })?.response?.data;
      const detail = data?.details ? Object.values(data.details).flat()[0] : null;
      setError(detail || data?.error || 'Lien invalide ou expiré. Redemandez une réinitialisation.');
    } finally {
      setLoading(false);
    }
  }

  if (!token) {
    return (
      <div className="text-center py-4">
        <AlertCircle size={40} className="mx-auto text-red-600 mb-3" />
        <h1 className="text-lg font-bold text-gray-800">Lien invalide</h1>
        <p className="text-sm text-gray-500 mt-2">Ce lien de réinitialisation est incomplet.</p>
        <Link href="/forgot-password" className="mt-4 inline-block text-sm text-[rgb(var(--brand-light))] hover:underline">Redemander un lien</Link>
      </div>
    );
  }

  if (done) {
    return (
      <div className="text-center py-4">
        <CheckCircle2 size={40} className="mx-auto text-green-700 mb-3" />
        <h1 className="text-lg font-bold text-gray-800">Mot de passe réinitialisé</h1>
        <p className="text-sm text-gray-500 mt-2">Vous allez être redirigé vers la connexion…</p>
      </div>
    );
  }

  return (
    <>
      <Link href="/login" className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-gray-700 mb-6">
        <ArrowLeft size={14} /> Retour à la connexion
      </Link>
      <h1 className="text-xl font-bold text-[rgb(var(--brand))] mb-1">Nouveau mot de passe</h1>
      <p className="text-sm text-gray-500 mb-6">Choisissez un mot de passe d&apos;au moins 8 caractères.</p>

      {error && (
        <div className="mb-4 flex items-center gap-2 rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">
          <AlertCircle size={16} /> {error}
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label id="champ-nouveau-mot-de-passe-label" htmlFor="champ-nouveau-mot-de-passe" className="block text-sm font-medium text-gray-700 mb-1">Nouveau mot de passe</label>
          <input id="champ-nouveau-mot-de-passe"
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm focus:border-[rgb(var(--brand-light))] focus:ring-2 focus:ring-[rgb(var(--brand-light)/0.2)]"
            placeholder="••••••••"
          />
        </div>
        <div>
          <label id="champ-confirmer-label" htmlFor="champ-confirmer" className="block text-sm font-medium text-gray-700 mb-1">Confirmer</label>
          <input id="champ-confirmer"
            type="password"
            required
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm focus:border-[rgb(var(--brand-light))] focus:ring-2 focus:ring-[rgb(var(--brand-light)/0.2)]"
            placeholder="••••••••"
          />
        </div>
        <button
          type="submit"
          disabled={loading}
          className="w-full flex items-center justify-center gap-2 rounded-lg bg-[rgb(var(--brand))] px-4 py-2.5 text-sm font-medium text-white hover:bg-[rgb(var(--brand-light))] transition-colors disabled:opacity-60"
        >
          {loading ? <Loader2 size={16} className="animate-spin" /> : <KeyRound size={16} />}
          Réinitialiser
        </button>
      </form>
    </>
  );
}

export default function ResetPasswordPage() {
  return (
    <div className="bg-white rounded-2xl shadow-2xl p-8">
      <Suspense fallback={<div className="py-8 text-center text-sm text-gray-500">Chargement…</div>}>
        <ResetForm />
      </Suspense>
    </div>
  );
}
