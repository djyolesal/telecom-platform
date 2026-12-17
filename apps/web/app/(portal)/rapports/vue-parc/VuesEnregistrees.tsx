'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bookmark, Check, Pencil, Save, Trash2, Users } from 'lucide-react';
import { api } from '@/lib/api';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { BOUTON, CHAMP, usePanneau } from './panneau';

/** Ce qu'une vue retient : colonnes, filtres, tri et listes déroulantes (pas la recherche libre). */
export const CLES_ETAT = ['cols', 'f', 'tri', 'region', 'zone', 'prestataire', 'energie'] as const;
export type EtatVue = Record<(typeof CLES_ETAT)[number], string>;

interface Vue {
  id: string; nom: string; etat: EtatVue; partagee: boolean; auteur: string; mienne: boolean; modifiable: boolean;
}

/**
 * Vues nommées du compte et de l'équipe. Une vue ne retient que des choix
 * d'affichage : chacun y voit ses propres sites et les colonnes de son profil.
 */
export function VuesEnregistrees({ etat, vueId, onOuvrir }: {
  etat: EtatVue; vueId: string; onOuvrir: (patch: Partial<EtatVue> & { vue: string }) => void;
}) {
  const queryClient = useQueryClient();
  const liste = usePanneau();
  const ajout = usePanneau();
  const [nom, setNom] = useState('');
  const [partager, setPartager] = useState(false);
  const [renomme, setRenomme] = useState<{ id: string; nom: string } | null>(null);

  const { data: vues = [], isError } = useQuery({
    queryKey: ['vue-parc-vues'],
    queryFn: () => api.get('/rapports/vue-parc/vues').then((r) => r.data.data as Vue[]),
  });
  const rafraichir = () => queryClient.invalidateQueries({ queryKey: ['vue-parc-vues'] });

  const creer = useMutation({
    mutationFn: () => api.post('/rapports/vue-parc/vues', { nom, partagee: partager, etat }).then((r) => r.data.data as Vue),
    onSuccess: (v) => {
      rafraichir();
      setNom(''); setPartager(false); ajout.setOuvert(false);
      // L'état rendu par le serveur (nettoyé) fait foi : sinon la vue
      // apparaîtrait « modifiée » aussitôt enregistrée.
      onOuvrir({ ...v.etat, vue: v.id });
      toast(`Vue « ${v.nom} » enregistrée${v.partagee ? ' et partagée' : ''}.`, 'success');
    },
  });
  const modifier = useMutation({
    mutationFn: ({ id, ...corps }: { id: string; nom?: string; partagee?: boolean; etat?: EtatVue }) =>
      api.put(`/rapports/vue-parc/vues/${id}`, corps).then((r) => r.data.data as Vue),
    onSuccess: (v, envoi) => {
      rafraichir();
      setRenomme(null);
      if (envoi.etat) onOuvrir({ ...v.etat, vue: v.id });
      toast(envoi.etat ? `Vue « ${v.nom} » mise à jour.`
        : envoi.partagee === undefined ? `Vue renommée « ${v.nom} ».`
          : v.partagee ? `Vue « ${v.nom} » partagée avec l'équipe.` : `Vue « ${v.nom} » redevenue privée.`, 'success');
    },
    onError: () => rafraichir(),
  });
  const supprimer = useMutation({
    mutationFn: (v: Vue) => api.delete(`/rapports/vue-parc/vues/${v.id}`),
    onSuccess: (_r, v) => {
      if (v.id === vueId) onOuvrir({ vue: '' });
      toast(`Vue « ${v.nom} » supprimée.`, 'success');
    },
    onSettled: () => rafraichir(),
  });

  const courante = vues.find((v) => v.id === vueId);
  const modifiee = !!courante && CLES_ETAT.some((k) => courante.etat[k] !== etat[k]);

  const ligne = (v: Vue) => (
    <div key={v.id} className={cn('flex items-center gap-1 rounded-lg px-1', v.id === vueId ? 'bg-[rgb(var(--brand)/0.08)]' : 'hover:bg-gray-50')}>
      {renomme?.id === v.id ? (
        <form className="flex flex-1 items-center gap-2 py-1" onSubmit={(e) => { e.preventDefault(); modifier.mutate({ id: v.id, nom: renomme.nom }); }}>
          <input aria-label="Nouveau nom" autoFocus maxLength={60} className={CHAMP} value={renomme.nom} onChange={(e) => setRenomme({ id: v.id, nom: e.target.value })} />
          <button type="submit" disabled={renomme.nom.trim().length < 2 || modifier.isPending} className="text-sm font-medium text-[rgb(var(--brand))] disabled:opacity-40">OK</button>
          <button type="button" className="text-sm text-gray-500" onClick={() => setRenomme(null)}>Annuler</button>
        </form>
      ) : (
        <>
          <button type="button" className="min-w-0 flex-1 px-1 py-1.5 text-left" onClick={() => { onOuvrir({ ...v.etat, vue: v.id }); liste.setOuvert(false); }}>
            <span className="flex items-center gap-1.5 text-sm font-medium text-gray-800">
              <span className="truncate">{v.nom}</span>
              {v.id === vueId && <Check size={14} className="shrink-0 text-[rgb(var(--brand))]" />}
            </span>
            <span className="block text-xs text-gray-500">{v.mienne ? (v.partagee ? "Partagée avec l'équipe" : 'Privée') : `Par ${v.auteur}`}</span>
          </button>
          {v.modifiable && (
            <>
              <button type="button" disabled={modifier.isPending} aria-pressed={v.partagee}
                title={v.partagee ? 'Ne plus partager' : "Partager avec l'équipe"} aria-label={`${v.partagee ? 'Ne plus partager' : 'Partager'} la vue ${v.nom}`}
                className={cn('rounded p-1.5 hover:bg-white', v.partagee ? 'text-[rgb(var(--brand))]' : 'text-gray-400')}
                onClick={() => {
                  // Retirer le partage de la vue d'un AUTRE la fait disparaître de cet écran.
                  if (v.partagee && !confirm(v.mienne ? `Ne plus partager « ${v.nom} » ? Vos collègues ne la verront plus.` : `Ne plus partager « ${v.nom} » ? Seul son auteur (${v.auteur}) la verra encore.`)) return;
                  modifier.mutate({ id: v.id, partagee: !v.partagee });
                }}><Users size={15} /></button>
              <button type="button" title="Renommer" aria-label={`Renommer la vue ${v.nom}`} className="rounded p-1.5 text-gray-400 hover:bg-white hover:text-gray-700"
                onClick={() => setRenomme({ id: v.id, nom: v.nom })}><Pencil size={15} /></button>
              <button type="button" title="Supprimer" aria-label={`Supprimer la vue ${v.nom}`} disabled={supprimer.isPending} className="rounded p-1.5 text-gray-400 hover:bg-white hover:text-red-600"
                onClick={() => { if (confirm(`Supprimer la vue « ${v.nom} » ?${v.partagee ? " Elle est partagée : toute l'équipe la perdra." : ''}`)) supprimer.mutate(v); }}><Trash2 size={15} /></button>
            </>
          )}
        </>
      )}
    </div>
  );

  const miennes = vues.filter((v) => v.mienne);
  const autres = vues.filter((v) => !v.mienne);

  return (
    <>
      <div className="xl:relative" ref={liste.ref}>
        <button type="button" className={BOUTON} onClick={() => liste.setOuvert(!liste.ouvert)} aria-expanded={liste.ouvert}>
          <Bookmark size={15} /> Vues enregistrées ({vues.length})
        </button>
        {liste.ouvert && (
          <div className="absolute left-0 top-full z-40 mt-2 max-h-[65vh] w-[min(80vw,380px)] space-y-3 overflow-y-auto rounded-xl border border-gray-100 bg-white p-3 shadow-xl">
            {isError ? <p className="text-sm text-red-600">Les vues n&apos;ont pas pu être chargées.</p> : (
              <>
                <div>
                  <p className="mb-1 border-b border-gray-100 pb-1 text-xs font-semibold text-gray-700">Mes vues</p>
                  {miennes.length ? miennes.map(ligne) : <p className="px-1 py-1 text-sm text-gray-500">Aucune. Choisissez vos colonnes et vos filtres, puis « Enregistrer la vue ».</p>}
                </div>
                {autres.length > 0 && (
                  <div>
                    <p className="mb-1 border-b border-gray-100 pb-1 text-xs font-semibold text-gray-700">Partagées par l&apos;équipe</p>
                    {autres.map(ligne)}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      <div className="xl:relative" ref={ajout.ref}>
        <button type="button" className={BOUTON} onClick={() => ajout.setOuvert(!ajout.ouvert)} aria-expanded={ajout.ouvert}>
          <Save size={15} /> Enregistrer la vue
        </button>
        {ajout.ouvert && (
          <form className="absolute left-0 top-full z-40 mt-2 w-72 space-y-3 rounded-xl border border-gray-100 bg-white p-3 shadow-xl"
            onSubmit={(e) => { e.preventDefault(); if (nom.trim().length >= 2 && !creer.isPending) creer.mutate(); }}>
            <input aria-label="Nom de la vue" autoFocus maxLength={60} placeholder="Nom de la vue" className={CHAMP} value={nom} onChange={(e) => setNom(e.target.value)} />
            <label className="flex cursor-pointer items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={partager} onChange={(e) => setPartager(e.target.checked)} /> Partager avec l&apos;équipe
            </label>
            <p className="text-xs text-gray-500">Retient les colonnes, les filtres et le tri, pas la recherche. Chacun y voit ses propres sites et les colonnes de son profil.</p>
            <button type="submit" disabled={nom.trim().length < 2 || creer.isPending} className="w-full rounded-lg bg-[rgb(var(--brand))] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40">Enregistrer</button>
          </form>
        )}
      </div>

      {courante && (
        <span className="inline-flex items-center gap-2 text-sm text-gray-600">
          <span>Vue <strong className="font-semibold text-gray-800">{courante.nom}</strong>{modifiee && ' (modifiée)'}</span>
          {modifiee && courante.modifiable && (
            <button type="button" disabled={modifier.isPending} className="font-medium text-[rgb(var(--brand))] hover:underline disabled:opacity-40"
              onClick={() => {
                if (courante.partagee && !confirm(`« ${courante.nom} » est partagée : la mise à jour vaudra pour toute l'équipe. Continuer ?`)) return;
                modifier.mutate({ id: courante.id, etat });
              }}>Mettre à jour</button>
          )}
          {modifiee && (
            <button type="button" className="text-gray-500 hover:underline" onClick={() => onOuvrir({ ...courante.etat, vue: courante.id })}>Revenir</button>
          )}
        </span>
      )}
    </>
  );
}
