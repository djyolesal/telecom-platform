'use client';

import { useEffect, useState, Suspense } from 'react';
import { useSession } from 'next-auth/react';
import { useQuery } from '@tanstack/react-query';
import { Plus, Download, CalendarDays, Camera, FileText } from 'lucide-react';
import { api } from '@/lib/api';
import { downloadFile, downloadFileNommeParServeur } from '@/lib/download';
import { MenuExport } from '@/components/shared/MenuExport';
import { PageHeader } from '@/components/shared/PageHeader';
import { FilterBar } from '@/components/shared/FilterBar';
import { DataTable, Column } from '@/components/shared/DataTable';
import { Pagination, PaginationMeta, compteListe } from '@/components/shared/Pagination';
import { TableSkeleton, EmptyState, ErrorState } from '@/components/shared/states';
import { Button, ButtonLink } from '@/components/shared/Button';
import { Field, Input, Select } from '@/components/shared/Form';
import { StatutMaintBadge } from '@/components/shared/Badge';
import { TYPES_MAINTENANCE, STATUTS_MAINTENANCE, CATEGORIES_EQUIPEMENT } from '@/lib/constants';
import { useDebounce } from '@/lib/hooks/useDebounce';
import { useFiltresUrl } from '@/lib/hooks/useFiltresUrl';
import { fmtDateTime } from '@/lib/utils';

import { useColonnesOptionnelles } from '@/lib/hooks/useColonnesOptionnelles';
import { useOptionsZones } from '@/lib/zones';
import { Modale } from '@/components/shared/Modale';

interface Maintenance {
  id: string;
  reference?: string | null;
  equipement: string;
  type: string;
  categorie: string;
  statut: string;
  datePlanifiee: string;
  dateDebut?: string | null;
  dateFin?: string | null;
  dureeMinutes?: number | null;
  site?: { code: string; nom: string; region: string };
  technicien?: { nom: string; prenom: string };
  prestataire?: { id: string; nom: string };
  _count?: { photos: number };
}

const FILTRES_DEFAUT = { page: '1', search: '', type: '', statut: '', prestataireId: '', zone: '', du: '', au: '', champ: '', tri: '', sens: '' };

