'use client';

import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Power, KeyRound, Pencil, X, SmartphoneNfc, FileText } from 'lucide-react';
import { api } from '@/lib/api';
import { downloadFile } from '@/lib/download';
import { MenuExport } from '@/components/shared/MenuExport';
import { PageHeader } from '@/components/shared/PageHeader';
import { FilterBar } from '@/components/shared/FilterBar';
import { DataTable, Column } from '@/components/shared/DataTable';
import { Pagination, PaginationMeta, compteListe } from '@/components/shared/Pagination';
import { TableSkeleton, EmptyState, ErrorState } from '@/components/shared/states';
import { Badge } from '@/components/shared/Badge';
import { Button } from '@/components/shared/Button';
import { Field, Input, Select } from '@/components/shared/Form';
import { useDebounce } from '@/lib/hooks/useDebounce';
import { ROLES, regionOptions } from '@/lib/constants';
import { fmtDateTime } from '@/lib/utils';
import { Modale } from '@/components/shared/Modale';

interface User {
  id: string;
  nom: string;
  prenom: string;
  email: string;
  telephone?: string | null;
  role: string;
  region?: string;
  isActive: boolean;
  lastLoginAt?: string;
  appareilLabel?: string | null;
  // Empreinte courte de l'identifiant : le libellé est le MODÈLE, deux
  // téléphones identiques sont donc indiscernables sans elle.
  appareilEmpreinte?: string | null;
  appareilLieLe?: string | null;
  appVersion?: string | null;
  appVersionLe?: string | null;
  equipe?: string;
  prestataire?: { id: string; nom: string };
}

const EQUIPES = [
  { value: 'PASSIVE', label: 'Passive' },
  { value: 'ACTIVE', label: 'Active' },
  { value: 'SOLAIRE', label: 'Solaire' },
];

function CreateModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ nom: '', prenom: '', email: '', telephone: '', role: 'TECHNICIEN', region: '', password: '', prestataireId: '', equipe: '' });
  const [error, setError] = useState('');
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const { data: prestataires } = useQuery({
    queryKey: ['prestataires-select'],
    queryFn: () => api.get('/prestataires', { params: { is_active: true, limit: 200 } }).then((r) => r.data.data),
  });
  const prestataireOptions = (prestataires ?? []).map((p: { id: string; nom: string }) => ({ value: p.id, label: p.nom }));

  const mutation = useMutation({
    mutationFn: () => api.post('/users', {
      ...form,
      region: form.region || undefined,
      password: form.password || undefined,
      prestataireId: form.prestataireId || undefined,
      equipe: form.equipe || undefined,
    }),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['users'] }); onClose(); },
    onError: (e: { response?: { data?: { error?: string } } }) => setError(e.response?.data?.error || 'Erreur'),
  });

  return (
    <Modale onClose={onClose} fermerAuFond={false} className="max-w-lg">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-gray-800">Nouvel utilisateur</h2>
          <button aria-label="Fermer" onClick={onClose} className="p-1 rounded hover:bg-gray-100"><X size={18} /></button>
        </div>
        {error && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}
        <form onSubmit={(e) => { e.preventDefault(); setError(''); mutation.mutate(); }} className="grid grid-cols-2 gap-3">
          <Field label="Prénom" required><Input value={form.prenom} onChange={(e) => set('prenom', e.target.value)} required /></Field>
          <Field label="Nom" required><Input value={form.nom} onChange={(e) => set('nom', e.target.value)} required /></Field>
          <Field label="Email" required className="col-span-2"><Input type="email" value={form.email} onChange={(e) => set('email', e.target.value)} required /></Field>
          <Field label="Téléphone"><Input value={form.telephone} onChange={(e) => set('telephone', e.target.value)} /></Field>
          <Field label="Rôle" required><Select value={form.role} onChange={(e) => set('role', e.target.value)} options={ROLES} /></Field>
          <Field label="Région"><Select value={form.region} onChange={(e) => set('region', e.target.value)} options={regionOptions} placeholder="-" /></Field>
          <Field label="Prestataire"><Select value={form.prestataireId} onChange={(e) => set('prestataireId', e.target.value)} options={prestataireOptions} placeholder="(interne)" /></Field>
          <Field label="Équipe"><Select value={form.equipe} onChange={(e) => set('equipe', e.target.value)} options={EQUIPES} placeholder="-" /></Field>
          <Field label="Mot de passe" className="col-span-2"><Input type="text" value={form.password} onChange={(e) => set('password', e.target.value)} placeholder="(auto si vide)" /></Field>
          <div className="col-span-2 flex justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" onClick={onClose}>Annuler</Button>
            <Button type="submit" loading={mutation.isPending}>Créer</Button>
          </div>
        </form>
      </Modale>
  );
}