function MaintenancePageInner() {
  // L'export est refusé au TECHNICIEN (rbac serveur) : bouton masqué.
  const { data: sessionExp } = useSession();
  const roleExport = (sessionExp?.user as { role?: string })?.role ?? '';
  // Filtres dans l'URL : ouvrir une fiche puis revenir ne doit pas effacer la
  // sélection — et un lien filtré se partage tel quel.
  const { valeurs, appliquer } = useFiltresUrl(FILTRES_DEFAUT);
  const page = Number(valeurs.page) || 1;
  const setPage = (p: number) => appliquer({ page: String(p) });
  const { type, statut, prestataireId, zone, du, au, champ } = valeurs;
  // Période : sur la date PLANIFIÉE (défaut) ou la date de RÉALISATION.
  const periode = {
    date_debut: du || undefined, date_fin: au || undefined,
    date_champ: (du || au) && champ === 'realisation' ? 'realisation' : undefined,
  };
  const optionsZones = useOptionsZones();
  const tri = valeurs.tri ? { key: valeurs.tri, dir: (valeurs.sens === 'desc' ? -1 : 1) as 1 | -1 } : null;
  const [search, setSearch] = useState(valeurs.search);
  const debouncedSearch = useDebounce(search);
  useEffect(() => {
    if (debouncedSearch !== valeurs.search) appliquer({ search: debouncedSearch, page: '1' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch]);

  const { data: prestataires } = useQuery({
    queryKey: ['prestataires-select'],
    queryFn: () => api.get('/prestataires', { params: { is_active: true, limit: 200 } }).then((r) => r.data.data),
  });
  // Compte prestataire (même requête et même cache que le layout) : le rapport
  // mensuel d'activité porte le jugement du client sur le prestataire — il ne
  // s'édite pas depuis un compte prestataire, et le serveur le refuse.
  const { data: maSociete, isLoading: societeInconnue } = useQuery({
    queryKey: ['ma-societe'],
    queryFn: () => api.get('/ma-societe').then((r) => r.data.data as { nom: string } | null),
    staleTime: 10 * 60_000,
  });
  const equipeInterne = !societeInconnue && !maSociete;
  const prestataireOptions = (prestataires ?? []).map((p: { id: string; nom: string }) => ({ value: p.id, label: p.nom }));

  const { data, isLoading, isError } = useQuery({
    queryKey: ['maintenances', { page, debouncedSearch, type, statut, prestataireId, zone, du, au, champ, tri }],
    queryFn: () =>
      api.get('/maintenances', { params: {
        page, limit: 20, search: debouncedSearch || undefined, type: type || undefined, statut: statut || undefined, prestataire_id: prestataireId || undefined, zone_id: zone || undefined, ...periode,
        tri: tri?.key, sens: tri ? (tri.dir === 1 ? 'asc' : 'desc') : undefined,
      } }).then((r) => r.data),
  });

  const rows: Maintenance[] = data?.data ?? [];
  const meta: PaginationMeta | undefined = data?.meta;
  const colonnesOptionnelles = useColonnesOptionnelles<Maintenance>('maintenances');

  const columns: Column<Maintenance>[] = [
    { key: 'reference', exportKey: 'reference', header: 'Réf.', render: (x: { reference?: string | null }) => <span className="font-mono text-xs text-gray-500">{x.reference ?? '-'}</span> },
    { key: 'site', header: 'Site', render: (m) => <span className="font-medium text-gray-800">{m.site?.nom ?? '-'}</span> },
    {
      key: 'equipement',
      header: 'Équipement',
      render: (m) => (
        <div className="flex items-center gap-2">
          <span>{m.equipement}</span>
          {!!m._count?.photos && (
            <span
              title={`${m._count.photos} photo${m._count.photos > 1 ? 's' : ''}`}
              className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2 py-0.5 text-xs font-semibold text-indigo-600 ring-1 ring-inset ring-indigo-100"
            >
              <Camera size={11} strokeWidth={2.5} />
              {m._count.photos}
            </span>
          )}
        </div>
      ),
    },
    { key: 'type', header: 'Type', render: (m) => TYPES_MAINTENANCE.find((t) => t.value === m.type)?.label ?? m.type },
    { key: 'categorie', header: 'Catégorie', render: (m) => CATEGORIES_EQUIPEMENT.find((c) => c.value === m.categorie)?.label ?? m.categorie },
    { key: 'prestataire', header: 'Prestataire', render: (m) => m.prestataire?.nom ?? '-' },
    { key: 'statut', header: 'Statut', render: (m) => <StatutMaintBadge value={m.statut} /> },
    { key: 'technicien', header: 'Technicien', render: (m) => (m.technicien ? `${m.technicien.prenom} ${m.technicien.nom}` : '-') },
    { key: 'datePlanifiee', header: 'Planifiée', render: (m) => fmtDateTime(m.datePlanifiee) },
    ...colonnesOptionnelles,
  ];

  return (
    <div>
      <PageHeader
        title="Maintenances"
        actions={
          <>
            <ButtonLink href="/maintenance/planning" variant="secondary" icon={CalendarDays}>Planning</ButtonLink>
            {roleExport === 'ADMIN' && equipeInterne && <RecueilPdfBouton type={type} prestataireId={prestataireId} prestataireOptions={prestataireOptions} />}
            {roleExport !== 'TECHNICIEN' && <MenuExport nb={meta?.total} quoi={['maintenance', 'maintenances']} base="/maintenances/export" name="maintenances"
              query={[type && `type=${type}`, statut && `statut=${statut}`, prestataireId && `prestataire_id=${prestataireId}`,
                debouncedSearch && `search=${encodeURIComponent(debouncedSearch)}`, zone && `zone_id=${zone}`,
                du && `date_debut=${du}`, au && `date_fin=${au}`, periode.date_champ && `date_champ=${periode.date_champ}`,
              ].filter(Boolean).join('&') || undefined} />}
            <ButtonLink href="/maintenance/nouveau" icon={Plus}>Planifier</ButtonLink>
          </>
        }
      />

      <FilterBar
        search={search}
        onSearch={setSearch}
        searchPlaceholder="Rechercher (site, équipement)…"
        filters={[
          { key: 'type', label: 'Tous types', value: type, options: TYPES_MAINTENANCE, onChange: (v) => appliquer({ type: v, page: '1' }) },
          { key: 'statut', label: 'Tous statuts', value: statut, options: STATUTS_MAINTENANCE, onChange: (v) => appliquer({ statut: v, page: '1' }) },
          { key: 'prestataire', label: 'Tous prestataires', value: prestataireId, options: prestataireOptions, onChange: (v) => appliquer({ prestataireId: v, page: '1' }) },
          ...(optionsZones.length ? [{ key: 'zone', label: 'Toutes zones', value: zone, options: optionsZones, onChange: (v: string) => appliquer({ zone: v, page: '1' }) }] : []),
        ]}
      />

      {/* Période : bornes INCLUSES, sur la date planifiée ou de réalisation. */}
      <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
        <select aria-label="Date sur laquelle filtrer" value={champ || 'planifiee'} onChange={(e) => appliquer({ champ: e.target.value === 'planifiee' ? '' : e.target.value, page: '1' })}
          className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-sm text-gray-700 focus:border-[rgb(var(--brand-light))]">
          <option value="planifiee">Date planifiée</option>
          <option value="realisation">Date de réalisation</option>
        </select>
        <span className="text-gray-500">du</span>
        <input aria-label="Du" type="date" value={du} max={au || undefined} onChange={(e) => appliquer({ du: e.target.value, page: '1' })}
          className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-sm text-gray-700 focus:border-[rgb(var(--brand-light))]" />
        <span className="text-gray-500">au</span>
        <input aria-label="Au" type="date" value={au} min={du || undefined} onChange={(e) => appliquer({ au: e.target.value, page: '1' })}
          className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-sm text-gray-700 focus:border-[rgb(var(--brand-light))]" />
        {(du || au) && (
          <button type="button" onClick={() => appliquer({ du: '', au: '', champ: '', page: '1' })}
            className="text-xs font-medium text-[rgb(var(--brand-light))] hover:underline">Effacer la période</button>
        )}
      </div>

      {isLoading ? (
        <TableSkeleton cols={7} />
      ) : isError ? (
        <ErrorState />
      ) : rows.length === 0 ? (
        <EmptyState title="Aucune maintenance" />
      ) : (
        <>
          <DataTable compte={compteListe(meta, 'maintenance')} columns={columns} data={rows} rowHref={(m) => `/maintenance/${m.id}`}
            serverSort={tri}
            onServerSort={(s) => appliquer({ tri: s?.key ?? '', sens: s && s.dir === -1 ? 'desc' : '', page: '1' })} />
          <Pagination meta={meta} onChange={setPage} />
        </>
      )}
    </div>
  );
}

/**
 * RAPPORT MENSUEL D'ACTIVITÉ d'un LOT : un rapport d'intervention complet par
 * ligne, précédé d'une synthèse (curatif, incidents clôturés ou non, pièces).
 *
 * Période par défaut : le mois en cours. Les filtres de l'écran sont repris -
 * un document qui ne correspondrait pas à ce que l'utilisateur voit à l'écran
 * serait un piège. Le LOT, lui, se choisit ici : c'est le découpage
 * contractuel du document, et l'écran des maintenances ne filtre pas dessus.
 */
function RecueilPdfBouton(
  { type, prestataireId, prestataireOptions }:
  { type: string; prestataireId: string; prestataireOptions: { value: string; label: string }[] },
) {
  const [ouvert, setOuvert] = useState(false);
  // MENSUEL : le dû contractuel se compte par mois, c'est lui qui rend les
  // tâches manquantes opposables.
  const [mois, setMois] = useState(new Date().toISOString().slice(0, 7));
  // Le PRESTATAIRE de l'écran sert de départ, mais il reste modifiable ici :
  // le document se demande pour un couple prestataire × lot, et l'écran n'a
  // pas de filtre lot.
  const [presta, setPresta] = useState(prestataireId);
  const [lotId, setLotId] = useState('');
  const [enCours, setEnCours] = useState(false);
  const [erreur, setErreur] = useState('');
  useEffect(() => { setPresta(prestataireId); setLotId(''); }, [prestataireId]);

  const { data: prestaDetail, isFetching: chargeLots } = useQuery({
    queryKey: ['prestataire-lots', presta],
    queryFn: () => api.get(`/prestataires/${presta}`).then((r) => r.data.data),
    enabled: ouvert && !!presta,
  });
  const lotOptions = [
    ...new Map(
      (prestaDetail?.assignments ?? []).map((a: { lot: { id: string; code: string; nom: string } }) =>
        [a.lot.id, { value: a.lot.id, label: `${a.lot.code} - ${a.lot.nom}` }]),
    ).values(),
  ] as { value: string; label: string }[];

  const editer = async () => {
    if (!presta || !lotId) { setErreur('Sélectionnez un prestataire et un lot : le rapport s’édite pour un lot d’un prestataire.'); return; }
    setErreur(''); setEnCours(true);
    const q = new URLSearchParams({ mois, lot_id: lotId, prestataire_id: presta });
    if (type) q.set('type', type);
    try {
      await downloadFileNommeParServeur(`/maintenances/export/rapports.pdf?${q}`, `rapport-activite-${mois}.pdf`, 180_000);
      setOuvert(false);
    } catch (e) {
      // Le refus du serveur (période trop large, aucune intervention) porte le
      // message utile : l'afficher tel quel plutôt qu'un « échec » générique.
      const r = (e as { response?: { data?: { error?: string } } }).response;
      setErreur(r?.data?.error ?? 'Édition impossible - réessayez.');
    } finally {
      setEnCours(false);
    }
  };

  return (
    <>
      <button type="button" onClick={() => setOuvert(true)}
        className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3.5 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
        <FileText size={15} /> Rapport d’activité
      </button>
      {ouvert && (
        <Modale onClose={() => setOuvert(false)} className="max-w-md">
            <h2 className="mb-1 text-lg font-bold text-gray-800">Rapport mensuel d&apos;activité</h2>
            <p className="mb-4 text-xs text-gray-500">
              Tâches dues non réalisées, puis chaque intervention au format du rapport unitaire. Un rapport pour
              <b> un prestataire et un lot</b> : c&apos;est le découpage contractuel, celui que le prestataire signe.
              Le filtre « type » de l&apos;écran est repris ; seules les interventions terminées y figurent.
            </p>
            {erreur && <div className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{erreur}</div>}
            <Field label="Prestataire" required>
              <Select value={presta} onChange={(e) => { setPresta(e.target.value); setLotId(''); }}
                options={prestataireOptions} placeholder="Sélectionner un prestataire…" />
            </Field>
            <Field label="Lot" required>
              <Select value={lotId} onChange={(e) => setLotId(e.target.value)} options={lotOptions} disabled={!presta}
                placeholder={!presta ? 'Choisir un prestataire d’abord' : chargeLots ? 'Chargement des lots…' : 'Sélectionner un lot…'} />
            </Field>
            <Field label="Mois"><Input type="month" value={mois} onChange={(e) => setMois(e.target.value)} /></Field>
            <p className="mt-2 text-xs text-gray-500">
              Le logo du prestataire n&apos;apparaît que si le rapport ne couvre qu&apos;un prestataire.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setOuvert(false)}>Annuler</Button>
              <Button type="button" loading={enCours} disabled={!presta || !lotId} onClick={editer}>Éditer le PDF</Button>
            </div>
          </Modale>
      )}
    </>
  );
}

/**
 * Les filtres vivent dans la query (useFiltresUrl) : Next exige alors une
 * frontière Suspense, sinon le prérendu de la page échoue à la construction.
 */
export default function MaintenancePage() {
  return (
    <Suspense fallback={<TableSkeleton cols={7} />}>
      <MaintenancePageInner />
    </Suspense>
  );
}