function EditModal({ user, onClose }: { user: User; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    nom: user.nom,
    prenom: user.prenom,
    email: user.email,
    telephone: user.telephone ?? '',
    role: user.role,
    region: user.region ?? '',
    prestataireId: user.prestataire?.id ?? '',
    equipe: user.equipe ?? '',
    password: '',
  });
  const [error, setError] = useState('');
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const { data: prestataires } = useQuery({
    queryKey: ['prestataires-select'],
    queryFn: () => api.get('/prestataires', { params: { is_active: true, limit: 200 } }).then((r) => r.data.data),
  });
  const prestataireOptions = (prestataires ?? []).map((p: { id: string; nom: string }) => ({ value: p.id, label: p.nom }));

  const mutation = useMutation({
    mutationFn: () => api.put(`/users/${user.id}`, {
      nom: form.nom,
      prenom: form.prenom,
      email: form.email,
      telephone: form.telephone.trim() || null,
      role: form.role,
      region: form.region || null,
      prestataireId: form.prestataireId || null,
      equipe: form.equipe || null,
      password: form.password || undefined, // vide = inchangé
    }),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['users'] }); onClose(); },
    onError: (e: { response?: { data?: { error?: string } } }) => setError(e.response?.data?.error || 'Erreur'),
  });

  return (
    <Modale onClose={onClose} fermerAuFond={false} className="max-w-lg">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-gray-800">Modifier l’utilisateur</h2>
          <button aria-label="Fermer" onClick={onClose} className="p-1 rounded hover:bg-gray-100"><X size={18} /></button>
        </div>
        {error && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}
        <form onSubmit={(e) => { e.preventDefault(); setError(''); mutation.mutate(); }} className="grid grid-cols-2 gap-3">
          <Field label="Prénom" required><Input value={form.prenom} onChange={(e) => set('prenom', e.target.value)} required /></Field>
          <Field label="Nom" required><Input value={form.nom} onChange={(e) => set('nom', e.target.value)} required /></Field>
          <Field label="Email" required><Input type="email" value={form.email} onChange={(e) => set('email', e.target.value)} required /></Field>
          <Field label="Téléphone"><Input value={form.telephone} onChange={(e) => set('telephone', e.target.value)} placeholder="+228…" /></Field>
          <Field label="Rôle" required><Select value={form.role} onChange={(e) => set('role', e.target.value)} options={ROLES} /></Field>
          <Field label="Région"><Select value={form.region} onChange={(e) => set('region', e.target.value)} options={regionOptions} placeholder="-" /></Field>
          <Field label="Prestataire"><Select value={form.prestataireId} onChange={(e) => set('prestataireId', e.target.value)} options={prestataireOptions} placeholder="(interne)" /></Field>
          <Field label="Équipe"><Select value={form.equipe} onChange={(e) => set('equipe', e.target.value)} options={EQUIPES} placeholder="-" /></Field>
          <Field label="Nouveau mot de passe" className="col-span-2"><Input type="text" value={form.password} onChange={(e) => set('password', e.target.value)} placeholder="(laisser vide pour ne pas changer)" /></Field>
          <div className="col-span-2 flex justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" onClick={onClose}>Annuler</Button>
            <Button type="submit" loading={mutation.isPending}>Enregistrer</Button>
          </div>
        </form>
      </Modale>
  );
}

export default function UtilisateursPage() {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('');
  const [showModal, setShowModal] = useState(false);
  const [editUser, setEditUser] = useState<User | null>(null);
  const debounced = useDebounce(search);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['users', { page, debounced, role }],
    queryFn: () => api.get('/users', { params: { page, limit: 20, search: debounced || undefined, role: role || undefined } }).then((r) => r.data),
  });

  const toggle = useMutation({
    mutationFn: (id: string) => api.post(`/users/${id}/toggle-active`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['users'] }),
  });
  const reset = useMutation({ mutationFn: (id: string) => api.post(`/users/${id}/reset-password`) });
  const delier = useMutation({
    mutationFn: (id: string) => api.post(`/users/${id}/delier-appareil`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['users'] }),
  });

  // APPAREILS PARTAGÉS : liaisons héritées d'avant le verrou bilatéral, où un
  // même téléphone servait plusieurs comptes. Elles restent actives tant que
  // personne ne les démêle - donc on les montre en haut, pas au fond d'un écran.
  const { data: partages } = useQuery({
    queryKey: ['appareils-partages'],
    queryFn: () => api.get('/users/appareils-partages').then(
      (r) => r.data.data as Array<{
        appareilEmpreinte: string; appareilLabel: string | null;
        comptes: Array<{ id: string; nom: string; prenom: string; appareilLieLe: string | null }>;
      }>
    ),
  });

  const rows: User[] = data?.data ?? [];
  const meta: PaginationMeta | undefined = data?.meta;

  // Emails/libellés longs poussaient les dernières colonnes hors écran (le
  // défilement horizontal existe mais reste invisible sur macOS) : tout ce qui
  // peut être long est TRONQUÉ avec l'infobulle qui porte la valeur complète.
  const columns: Column<User>[] = [
    { key: 'nom', exportKey: ['nom', 'prenom'], header: 'Nom', render: (u) => <span className="block max-w-[160px] truncate font-medium text-gray-800" title={`${u.prenom} ${u.nom}`}>{u.prenom} {u.nom}</span> },
    { key: 'email', header: 'Email', render: (u) => <span className="block max-w-[190px] truncate" title={u.email}>{u.email}</span> },
    { key: 'telephone', header: 'Téléphone', render: (u) => u.telephone ? <span className="tabular-nums">{u.telephone}</span> : <span className="text-gray-500" title="Sans numéro : ce compte ne recevra pas les SMS d'affectation">-</span> },
    { key: 'role', header: 'Rôle', render: (u) => ROLES.find((r) => r.value === u.role)?.label ?? u.role },
    { key: 'prestataire', header: 'Prestataire', render: (u) => {
      const libelle = u.prestataire ? `${u.prestataire.nom}${u.equipe ? ` (${u.equipe === 'PASSIVE' ? 'passive' : 'active'})` : ''}` : 'Interne';
      return <span className="block max-w-[140px] truncate" title={libelle}>{libelle}</span>;
    } },
    { key: 'region', header: 'Région', render: (u) => u.region || '-' },
    { key: 'isActive', exportKey: 'actif', header: 'Statut', render: (u) => <Badge className={u.isActive ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500'}>{u.isActive ? 'Actif' : 'Inactif'}</Badge> },
    { key: 'lastLoginAt', exportKey: 'connexion', header: 'Dern. connexion', render: (u) => <span className="whitespace-nowrap text-xs">{fmtDateTime(u.lastLoginAt)}</span> },
    {
      key: 'appareil', header: 'Appareil lié',
      // L'ÉTIQUETTE EST LE MODÈLE : deux « Samsung A14 » s'affichaient à
      // l'identique, et on ne savait pas lequel on déliait. L'empreinte, en
      // dessous, distingue les deux téléphones.
      render: (u) => u.appareilEmpreinte
        ? (
          <span className="block max-w-[130px]" title={`${u.appareilLabel ?? 'Appareil'} #${u.appareilEmpreinte} - lié le ${fmtDateTime(u.appareilLieLe)}`}>
            <span className="block truncate text-xs text-gray-600">{u.appareilLabel ?? 'Appareil'}</span>
            <span className="block font-mono text-xs text-gray-500">#{u.appareilEmpreinte}</span>
          </span>
        )
        : <span className="text-xs text-gray-500">-</span>,
    },
    {
      // COLONNE À PART, et non une étiquette accrochée à l'appareil : collée au
      // nom du téléphone, elle était rognée par la troncature dès que le
      // libellé dépassait une quinzaine de caractères (« Tecno Spark 20C »),
      // et elle disparaissait entièrement pour les rôles sans verrou
      // d'appareil (MANAGER, SUPERVISEUR), qui utilisent pourtant l'app.
      key: 'appVersion', header: 'Version app',
      render: (u) => {
        // Jamais connecté depuis le mobile : rien à dire, ce n'est pas un trou.
        if (!u.appVersion && !u.appareilLabel && !u.appVersionLe) {
          return <span className="text-xs text-gray-500" title="Ce compte ne s'est jamais connecté depuis l'application mobile">-</span>;
        }
        return (
          <span
            className={`whitespace-nowrap rounded px-1.5 py-px text-xs font-semibold ${u.appVersion ? 'bg-gray-100 text-gray-600' : 'bg-amber-50 text-amber-700'}`}
            title={u.appVersion
              ? `Version déclarée par l'application, vue le ${fmtDateTime(u.appVersionLe)}`
              : "L'application installée ne déclare pas sa version : APK antérieur à b44, à mettre à jour"}
          >
            {u.appVersion ?? 'version ?'}
          </span>
        );
      },
    },
    {
      key: 'actions', header: '', align: 'right', render: (u) => (
        <div className="flex justify-end gap-1">
          <button onClick={() => setEditUser(u)} title="Modifier" className="p-1.5 rounded hover:bg-gray-100"><Pencil size={15} className="text-gray-500" /></button>
          <button onClick={() => toggle.mutate(u.id)} title={u.isActive ? 'Désactiver' : 'Activer'} className="p-1.5 rounded hover:bg-gray-100"><Power size={15} className={u.isActive ? 'text-green-700' : 'text-gray-500'} /></button>
          <button onClick={() => { if (confirm(`Réinitialiser le mot de passe de ${u.prenom} ${u.nom} ?`)) reset.mutate(u.id); }} title="Réinitialiser le mot de passe" className="p-1.5 rounded hover:bg-gray-100"><KeyRound size={15} className="text-gray-500" /></button>
          {u.appareilEmpreinte && (
            <button
              onClick={() => { if (confirm(`Délier l'appareil « ${u.appareilLabel ?? 'Appareil'} #${u.appareilEmpreinte} » de ${u.prenom} ${u.nom} ?\nSa session sur le téléphone sera fermée (le portail web reste ouvert) : il devra se reconnecter, et le prochain téléphone qui se connectera deviendra le nouvel appareil lié.`)) delier.mutate(u.id); }}
              title={`Délier l'appareil (${u.appareilLabel ?? 'Appareil'} #${u.appareilEmpreinte})`}
              className="p-1.5 rounded hover:bg-gray-100"
            >
              <SmartphoneNfc size={15} className="text-[#7D3C98]" />
            </button>
          )}
        </div>
      ),
    },
  ];

  const exportQuery = new URLSearchParams(Object.entries({ role, search: debounced }).filter(([, v]) => v)).toString() || undefined;

  return (
    <div>
      <PageHeader
        title="Utilisateurs"
        backHref="/administration"
        actions={
          <>
            <MenuExport base="/users/export" name="utilisateurs" query={exportQuery} nb={meta?.total} quoi={['utilisateur', 'utilisateurs']}
              autres={[{
                icone: FileText, titre: 'CSV', detail: 'Texte brut, pour un autre logiciel. Toutes les colonnes',
                onClick: () => downloadFile(`/users/export/csv${exportQuery ? `?${exportQuery}` : ''}`, 'utilisateurs.csv'),
              }]} />
            <Button icon={Plus} onClick={() => setShowModal(true)}>Nouvel utilisateur</Button>
          </>
        }
      />

      {!!partages?.length && (
        <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <p className="font-semibold">
            {partages.length} téléphone(s) lié(s) à plusieurs comptes
          </p>
          <p className="mt-0.5 text-xs">
            Un appareil ne doit servir qu’à un technicien. Déliez les comptes en trop (icône appareil dans la
            ligne) : la connexion du second compte est désormais refusée, mais ces liaisons antérieures restent
            actives.
          </p>
          <ul className="mt-2 space-y-1 text-xs">
            {partages.map((p) => (
              <li key={p.appareilEmpreinte}>
                <b>{p.appareilLabel ?? 'Appareil'}</b>{' '}
                <span className="font-mono text-xs text-amber-700">#{p.appareilEmpreinte}</span> :{' '}
                {p.comptes.map((c) => `${c.prenom} ${c.nom}`).join(', ')}
              </li>
            ))}
          </ul>
        </div>
      )}

      <FilterBar
        search={search}
        onSearch={(v) => { setSearch(v); setPage(1); }}
        searchPlaceholder="Rechercher (nom, email)…"
        filters={[{ key: 'role', label: 'Tous rôles', value: role, options: ROLES, onChange: (v) => { setRole(v); setPage(1); } }]}
      />

      {isLoading ? (
        <TableSkeleton cols={7} />
      ) : isError ? (
        <ErrorState />
      ) : rows.length === 0 ? (
        <EmptyState title="Aucun utilisateur" />
      ) : (
        <>
          <DataTable compte={compteListe(meta, 'utilisateur')} columns={columns} data={rows} />
          <Pagination meta={meta} onChange={setPage} />
        </>
      )}

      {showModal && <CreateModal onClose={() => setShowModal(false)} />}
      {editUser && <EditModal user={editUser} onClose={() => setEditUser(null)} />}
    </div>
  );
}
