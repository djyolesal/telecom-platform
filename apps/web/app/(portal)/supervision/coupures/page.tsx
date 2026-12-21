'use client';

import { useState, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { Plus, Upload, X, CheckCircle2, AlertTriangle, WifiOff, Search } from 'lucide-react';
import { api } from '@/lib/api';
import { toast } from '@/lib/toast';
import { MenuExport } from '@/components/shared/MenuExport';
import { PageHeader } from '@/components/shared/PageHeader';
import { DataTable, Column } from '@/components/shared/DataTable';
import { Pagination, PaginationMeta, compteListe } from '@/components/shared/Pagination';
import { TableSkeleton, EmptyState, ErrorState } from '@/components/shared/states';
import { Button } from '@/components/shared/Button';
import { Field, Input, Select, Textarea } from '@/components/shared/Form';
import { SearchSelect } from '@/components/shared/SearchSelect';
import { useDebounce } from '@/lib/hooks/useDebounce';
import { useSupervisionSocket } from '@/lib/hooks/useSupervisionSocket';
import { fmtDateTime } from '@/lib/utils';
import { useOptionsZones } from '@/lib/zones';
import { TechnicienContacte } from './TechnicienContacte';
import { Modale } from '@/components/shared/Modale';

interface Coupure {
  id: string;
  siteId?: string;
  technologie: string;
  frequence?: string | null;
  source?: string; // MANUEL | OSS (détection automatique)
  priseEnChargePar?: string | null; // détection AUTO adoptée par le NOC
  secteur?: string | null;
  dateDebut: string;
  dateFin?: string | null;
  downtimeMinutes?: number | null;
  cause?: string | null;
  actions?: string | null;
  typeAlarme?: string | null;
  technicienContacte?: string | null;
  intervenants?: string | null;
  observations?: string | null;
  origine?: string;
  coupureOrigine?: { id: string; site?: { nom: string } } | null;
  incident?: { id: string; reference?: string | null; statut: string } | null;
  causeCategorie?: string | null;
  _count?: { heritees: number };
  site?: { nom: string; region: string };
  heritees?: Coupure[];
}

/** Ligne du tableau : une racine, ou une héritée dépliée sous sa racine.
 *  `_episode` : n° d'épisode quand un site rebondit (retombe) pendant la même
 *  panne amont - deux lignes réelles, pas un doublon. */
type LigneCoupure = Coupure & { _sousLigne?: boolean; _episode?: number; _brut?: Coupure };

const TECHNOS = [
  { value: 'SITE', label: 'Site entier' },
  { value: '2G', label: '2G' }, { value: '3G', label: '3G' },
  { value: '4G', label: '4G' }, { value: '5G', label: '5G' },
];
// Référentiel NOC (INNER du rapport de supervision).
// « NA » (non attribué) est unifié avec « aucune » sous l'étiquette N/A :
// plus de doublon « - » / « NA » dans les menus, l'existant s'affiche N/A.
const TYPES_ALARME = ['AE', 'GE', 'EN', 'FO', 'TX', 'RA', 'MI', 'MD'].map((v) => ({ value: v, label: v }));

const dureeDepuis = (debut: string) =>
  fmtDowntime(Math.max(0, Math.round((Date.now() - new Date(debut).getTime()) / 60000)));

const fmtDowntime = (min?: number | null) => {
  if (min == null) return '-';
  if (min < 60) return `${min} min`;
  if (min < 60 * 48) return `${Math.floor(min / 60)} h ${min % 60 ? (min % 60) + ' min' : ''}`.trim();
  return `${Math.floor(min / 1440)} j ${Math.floor((min % 1440) / 60)} h`;
};

const TechnoBadge = ({ t }: { t: string }) => (
  <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${t === 'SITE' ? 'bg-red-50 text-red-700' : 'bg-[rgb(var(--brand-tint))] text-[rgb(var(--brand))]'}`}>
    {t === 'SITE' ? 'Site entier' : t}
  </span>
);

/** Le tableau de bord ouvre la page déjà filtrée (`?technos=SITE&heritees=1`) : Next exige une frontière Suspense. */
export default function CoupuresReseauPage() {
  return <Suspense fallback={<TableSkeleton cols={7} />}><CoupuresReseauPageInner /></Suspense>;
}

function CoupuresReseauPageInner() {
  const adresse = useSearchParams();
  const { data: session } = useSession();
  const role = (session?.user as { role?: string })?.role;
  // Écriture réservée au NOC/manager/admin - les techniciens passent par les
  // incidents, les superviseurs et prestataires consultent.
  const peutEcrire = ['NOC', 'MANAGER', 'ADMIN'].includes(role ?? '');
  // Alertes de MAINTENANCE du référentiel (NodeID à corriger sur la fiche) :
  // réservées à l'administrateur, seul à pouvoir agir dessus. L'API ne les
  // envoie d'ailleurs qu'à lui. Le bandeau « collecteur muet » reste visible
  // de tous : il dit que l'écran ne reflète plus la réalité du réseau.
  const voitAlertesReferentiel = role === 'ADMIN';
  // L'import du rapport de supervision est coupé par défaut (réglage
  // `coupures.importRapportActif`) : les coupures naissent de la détection OSS
  // et de la saisie, reverser un Excel par-dessus fabrique des doublons. Le
  // rôle ne suffit donc plus — le serveur refuse de toute façon.
  const peutImporterRole = ['NOC', 'MANAGER', 'ADMIN'].includes(role ?? '');

  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  // Le tableau de bord du NOC ouvre la page sur un site (`?search=`).
  const [search, setSearch] = useState(adresse.get('search') ?? '');
  // Le NOC vit dans les coupures ACTIVES : la page s'ouvre dessus.
  const [statut, setStatut] = useState('EN_COURS');
  // Les héritées (aval d'une panne amont) noient la liste : masquées par
  // défaut, le badge « X impacté(s) » de la racine dit déjà l'ampleur.
  const [avecHeritees, setAvecHeritees] = useState(adresse.get('heritees') === '1');
  const [aQualifier, setAQualifier] = useState(false);
  // Filtre technologies MULTI (pastilles) : vide = toutes. OU entre cochées,
  // et « 2G » sort aussi les lignes combinées « 2G/4G ».
  const [technosFiltre, setTechnosFiltre] = useState<Set<string>>(
    () => new Set((adresse.get('technos') ?? '').split(',').filter((t) => TECHNOS.some((x) => x.value === t))));
  const [typeAlarme, setTypeAlarme] = useState('');
  // Zone de maintenance (terrain) : la vue d'un FME sur SES sites.
  const [zone, setZone] = useState('');
  const optionsZones = useOptionsZones();
  const [source, setSource] = useState('');
  const [du, setDu] = useState('');
  const [au, setAu] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [edition, setEdition] = useState<Coupure | null>(null);
  const motifs = useMotifsCoupure();
  // Tri d'en-tête DÉLÉGUÉ au serveur : la pagination est côté API, un tri
  // local ne réordonnerait que les 20 lignes affichées. null = tri composite.
  const [tri, setTri] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const debounced = useDebounce(search);
  // Push temps réel : le hook invalide coupures/stats à chaque événement -
  // le poll 5 min n'est qu'un filet de sécurité.
  useSupervisionSocket();

  interface CoupuresStats {
    enCours: number; enCoursSiteEntier: number; enCoursHeritees: number; terminees: number;
    nouvellesDerniereHeure: number; aQualifier: number; enCoursAuto: number; enCoursManuel: number;
    syncOss?: { quand: string; lignesAnalysees: number; disconnectedNonRapproches: string[]; coupuresOssSansSignal?: string[]; connectedNonRapproches?: string[]; conflitsNodeId?: string[] } | null;
    plusAncienne?: { dateDebut: string; technologie: string; site?: { nom: string } } | null;
    perimetreRestreint?: boolean;
    importRapportActif?: boolean;
  }
  const { data: stats } = useQuery({
    queryKey: ['coupures-stats'],
    queryFn: () => api.get('/coupures-reseau/stats').then((r) => r.data.data as CoupuresStats),
    refetchInterval: 300_000,
  });

  const { data, isLoading, isError, isFetching } = useQuery({
    queryKey: ['coupures', { page, debounced, statut, technosFiltre: [...technosFiltre].sort().join(','), typeAlarme, zone, source, du, au, avecHeritees, aQualifier, tri }],
    // Filet de sécurité 5 min : le push temps réel (socket) est la voie
    // principale de rafraîchissement.
    refetchInterval: 300_000,
    // Changement d'onglet/filtre/page : l'ancien contenu RESTE affiché pendant
    // le chargement du nouveau - fini le squelette qui remonte toute la page.
    placeholderData: keepPreviousData,
    queryFn: () => api.get('/coupures-reseau', {
      params: {
        page, limit: 20,
        search: debounced || undefined, statut: statut || undefined,
        technologies: technosFiltre.size ? [...technosFiltre].join(',') : undefined,
        type_alarme: typeAlarme || undefined,
        zone_id: zone || undefined,
        source: source || undefined,
        // Racines seulement : l'aval hérité arrive EMBARQUÉ sous chaque racine
        // (sous-lignes dépliables). En recherche, on repasse à plat pour
        // retrouver aussi un site uniquement hérité.
        origine: debounced ? undefined : 'LOCALE',
        a_qualifier: aQualifier ? '1' : undefined,
        date_debut: du || undefined, date_fin: au || undefined,
        tri: tri?.key, sens: tri ? (tri.dir === 1 ? 'asc' : 'desc') : undefined,
      },
    }).then((r) => r.data),
  });

  // Export xlsx/PDF avec EXACTEMENT les filtres affichés (période comprise).
  const exportQuery = [
    debounced && `search=${encodeURIComponent(debounced)}`,
    statut && `statut=${statut}`,
    technosFiltre.size > 0 && `technologies=${[...technosFiltre].join(',')}`,
    typeAlarme && `type_alarme=${typeAlarme}`,
    zone && `zone_id=${zone}`,
    source && `source=${source}`,
    // Fidélité affichage/export : en recherche la liste passe à plat (héritées
    // incluses), l'export doit suivre.
    !debounced && !avecHeritees && 'origine=LOCALE',
    aQualifier && 'a_qualifier=1',
    du && `date_debut=${du}`,
    au && `date_fin=${au}`,
  ].filter(Boolean).join('&');
  const rows: Coupure[] = data?.data ?? [];
  // Aval déplié : chaque héritée devient une sous-ligne indentée sous sa
  // racine (jamais en recherche : le serveur renvoie alors la vue à plat).
  const lignes: LigneCoupure[] = !debounced && avecHeritees
    ? rows.flatMap((r) => [
        { ...r } as LigneCoupure,
        ...(r.heritees ?? []).map((h, idx, arr) => {
          // Site retombé pendant la même panne (rebond) : numéroter les
          // épisodes pour que deux lignes du même site ne lisent pas en doublon.
          const memeSite = arr.filter((x) => x.site?.nom === h.site?.nom);
          const episode = memeSite.length > 1 ? memeSite.indexOf(h) + 1 : 0;
          return {
            ...h,
            // Qualification HÉRITÉE de la racine quand la ligne n'a pas la
            // sienne : la cause d'une héritée EST structurellement celle de
            // sa racine — sans ça, le NOC qualifiait la racine et les
            // sous-lignes restaient à « N/A / — » (idem export : même repli
            // côté serveur).
            typeAlarme: h.typeAlarme && h.typeAlarme !== 'NA' ? h.typeAlarme : r.typeAlarme,
            // La cause PROPRE d'une héritée est la chute de son amont — le
            // texte de la racine vient en précision, pas en substitution :
            // une ligne lue seule (export filtré) doit dire d'où vient la panne.
            cause: h.cause ?? `Coupure du site amont ${r.site?.nom ?? ''}${r.cause ? ` : ${r.cause}` : ''}`,
            actions: h.actions ?? (r.actions ? `Actions sur le site amont : ${r.actions}` : null),
            causeCategorie: h.causeCategorie ?? r.causeCategorie,
            intervenants: h.intervenants ?? r.intervenants,
            technicienContacte: h.technicienContacte ?? r.technicienContacte,
            // L'ÉDITION repart toujours de la ligne BRUTE : sans ça, ouvrir
            // puis enregistrer une héritée matérialisait la qualification de
            // la racine en copie locale, sourde aux corrections ultérieures.
            _brut: h,
            _sousLigne: true, _episode: episode, coupureOrigine: { id: r.id, site: r.site },
          };
        }),
      ])
    : rows.map((r) => ({ ...r } as LigneCoupure));
  // Rebond au niveau RACINE aussi (ex. plongeon de 2 min puis vraie panne) :
  // un même site plusieurs fois parmi les racines de la page → épisodes
  // numérotés chronologiquement.
  {
    const racinesParSite = new Map<string, LigneCoupure[]>();
    for (const l of lignes) {
      if (l._sousLigne) continue;
      const cle = l.site?.nom ?? '-';
      const liste = racinesParSite.get(cle) ?? [];
      liste.push(l); racinesParSite.set(cle, liste);
    }
    for (const liste of racinesParSite.values()) {
      if (liste.length < 2) continue;
      [...liste]
        .sort((a, b) => new Date(a.dateDebut).getTime() - new Date(b.dateDebut).getTime())
        .forEach((l, i) => { l._episode = i + 1; });
    }
  }
  const meta: PaginationMeta | undefined = data?.meta;
  const rafraichir = () => {
    queryClient.invalidateQueries({ queryKey: ['coupures'] });
    queryClient.invalidateQueries({ queryKey: ['coupures-stats'] });
  };

  const columns: Column<LigneCoupure>[] = [
    {
      key: 'site', header: 'Site', sortValue: (c) => c.site?.nom,
      render: (c) => c._sousLigne ? (
        // Sous-ligne : héritée dépliée sous sa racine, indentée.
        <span className="flex items-center pl-4 text-gray-500">
          <span className="mr-1.5 text-purple-600">↳</span>
          {c.site?.nom ?? '-'}
          <span className="ml-1.5 rounded-full bg-purple-50 px-1.5 py-0.5 text-xs font-bold text-purple-700">héritée</span>
          {(c._episode ?? 0) > 0 && (
            <span className="ml-1.5 rounded-full bg-amber-50 px-1.5 py-0.5 text-xs font-bold text-amber-700"
              title="Ce site est retombé pendant la même panne amont : chaque épisode a sa propre durée d'indisponibilité (le site ne compte qu'une fois dans « impactés »).">
              épisode {c._episode}
            </span>
          )}
        </span>
      ) : (
        <span className="font-medium text-gray-800">
          {c.site?.nom ?? '-'}
          {(c._episode ?? 0) > 0 && (
            <span className="ml-1.5 rounded-full bg-amber-50 px-1.5 py-0.5 text-xs font-bold text-amber-700"
              title="Ce site a connu plusieurs pannes successives (rebond) : chaque ligne est un épisode réel avec sa propre durée.">
              épisode {c._episode}
            </span>
          )}
          {c.origine === 'HERITEE' && (
            <span className="ml-1.5 rounded-full bg-purple-50 px-1.5 py-0.5 text-xs font-bold text-purple-700" title={`Impact hérité de ${c.coupureOrigine?.site?.nom ?? 'un site amont'}`}>
              ← {c.coupureOrigine?.site?.nom ?? 'amont'}
            </span>
          )}
          {/* Racine sans renseignement complet : l'œil doit accrocher MÊME
              clôturée — une auto-rétablie sans cause partait au rapport avec
              des colonnes vides sans que personne ne la revoie. */}
          {c.origine !== 'HERITEE' && (!c.typeAlarme || c.typeAlarme === 'NA' || !c.causeCategorie || !c.cause || !c.actions) && (
            <span className="ml-1.5 rounded-full bg-amber-100 px-1.5 py-0.5 text-xs font-bold text-amber-800"
              title={`À compléter : ${[
                (!c.typeAlarme || c.typeAlarme === 'NA') && 'alarme',
                !c.causeCategorie && 'classement',
                !c.cause && 'cause',
                !c.actions && 'actions',
              ].filter(Boolean).join(', ')} - cliquez pour renseigner.`}>
              à compléter
            </span>
          )}
          {(c._count?.heritees ?? 0) > 0 && (() => {
            // SITES distincts : un site portant deux coupures héritées (OSS +
            // rapport) comptait double. « rétabli » seulement si TOUTES ses
            // lignes sont refermées.
            const parSite = new Map<string, boolean>();
            for (const h of c.heritees ?? []) {
              const nomS = h.site?.nom ?? '-';
              parSite.set(nomS, (parSite.get(nomS) ?? false) || !h.dateFin);
            }
            const n = parSite.size || c._count!.heritees;
            return (
              <span className="ml-1.5 cursor-help rounded-full bg-[rgb(var(--brand-tint))] px-1.5 py-0.5 text-xs font-bold text-[rgb(var(--brand))]"
                title={`Sites impactés en aval :\n${[...parSite.entries()].slice(0, 20).map(([nomS, ouverte]) => `• ${nomS}${ouverte ? '' : ' (rétabli)'}`).join('\n')}${parSite.size > 20 ? '\n…' : ''}`}>
                {n} impacté(s)
              </span>
            );
          })()}
        </span>
      ),
    },
    {
      key: 'technologie', header: 'Technologie',
      // Fréquence et secteur (fichier NOC) : stockés depuis toujours mais
      // jamais affichés - c'est pourtant ce qui distingue deux coupures 4G
      // du même site (L800 secteur 2 ≠ L1800 secteur 1).
      render: (c) => (
        <div>
          <TechnoBadge t={c.technologie} />
          {/* Le badge AUTO ne vaut que tant que l'OSS PILOTE la coupure, donc
              tant qu'elle décrit l'eNodeB entier. Requalifiée en secteur ou en
              fréquence, elle échappe à ce que l'OSS sait observer : elle
              appartient au NOC, et l'afficher « AUTO » laissait croire qu'elle
              se clôturerait toute seule. L'origine reste lisible en colonne
              « Source ». */}
          {c.source === 'OSS' && c.technologie === 'SITE' && (
            <span className={`ml-1.5 rounded px-1 py-px text-xs font-bold ${c.priseEnChargePar ? 'bg-emerald-50 text-emerald-700' : 'bg-indigo-50 text-indigo-600'}`}
              title={c.priseEnChargePar
                ? `Détection automatique prise en charge par ${c.priseEnChargePar}`
                : 'Détectée par la supervision réseau automatique - à prendre en charge'}>
              {c.priseEnChargePar ? '✓ AUTO' : 'AUTO'}
            </span>
          )}
          {(c.frequence || c.secteur) && (
            <p className="mt-0.5 text-xs text-gray-500">
              {[c.frequence, c.secteur && `sect. ${c.secteur}`].filter(Boolean).join(' · ')}
            </p>
          )}
        </div>
      ),
    },
    { key: 'dateDebut', header: 'Début', principale: true, render: (c) => fmtDateTime(c.dateDebut) },
    {
      key: 'dateFin', header: 'Fin',
      // En cours : la durée ÉCOULÉE court et « vieillit » (rouge dès 24 h).
      render: (c) => {
        if (c.dateFin) return fmtDateTime(c.dateFin);
        const min = Math.max(0, Math.round((Date.now() - new Date(c.dateDebut).getTime()) / 60000));
        return (
          <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${min >= 1440 ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-700'}`}>
            EN COURS · {fmtDowntime(min)}
          </span>
        );
      },
    },
    { key: 'downtimeMinutes', exportKey: 'downtime', header: 'Indispo.', align: 'right', render: (c) => fmtDowntime(c.downtimeMinutes) },
    // Cellule vide sur une RACINE : surlignée en ambre — l'œil du NOC tombe
    // directement sur le champ à renseigner (une héritée hérite : jamais
    // surlignée). Le badge « à compléter » donne la liste, la cellule le lieu.
    { key: 'typeAlarme', header: 'Alarme', align: 'center', render: (c) => (!c.typeAlarme || c.typeAlarme === 'NA')
      ? <span className={c.origine !== 'HERITEE' ? 'rounded bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-800' : undefined} title={c.origine !== 'HERITEE' ? 'Alarme à renseigner' : undefined}>N/A</span>
      : c.typeAlarme },
    { key: 'cause', header: 'Cause', render: (c) => c.cause
      ? <span className="text-gray-600">{c.cause}</span>
      : <span className={c.origine !== 'HERITEE' ? 'rounded bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-800' : 'text-gray-600'} title={c.origine !== 'HERITEE' ? 'Cause à renseigner' : undefined}>-</span> },
    // Colonnes complémentaires : masquées par défaut pour garder le tableau
    // lisible, mais proposées dans le sélecteur « Colonnes » (choix mémorisé).
    { key: 'region', header: 'Région', defaultHidden: true, sortValue: (c) => c.site?.region, render: (c) => c.site?.region ?? '-' },
    { key: 'frequence', header: 'Fréquence', defaultHidden: true, render: (c) => c.frequence ?? '-' },
    { key: 'secteur', header: 'Secteur', defaultHidden: true, render: (c) => c.secteur ?? '-' },
    {
      key: 'causeCategorie', exportKey: 'categorie', header: 'Classement', defaultHidden: true,
      render: (c) => c.causeCategorie === 'ACTIF' ? 'Actif' : c.causeCategorie === 'PASSIF' ? 'Passif'
        : <span className={c.origine !== 'HERITEE' ? 'rounded bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-800' : undefined} title={c.origine !== 'HERITEE' ? 'Classement actif/passif à renseigner' : undefined}>-</span>,
    },
    { key: 'actions', exportKey: 'actions', header: 'Actions effectuées', defaultHidden: true, render: (c) => c.actions
      ? <span className="text-gray-600">{c.actions}</span>
      : <span className={c.origine !== 'HERITEE' ? 'rounded bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-800' : 'text-gray-600'} title={c.origine !== 'HERITEE' ? 'Actions effectuées à renseigner' : undefined}>-</span> },
    { key: 'technicienContacte', header: 'Technicien contacté', defaultHidden: true, render: (c) => c.technicienContacte ?? '-' },
    { key: 'intervenants', header: 'Intervenant(s)', defaultHidden: true, render: (c) => c.intervenants ?? '-' },
    { key: 'observations', header: 'Observations', defaultHidden: true, render: (c) => <span className="text-gray-600">{c.observations ?? '-'}</span> },
    {
      key: 'incident', header: 'Incident', defaultHidden: true, sortable: false,
      render: (c) => c.incident ? `${c.incident.reference ?? c.incident.id.slice(0, 8)} (${c.incident.statut})` : '-',
    },
    {
      key: 'source', header: 'Source', defaultHidden: true,
      render: (c) => c.source !== 'OSS'
        ? 'Manuelle'
        : c.technologie !== 'SITE'
          ? `Requalifiée par ${c.priseEnChargePar ?? 'le NOC'} (issue d'une détection AUTO)`
          : (c.priseEnChargePar ? `AUTO · ${c.priseEnChargePar}` : 'AUTO (détection réseau)'),
    },
  ];

  return (
    <div>
      <PageHeader
        title="Coupures réseau"
        subtitle="Indisponibilités radio (supervision NOC) : saisie et suivi"
        actions={
          <>
            <MenuExport base="/coupures-reseau/export"
              name={`Rapport de supervision${du || au ? ` du ${du || 'origine'} au ${au || 'ce jour'}` : ''}`}
              query={exportQuery || undefined}
              imports={peutImporterRole && stats?.importRapportActif
                ? [{ icone: Upload, titre: 'Importer le rapport', detail: 'Rapport de supervision au format Excel', onClick: () => setShowImport(true) }]
                : undefined} />
            {peutEcrire && <Button icon={Plus} onClick={() => setShowCreate(true)}>Nouvelle coupure</Button>}
          </>
        }
      />

      {/* Bandeau de situation : l'opérateur sait en un coup d'œil si c'est calme. */}
      {/* eNodeB DOWN non rapprochés à un site : ils échappent totalement à la
          détection automatique — le NOC doit le savoir, avec la marche à
          suivre (NodeID sur la fiche). Invisible tant que tout est rapproché. */}
      {voitAlertesReferentiel && (stats?.syncOss?.disconnectedNonRapproches?.length ?? 0) > 0 && (
        <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="font-semibold">
            {stats!.syncOss!.disconnectedNonRapproches.length} eNodeB en panne côté OSS ne sont rattachés à aucun site - invisibles de la détection automatique.
          </p>
          <p className="mt-1 text-xs">
            Dernière synchronisation : {new Date(stats!.syncOss!.quand).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} ·{' '}
            {stats!.syncOss!.disconnectedNonRapproches.slice(0, 8).join(' · ')}
            {stats!.syncOss!.disconnectedNonRapproches.length > 8 ? ' · …' : ''}
          </p>
          <p className="mt-1 text-xs">
            Pour les couvrir : renseignez le champ <b>Identifiant réseau (NodeID)</b> de la fiche du site avec le numéro indiqué
            (chiffres seuls, ex. « 5159 » pour Macro-5159). Si la fiche porte déjà un autre NodeID, corrigez-le - le rapprochement
            par nom refuse d&apos;écraser un identifiant existant.
          </p>
        </div>
      )}

      {/* COLLECTEUR MUET : le bilan n'est écrit qu'à la fin d'un passage réussi.
          S'il date, c'est que plus rien n'arrive — cron arrêté, verrou retenu
          par un ssh figé, clé SSH expirée. Symptôme trompeur : les coupures
          AUTO restent « EN COURS » indéfiniment alors que les sites sont
          revenus, ce qui ressemble à une panne réelle qui dure. */}
      {stats?.syncOss?.quand && (Date.now() - new Date(stats.syncOss.quand).getTime()) > 15 * 60_000 && (
        <div className="mb-4 rounded-xl border border-red-300 bg-red-100 p-4 text-sm text-red-900">
          <p className="font-semibold">
            Le collecteur OSS ne remonte plus rien depuis{' '}
            {Math.floor((Date.now() - new Date(stats.syncOss.quand).getTime()) / 60_000)} minutes.
          </p>
          <p className="mt-1 text-xs">
            Les détections automatiques sont figées : aucune nouvelle coupure ne sera vue, et celles en cours ne se
            clôtureront pas - même si les sites sont déjà rétablis. Vérifiez le collecteur sur noeud1
            (<code>tail /var/log/collecteur-oss.log</code>) : un passage bloqué retient le verrou et fait sortir en
            silence tous les suivants.
          </p>
        </div>
      )}

      {/* CONFLIT DE NodeID : le nom OSS désigne un site qui porte un AUTRE
          identifiant réseau. Le site suit alors un nœud qui n'est pas le sien —
          il tombe quand l'autre tombe et ne se relève jamais quand le sien
          revient. Diagnostic le plus précis : on peut nommer la correction. */}
      {voitAlertesReferentiel && (stats?.syncOss?.conflitsNodeId?.length ?? 0) > 0 && (
        <div className="mb-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900">
          <p className="font-semibold">
            {stats!.syncOss!.conflitsNodeId!.length} fiche(s) site portent un NodeID qui ne correspond pas à l&apos;eNodeB réel.
          </p>
          <p className="mt-1 text-xs">
            {stats!.syncOss!.conflitsNodeId!.slice(0, 8).join(' · ')}
            {stats!.syncOss!.conflitsNodeId!.length > 8 ? ' · …' : ''}
          </p>
          <p className="mt-1 text-xs">
            Ces sites suivent l&apos;état d&apos;un nœud qui n&apos;est pas le leur : ils se coupent quand l&apos;autre tombe et ne se
            rétablissent jamais quand le leur revient. Corrigez le champ <b>Identifiant réseau (NodeID)</b> de la fiche
            avec le numéro indiqué à gauche de la flèche, puis clôturez à la main la coupure restée ouverte.
          </p>
        </div>
      )}

      {/* COUPURES SANS SIGNAL : détections AUTO encore ouvertes dont le site
          n'apparaît nulle part dans le dernier passage OSS — ni tombé, ni
          reconnecté. Rien ne pourra les clôturer automatiquement, et elles
          vieillissaient jusqu'ici en silence en se faisant passer pour de
          vraies pannes. */}
      {voitAlertesReferentiel && (stats?.syncOss?.coupuresOssSansSignal?.length ?? 0) > 0 && (
        <div className="mb-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900">
          <p className="font-semibold">
            {stats!.syncOss!.coupuresOssSansSignal!.length} coupure(s) automatique(s) en cours sans aucun signal OSS - elles ne se clôtureront pas toutes seules.
          </p>
          <p className="mt-1 text-xs">
            {stats!.syncOss!.coupuresOssSansSignal!.slice(0, 8).join(' · ')}
            {stats!.syncOss!.coupuresOssSansSignal!.length > 8 ? ' · …' : ''}
          </p>
          <p className="mt-1 text-xs">
            Le site n&apos;est apparu ni en panne ni reconnecté au dernier passage : son <b>NodeID</b> ne correspond
            probablement plus à l&apos;eNodeB réel (fiche du site), ou le nœud a quitté le flux OSS. Vérifiez le NodeID,
            puis clôturez la coupure à la main si le site est effectivement en service.
          </p>
        </div>
      )}

      {stats && (
        <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
          <div className="rounded-xl border border-gray-100 bg-white px-4 py-3">
            <p className="text-xs text-gray-500">Coupures en cours</p>
            <p className="mt-0.5 text-lg font-bold text-gray-800">
              {stats.enCours}
              {stats.enCoursSiteEntier > 0 && (
                <span className="ml-1.5 text-xs font-semibold text-red-600">dont {stats.enCoursSiteEntier} site(s) entier(s)</span>
              )}
            </p>
          </div>
          <div className="rounded-xl border border-gray-100 bg-white px-4 py-3">
            <p className="text-xs text-gray-500">Plus ancienne en cours</p>
            {stats.plusAncienne ? (
              <p className="mt-0.5 truncate text-sm font-bold text-gray-800" title={stats.plusAncienne.site?.nom}>
                {stats.plusAncienne.site?.nom ?? '-'}
                <span className="ml-1.5 rounded-full bg-red-50 px-1.5 py-0.5 text-xs font-bold text-red-700">
                  {dureeDepuis(stats.plusAncienne.dateDebut)}
                </span>
              </p>
            ) : <p className="mt-0.5 text-sm font-bold text-emerald-700">aucune</p>}
          </div>
          <div className="rounded-xl border border-gray-100 bg-white px-4 py-3">
            <p className="text-xs text-gray-500">Nouvelles (1 h)</p>
            <p className={`mt-0.5 text-lg font-bold ${stats.nouvellesDerniereHeure > 0 ? 'text-amber-700' : 'text-gray-800'}`}>
              {stats.nouvellesDerniereHeure}
            </p>
          </div>
          <button type="button" onClick={() => { const actif = !aQualifier; setAQualifier(actif); if (actif) setStatut(''); setPage(1); }}
            title="Coupures des 30 derniers jours - en cours OU clôturées - sans alarme, classement, cause ou actions : à compléter pour les rapports. Cliquer pour filtrer."
            className={`rounded-xl border px-4 py-3 text-left transition-colors ${aQualifier ? 'border-[rgb(var(--brand))] bg-[rgb(var(--brand-tint))]' : 'border-gray-100 bg-white hover:bg-gray-50'}`}>
            <p className="text-xs text-gray-500">À qualifier {aQualifier && '· filtre actif'}</p>
            <p className={`mt-0.5 text-lg font-bold ${stats.aQualifier > 0 ? 'text-[rgb(var(--brand))]' : 'text-gray-800'}`}>{stats.aQualifier}</p>
          </button>
        </div>
      )}

      {/* Onglets d'état + héritées : la vue par défaut = coupures actives, racines seulement. */}
      <div className="mb-3 flex flex-wrap items-center gap-4">
        <div className="flex w-fit gap-1 rounded-lg bg-gray-100 p-1">
          {[
            { v: 'EN_COURS', l: `En cours${stats ? ` (${Math.max(0, stats.enCours - stats.enCoursHeritees)})` : ''}` },
            { v: 'TERMINEE', l: 'Rétablies' },
            { v: '', l: 'Toutes' },
          ].map((o) => (
            <button key={o.v} type="button" onClick={() => { setStatut(o.v); setPage(1); }}
              className={`rounded-md px-3 py-1.5 text-sm font-medium ${statut === o.v ? 'bg-white text-[rgb(var(--brand))] shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
              {o.l}
            </button>
          ))}
        </div>
        {/* Sas AUTO (détections non traitées) vs rapport NOC : une AUTO prise
            en charge REJOINT le rapport NOC - c'est lui qui est envoyé et qui
            fonde la disponibilité. Compteurs sur les coupures en cours.
            Masqué pour les prestataires : leur sas AUTO est invisible par
            construction (serveur), l'aiguillage n'aurait aucun effet. */}
        {!stats?.perimetreRestreint && (
        <div className="flex w-fit gap-1 rounded-lg bg-gray-100 p-1">
          {[
            { v: '', l: 'Toutes sources' },
            { v: 'OSS', l: `AUTO à traiter${stats ? ` (${stats.enCoursAuto})` : ''}` },
            { v: 'MANUEL', l: `Rapport NOC${stats ? ` (${stats.enCoursManuel})` : ''}` },
          ].map((o) => (
            <button key={o.v} type="button" onClick={() => { setSource(o.v); setPage(1); }}
              className={`rounded-md px-3 py-1.5 text-sm font-medium ${source === o.v ? 'bg-white text-[rgb(var(--brand))] shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
              {o.l}
            </button>
          ))}
        </div>
        )}
        <label className="flex cursor-pointer items-center gap-1.5 text-sm text-gray-600">
          <input type="checkbox" checked={avecHeritees} onChange={(e) => { setAvecHeritees(e.target.checked); setPage(1); }}
            className="h-4 w-4 rounded border-gray-300" />
          Déplier l&apos;aval hérité sous chaque racine{stats && stats.enCoursHeritees > 0 ? ` (${stats.enCoursHeritees} en cours)` : ''}
        </label>
        {isFetching && !isLoading && (
          <span className="ml-auto animate-pulse text-xs text-gray-500">actualisation…</span>
        )}
      </div>

      {/* Filtres sur UNE rangée extensible : recherche compacte, pastilles
          technologies, alarmes et période côte à côte (repli en colonnes sur
          petit écran). Tous bornent les données affichées ET les exports. */}
      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
        <div className="relative w-64">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
          <Input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            placeholder="Rechercher un site…" className="pl-9" />
        </div>
        <span className="flex items-center gap-1.5">
          {TECHNOS.map((t) => (
            <button key={t.value} type="button"
              onClick={() => {
                setTechnosFiltre((prev) => {
                  const next = new Set(prev);
                  if (next.has(t.value)) next.delete(t.value); else next.add(t.value);
                  return next;
                });
                setPage(1);
              }}
              className={`rounded-full border px-2.5 py-1 text-xs font-medium ${technosFiltre.has(t.value) ? 'border-[rgb(var(--brand))] bg-[rgb(var(--brand))] text-white' : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'}`}>
              {t.label}
            </button>
          ))}
          {technosFiltre.size > 0 && (
            <button type="button" onClick={() => { setTechnosFiltre(new Set()); setPage(1); }}
              className="text-xs font-medium text-[rgb(var(--brand-light))] hover:underline">Toutes</button>
          )}
        </span>
        <Select value={typeAlarme} onChange={(e) => { setTypeAlarme(e.target.value); setPage(1); }}
          options={TYPES_ALARME} placeholder="Toutes alarmes" className="w-40" />
        {optionsZones.length > 0 && (
          <Select value={zone} onChange={(e) => { setZone(e.target.value); setPage(1); }}
            options={optionsZones} placeholder="Toutes zones" className="w-40" />
        )}
        <span className="flex items-center gap-1.5">
          <input aria-label="Du" type="date" value={du} onChange={(e) => { setDu(e.target.value); setPage(1); }}
            className="rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-sm text-gray-700 focus:border-[rgb(var(--brand-light))]" />
          <span className="text-gray-500">→</span>
          <input aria-label="Au" type="date" value={au} onChange={(e) => { setAu(e.target.value); setPage(1); }}
            className="rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-sm text-gray-700 focus:border-[rgb(var(--brand-light))]" />
          {(du || au) && (
            <button type="button" onClick={() => { setDu(''); setAu(''); setPage(1); }}
              className="text-xs font-medium text-[rgb(var(--brand-light))] hover:underline">Effacer</button>
          )}
        </span>
      </div>

      {isLoading ? <TableSkeleton cols={7} />
        : isError ? <ErrorState />
        : rows.length === 0 ? <EmptyState title="Aucune coupure" hint="Saisissez une coupure ou importez le rapport de supervision." />
        : (
          <>
            <DataTable compte={compteListe(meta, 'coupure')}
              columns={columns} data={lignes} maxHeight="65vh"
              onRowClick={peutEcrire ? (c) => setEdition((c as LigneCoupure)._brut ?? c) : undefined}
              serverSort={tri} onServerSort={(s) => { setTri(s); setPage(1); }}
            />
            <Pagination meta={meta} onChange={setPage} />
          </>
        )}

      {showCreate && (
        <CoupureFormModal
          onClose={() => setShowCreate(false)}
          onDone={rafraichir}
          onOuvrirExistante={async (coupureId, sId) => {
            // Passerelle depuis la garde « déjà en cours » : bascule du
            // formulaire de création vers la coupure existante du site.
            try {
              const r = await api.get('/coupures-reseau', {
                params: { site_id: sId, statut: 'EN_COURS', technologie: 'SITE', limit: 5 },
              });
              const liste = (r.data.data ?? []) as Coupure[];
              const cible = liste.find((c) => c.id === coupureId) ?? liste[0];
              if (cible) { setShowCreate(false); setEdition(cible); }
            } catch { /* la liste reste ouverte, l'erreur du formulaire est déjà affichée */ }
          }}
        />
      )}
      {edition && <CoupureEditModal coupure={edition} onClose={() => setEdition(null)} onDone={rafraichir} />}
      <DatalistsMotifs causes={motifs.causes} actions={motifs.actions} />
      {showImport && <ImportModal onClose={() => setShowImport(false)} onDone={rafraichir} />}
    </div>
  );
}

// ── Création ────────────────────────────────────────────────────────────────

function CoupureFormModal({ onClose, onDone, onOuvrirExistante }: {
  onClose: () => void; onDone: () => void;
  onOuvrirExistante?: (coupureId: string, siteId: string) => void;
}) {
  const { data: sites } = useQuery({
    queryKey: ['sites-all'],
    queryFn: () => api.get('/sites', { params: { all: 'true' } }).then((r) => r.data.data as { id: string; nom: string }[]),
    staleTime: 5 * 60_000,
  });
  // Même clé react-query que la page : la liste est déjà en cache, aucun appel
  // supplémentaire à l'ouverture de la modale.
  const motifs = useMotifsCoupure();
  const [siteId, setSiteId] = useState('');
  const [technos, setTechnos] = useState<Set<string>>(new Set(['SITE']));
  const [dateDebut, setDateDebut] = useState('');
  const [typeAlarme, setTypeAlarme] = useState('');
  const [frequence, setFrequence] = useState('');
  const [secteur, setSecteur] = useState('');
  const [cause, setCause] = useState('');
  const [technicien, setTechnicien] = useState('');
  const [observations, setObservations] = useState('');
  const [propagerAval, setPropagerAval] = useState(true);

  const { data: transmission } = useQuery({
    queryKey: ['site-transmission', siteId],
    queryFn: () => api.get(`/sites/${siteId}/transmission`).then((r) => r.data.data as { aval: { id: string; nom: string }[] }),
    enabled: !!siteId,
  });
  const nbAval = transmission?.aval.length ?? 0;
  // La propagation à l'aval n'a de sens que si le SITE ENTIER est tombé
  // (perte d'énergie → perte du lien de transmission). Une coupure partielle
  // (une techno down, site alimenté) laisse la transmission en service :
  // l'aval n'est pas menacé, on ne doit pas pouvoir lui créer des héritées.
  const siteEntier = technos.has('SITE') || ['2G', '3G', '4G', '5G'].every((t) => technos.has(t));

  const mutation = useMutation({
    mutationFn: () => api.post<{ data?: { avertissements?: string[] } }>('/coupures-reseau', {
      siteId,
      technologies: [...technos],
      propagerAval: siteEntier && nbAval > 0 && propagerAval,
      dateDebut,
      typeAlarme: typeAlarme || undefined,
      frequence: frequence || undefined,
      secteur: secteur || undefined,
      cause: cause || undefined,
      technicienContacte: technicien || undefined,
      observations: observations || undefined,
    }),
    onSuccess: (r) => {
      // Rattachements refusés (aval antérieur à la racine, aval déjà en
      // traitement terrain) : signalés APRÈS fermeture — sinon le NOC croit
      // l'événement unifié alors que des lignes restent séparées.
      for (const a of r.data?.data?.avertissements ?? []) toast(a, 'error');
      onDone(); onClose();
    },
  });

  const toggleTechno = (v: string) => {
    const next = new Set(v === 'SITE' ? [] : [...technos].filter((t) => t !== 'SITE'));
    if (technos.has(v)) next.delete(v); else next.add(v);
    if (next.size === 0) next.add('SITE');
    setTechnos(next.has('SITE') ? new Set(['SITE']) : next);
  };

  const errData = (mutation.error as { response?: { data?: { error?: string; details?: { coupureExistanteId?: string } } } } | null)?.response?.data;
  const errMsg = errData?.error;
  const coupureExistanteId = errData?.details?.coupureExistanteId;

  return (
    <Modal titre="Nouvelle coupure réseau" onClose={onClose}>
      <Field label="Site" required>
        <SearchSelect
          value={siteId}
          onChange={setSiteId}
          options={(sites ?? []).map((s) => ({ value: s.id, label: s.nom }))}
          placeholder="Rechercher un site…"
        />
      </Field>
      <Field label="Portée">
        <div className="flex flex-wrap gap-2">
          {TECHNOS.map((t) => (
            <button key={t.value} type="button" aria-pressed={technos.has(t.value)} onClick={() => toggleTechno(t.value)}
              className={`rounded-full border px-3 py-1 text-sm font-medium ${technos.has(t.value) ? 'border-[rgb(var(--brand))] bg-[rgb(var(--brand))] text-white' : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'}`}>
              {t.label}
            </button>
          ))}
        </div>
        <p className="mt-1 text-xs text-gray-500">« Site entier » = toutes les technologies down ; sinon une seule coupure combinée (ex. 2G/4G).</p>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Début de la coupure" required>
          <Input type="datetime-local" value={dateDebut} onChange={(e) => setDateDebut(e.target.value)} required />
        </Field>
        <Field label="Type d'alarme">
          <Select value={typeAlarme} onChange={(e) => setTypeAlarme(e.target.value)} options={TYPES_ALARME} placeholder="N/A" />
        </Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Fréquence / bande">
          <Input value={frequence} onChange={(e) => setFrequence(e.target.value)} placeholder="ex. L800, U900" />
        </Field>
        <Field label="Secteur">
          <Input value={secteur} onChange={(e) => setSecteur(e.target.value)} placeholder="ex. S2" />
        </Field>
      </div>
      <Field label="Cause constatée">
        <Input list="motifs-cause" value={cause} onChange={(e) => setCause(e.target.value)} placeholder="ex. Coupure de l'énergie solaire" />
        <SuggestionsMotifs champ="cause" valeurs={motifs.causes} valeur={cause} onChoisir={setCause} />
      </Field>
      <Field label="Technicien contacté"><TechnicienContacte siteId={siteId} value={technicien} onChange={setTechnicien} /></Field>
      <Field label="Observations"><Textarea value={observations} onChange={(e) => setObservations(e.target.value)} rows={2} /></Field>
      {siteEntier && nbAval > 0 && (
        <label className="mb-2 flex cursor-pointer items-start gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
          <input type="checkbox" checked={propagerAval} onChange={(e) => setPropagerAval(e.target.checked)} className="mt-0.5 h-4 w-4 rounded border-amber-300" />
          <span>Ce site alimente <b>{nbAval} site(s)</b> en transmission ({transmission!.aval.slice(0, 5).map((s) => s.nom).join(', ')}{nbAval > 5 ? '…' : ''}) - <b>propager la coupure</b> : l&apos;aval déjà détecté coupé est rattaché, les sites <b>sans identifiant réseau</b> (invisibles de la détection automatique) reçoivent une héritée ; un site visible encore émetteur (batteries) se rattachera de lui-même à sa chute réelle.</span>
        </label>
      )}
      {errMsg && (
        <div className="rounded-lg bg-red-50 p-3">
          <p className="text-sm text-red-700">{errMsg}</p>
          {coupureExistanteId && onOuvrirExistante && (
            <button type="button"
              onClick={() => onOuvrirExistante(coupureExistanteId, siteId)}
              className="mt-2 rounded-lg bg-[rgb(var(--brand))] px-3 py-1.5 text-sm font-medium text-white hover:bg-[#16345a]">
              Ouvrir la coupure en cours de ce site →
            </button>
          )}
        </div>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-lg px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50">Annuler</button>
        <Button onClick={() => mutation.mutate()} disabled={!siteId || !dateDebut || mutation.isPending}>
          {mutation.isPending ? 'Enregistrement…' : 'Déclarer la coupure'}
        </Button>
      </div>
    </Modal>
  );
}

// ── Édition / clôture ───────────────────────────────────────────────────────

function CoupureEditModal({ coupure, onClose, onDone }: { coupure: Coupure; onClose: () => void; onDone: () => void }) {
  const motifs = useMotifsCoupure();
  const { data: session } = useSession();
  const role = (session?.user as { role?: string })?.role ?? '';
  const toLocal = (iso?: string | null) => (iso ? new Date(iso).toISOString().slice(0, 16) : '');
  const [dateDebut, setDateDebut] = useState(toLocal(coupure.dateDebut));
  const [dateFin, setDateFin] = useState(toLocal(coupure.dateFin));
  const [cause, setCause] = useState(coupure.cause ?? '');
  const [actions, setActions] = useState(coupure.actions ?? '');
  const [typeAlarme, setTypeAlarme] = useState(coupure.typeAlarme === 'NA' ? '' : coupure.typeAlarme ?? '');
  const [intervenants, setIntervenants] = useState(coupure.intervenants ?? '');
  const [technicienContacte, setTechnicienContacte] = useState(coupure.technicienContacte ?? '');
  const [frequence, setFrequence] = useState(coupure.frequence ?? '');
  const [secteur, setSecteur] = useState(coupure.secteur ?? '');
  const [observations, setObservations] = useState(coupure.observations ?? '');
  const [causeCategorie, setCauseCategorie] = useState(coupure.causeCategorie ?? '');
  // Qualification NOC : l'OSS ne voit que l'eNodeB et classe « Site entier » —
  // quand seules certaines technologies sont tombées, l'opérateur requalifie
  // ici. MULTI-sélection → UNE seule ligne à valeur combinée (« 2G/4G »),
  // le format du rapport NOC.
  const [technos, setTechnos] = useState<Set<string>>(
    new Set(coupure.technologie === 'SITE' ? ['SITE'] : coupure.technologie.split('/'))
  );
  const siteEntier = technos.has('SITE');
  const technoCanonique = siteEntier ? 'SITE' : ['2G', '3G', '4G', '5G'].filter((t) => technos.has(t)).join('/');
  const toggleTechno = (v: string) => {
    setTechnos((prev) => {
      if (v === 'SITE') return new Set(['SITE']);
      const next = new Set([...prev].filter((t) => t !== 'SITE'));
      if (next.has(v)) next.delete(v); else next.add(v);
      return next.size ? next : new Set(['SITE']);
    });
  };
  const [cloturerHeritees, setCloturerHeritees] = useState(true);
  // Champ du RAPPORT encore vide (racine seulement) : bord ambre — le modal
  // s'ouvre en montrant quoi remplir, en écho au badge « à compléter » de la
  // liste. La surbrillance s'éteint dès la frappe.
  const estRacine = coupure.origine !== 'HERITEE';
  const aCompleter = (v: string) => estRacine && !v.trim() ? 'border-amber-400 bg-amber-50' : undefined;
  const nbHeritees = coupure._count?.heritees ?? 0;
  // Retirer la date de fin d'une coupure clôturée = réouverture : l'incident
  // lié (s'il a été résolu) sera rouvert côté serveur et le prestataire notifié.
  const reouverture = !!coupure.dateFin && !dateFin;

  // MODIFIÉ OU NON : « Enregistrer » restait actif même sans la moindre
  // retouche, et chaque clic écrivait une ligne d'audit. L'historique des
  // actions se remplissait de modifications qui n'en étaient pas, au point de
  // noyer les vraies. On compare donc l'état du formulaire à la coupure telle
  // qu'elle a été chargée. `cloturerHeritees` n'entre PAS dans la comparaison :
  // c'est une option de la clôture, pas une valeur de la coupure — elle ne
  // prend son sens que si une date de fin est posée.
  const inchange =
    dateDebut === toLocal(coupure.dateDebut)
    && dateFin === toLocal(coupure.dateFin)
    && technoCanonique === coupure.technologie
    && cause === (coupure.cause ?? '')
    && actions === (coupure.actions ?? '')
    && typeAlarme === (coupure.typeAlarme === 'NA' ? '' : coupure.typeAlarme ?? '')
    && intervenants === (coupure.intervenants ?? '')
    && technicienContacte === (coupure.technicienContacte ?? '')
    && frequence === (coupure.frequence ?? '')
    && secteur === (coupure.secteur ?? '')
    && observations === (coupure.observations ?? '')
    && causeCategorie === (coupure.causeCategorie ?? '');

  const mutation = useMutation({
    mutationFn: () => api.put(`/coupures-reseau/${coupure.id}`, {
      // Début envoyé seulement s'il a été corrigé (l'audit trace l'ancien).
      ...(dateDebut && dateDebut !== toLocal(coupure.dateDebut) ? { dateDebut } : {}),
      // Technologies envoyées seulement si la qualification change — le
      // serveur recompose la valeur combinée en ordre canonique.
      ...(technoCanonique !== coupure.technologie ? { technologies: [...technos] } : {}),
      dateFin: dateFin || null,
      // Hors « Site entier », la cascade n'a plus de sens : les héritées sont
      // les pannes d'AUTRES sites - on ne les clôture jamais depuis une
      // coupure devenue partielle.
      cloturerHeritees: siteEntier ? cloturerHeritees : false,
      cause: cause || null,
      actions: actions || null,
      typeAlarme: typeAlarme || null,
      intervenants: intervenants || null,
      technicienContacte: technicienContacte || null,
      frequence: frequence || null,
      secteur: secteur || null,
      observations: observations || null,
      causeCategorie: causeCategorie || null,
    }),
    onSuccess: () => { onDone(); onClose(); },
  });
  const errMsg = (mutation.error as { response?: { data?: { error?: string } } } | null)?.response?.data?.error;

  // Saisie erronée : suppression réservée à l'ADMIN pour les AUTO ; le NOC et
  // le manager ne suppriment que les coupures saisies à la main.
  // Une détection requalifiée en secteur/fréquence porte une qualification
  // HUMAINE et non plus celle de l'OSS : elle se supprime comme une saisie
  // manuelle. Reste réservée à l'ADMIN la détection AUTO encore pilotée par
  // l'OSS (site entier), qui décrit l'état réel du réseau.
  const requalifiee = coupure.source === 'OSS' && coupure.technologie !== 'SITE';
  const peutSupprimer = role === 'ADMIN'
    || (['NOC', 'MANAGER'].includes(role) && (coupure.source === 'MANUEL' || requalifiee));
  // DÉTACHER DE L'AMONT : réservé au NOC (et à l'administrateur) — c'est lui
  // qui qualifie, pas le pilotage. Le classement automatique absorbe un aval
  // tombé jusqu'à une heure AVANT sa racine (fenêtre voulue : en coupure
  // d'énergie régionale l'aval tombe le premier, sa batterie étant plus
  // petite). Quand cette fenêtre se trompe, seul un humain peut trancher.
  // Après clôture aussi : un rattachement erroné doit pouvoir se défaire, et
  // l'imputation d'une cause se corrige souvent une fois la panne passée.
  const peutDetacher = ['NOC', 'ADMIN'].includes(role) && coupure.origine === 'HERITEE';
  const [motifDetache, setMotifDetache] = useState('');
  const detacher = useMutation({
    mutationFn: () => api.post(`/coupures-reseau/${coupure.id}/detacher-amont`, { motif: motifDetache }),
    onSuccess: () => { onDone(); onClose(); },
  });
  const errDetache = (detacher.error as { response?: { data?: { error?: string } } } | null)?.response?.data?.error;
  // RATTACHER À UN AMONT : la réciproque du détachement. Même réserve au NOC.
  // Ne s'affiche pas sur une héritée (elle l'est déjà). Une coupure CLÔTURÉE se
  // rattache aussi : c'est le cas du NOC qui comprend après coup qu'un site
  // n'était qu'un écho de la panne amont. L'API ne propose que des amonts dont
  // la période recouvre la sienne — la liste est donc vide quand rien ne colle.
  const peutRattacher = ['NOC', 'ADMIN'].includes(role) && coupure.origine !== 'HERITEE';
  const [amontChoisi, setAmontChoisi] = useState('');
  const amonts = useQuery<Array<{ id: string; technologie: string; dateDebut: string; dateFin: string | null; site?: { nom?: string } }>>({
    queryKey: ['amonts-possibles', coupure.id],
    queryFn: async () => (await api.get(`/coupures-reseau/${coupure.id}/amonts-possibles`)).data.data,
    enabled: peutRattacher,
  });
  const rattacher = useMutation({
    mutationFn: () => api.post(`/coupures-reseau/${coupure.id}/rattacher-amont`, { coupureOrigineId: amontChoisi }),
    onSuccess: () => { onDone(); onClose(); },
  });
  const errRattache = (rattacher.error as { response?: { data?: { error?: string } } } | null)?.response?.data?.error;
  const [confirmerSuppression, setConfirmerSuppression] = useState(false);
  const suppression = useMutation({
    mutationFn: () => api.delete(`/coupures-reseau/${coupure.id}`),
    onSuccess: () => { onDone(); onClose(); },
  });
  const errSuppr = (suppression.error as { response?: { data?: { error?: string } } } | null)?.response?.data?.error;

  return (
    <Modal titre={`${coupure.site?.nom ?? 'Coupure'} · ${coupure.technologie === 'SITE' ? 'Site entier' : coupure.technologie}`} onClose={onClose}>
      {/* La prise en charge (racine amont, aval hérité, incident) est la
          mécanique du régime SITE ENTIER : dès que la pastille le quitte,
          elle disparaît - proposer de « déclencher le terrain » sur une
          coupure requalifiée partielle serait contradictoire. */}
      {coupure.source === 'OSS' && !coupure.priseEnChargePar && !coupure.dateFin && siteEntier && (
        <PriseEnChargeBloc coupureId={coupure.id} siteId={coupure.siteId} technicienInitial={coupure.technicienContacte} onDone={onDone} />
      )}
      {/* Détection auto DÉJÀ RÉTABLIE, jamais adoptée : plus rien à envoyer sur
          le terrain, mais on peut la VALIDER a posteriori pour qu'elle compte
          dans la disponibilité (silencieux : aucun incident, aucun SMS). */}
      {coupure.source === 'OSS' && !coupure.priseEnChargePar && !!coupure.dateFin && (
        <ValidationClotureeBloc coupureId={coupure.id} siteId={coupure.siteId} technicienInitial={coupure.technicienContacte} onDone={onDone} />
      )}
      {peutDetacher && (
        <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm">
          <p className="font-semibold text-amber-900">Cette coupure est rattachée à une panne amont.</p>
          <p className="mt-1 text-xs text-amber-900">
            Si ce site est en réalité tombé pour <b>sa propre cause</b>, détachez-le : il redevient une coupure racine,
            garde son heure de début, et entre dans « à qualifier ». Tant qu&apos;il reste rattaché, sa cause est
            imputée à l&apos;amont et il échappe aux compteurs du NOC.
            {coupure.dateFin && <> Cette coupure est <b>clôturée</b> : le détachement ne touche ni son début, ni sa fin,
            ni sa durée - seulement l&apos;imputation de sa cause.</>}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input aria-label="Motif (ex. vol de batterie constaté sur place)"
              value={motifDetache}
              onChange={(e) => setMotifDetache(e.target.value)}
              placeholder="Motif (ex. vol de batterie constaté sur place)"
              className="min-w-[240px] flex-1 rounded-lg border border-amber-300 px-2 py-1 text-xs"
            />
            <button
              onClick={() => detacher.mutate()}
              disabled={detacher.isPending}
              className="rounded-lg bg-amber-700 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
            >
              {detacher.isPending ? 'Détachement…' : "Détacher de l'amont"}
            </button>
          </div>
          {errDetache && <p className="mt-1 text-xs font-medium text-red-700">{errDetache}</p>}
        </div>
      )}
      {peutRattacher && (amonts.data?.length ?? 0) > 0 && (
        <div className="mb-4 rounded-xl border border-indigo-200 bg-indigo-50 p-3 text-sm">
          <p className="font-semibold text-indigo-900">
            {coupure.dateFin ? 'Une panne amont recouvre cette coupure.' : 'Une panne est ouverte en amont de ce site.'}
          </p>
          <p className="mt-1 text-xs text-indigo-900">
            Si cette coupure n&apos;est en réalité qu&apos;une conséquence de cette panne amont, rattachez-la : elle
            cessera de compter comme une cause propre et suivra le sort de sa racine.
            {coupure.dateFin
              ? <> Cette coupure est <b>clôturée</b> : le rattachement ne touche ni ses horaires ni sa durée - il corrige
                  l&apos;imputation de sa cause, donc les compteurs du NOC et l&apos;analyse des pannes.</>
              : null}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select aria-label="Site amont en cause"
              value={amontChoisi}
              onChange={(e) => setAmontChoisi(e.target.value)}
              className="min-w-[240px] flex-1 rounded-lg border border-indigo-300 px-2 py-1 text-xs"
            >
              <option value="">Choisir la coupure amont…</option>
              {amonts.data!.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.site?.nom ?? 'Site amont'} · {a.technologie === 'SITE' ? 'Site entier' : a.technologie} ·{' '}
                  {a.dateFin ? `${fmtDateTime(a.dateDebut)} → ${fmtDateTime(a.dateFin)}` : `depuis ${fmtDateTime(a.dateDebut)}`}
                </option>
              ))}
            </select>
            <button
              onClick={() => rattacher.mutate()}
              disabled={!amontChoisi || rattacher.isPending}
              className="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {rattacher.isPending ? 'Rattachement…' : "Rattacher à l'amont"}
            </button>
          </div>
          {errRattache && <p className="mt-1 text-xs font-medium text-red-700">{errRattache}</p>}
        </div>
      )}
      {coupure.priseEnChargePar && (
        <AnnulationPriseEnChargeBloc coupureId={coupure.id} priseEnChargePar={coupure.priseEnChargePar} onDone={onDone} />
      )}
      {/* Coupure prise en charge, encore en cours, sans incident : le NOC peut
          l'envoyer au terrain quand le dépannage à distance n'a rien donné. */}
      {coupure.priseEnChargePar && !coupure.dateFin && !coupure.incident && coupure.origine !== 'HERITEE' && (
        <EscaladeTerrainBloc coupureId={coupure.id} siteEntier={coupure.technologie === 'SITE'} onDone={onDone} />
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label="Début">
          <Input type="datetime-local" value={dateDebut} onChange={(e) => setDateDebut(e.target.value)} />
        </Field>
        <Field label="Rétablissement">
          <Input type="datetime-local" value={dateFin} onChange={(e) => setDateFin(e.target.value)} />
        </Field>
      </div>
      <Field label="Technologie">
        <div className="flex flex-wrap gap-2">
          {TECHNOS.map((t) => (
            <button key={t.value} type="button" aria-pressed={technos.has(t.value)} onClick={() => toggleTechno(t.value)}
              className={`rounded-full border px-3 py-1 text-sm font-medium ${technos.has(t.value) ? 'border-[rgb(var(--brand))] bg-[rgb(var(--brand))] text-white' : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'}`}>
              {t.label}
            </button>
          ))}
        </div>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Fréquence / bande">
          <Input value={frequence} onChange={(e) => setFrequence(e.target.value)} placeholder="ex. L800, U900" />
        </Field>
        <Field label="Secteur">
          <Input value={secteur} onChange={(e) => setSecteur(e.target.value)} placeholder="ex. S2" />
        </Field>
      </div>
      {coupure.technologie === 'SITE' && !siteEntier && (
        <p className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Requalifier hors « Site entier » : la coupure devient <b>partielle</b> ({technoCanonique}) et ne
          compte plus que contre {technos.size > 1 ? 'ces technologies' : 'cette technologie'}.
          {coupure.incident ? " L'incident lié passe automatiquement en MAJEUR, son libellé est corrigé et le technicien assigné est prévenu." : ''}
          {nbHeritees > 0 ? ` Les ${nbHeritees} héritée(s) restent rattachées et ne seront PAS clôturées en cascade - supprimez celles qui n'ont pas lieu d'être.` : ''}
        </p>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label="Type d'alarme">
          <Select value={typeAlarme} onChange={(e) => setTypeAlarme(e.target.value)} options={TYPES_ALARME} placeholder="N/A" className={aCompleter(typeAlarme)} />
        </Field>
        <Field label="Intervenant(s)"><Input value={intervenants} onChange={(e) => setIntervenants(e.target.value)} /></Field>
      </div>
      <Field label="Technicien contacté">
        <TechnicienContacte siteId={coupure.siteId} value={technicienContacte} onChange={setTechnicienContacte} placeholder="Qui a été appelé pour cette coupure" />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Cause">
          <Input list="motifs-cause" value={cause} onChange={(e) => setCause(e.target.value)} className={aCompleter(cause)} />
          <SuggestionsMotifs champ="cause" valeurs={motifs.causes} valeur={cause} onChoisir={setCause} />
        </Field>
        <Field label="Classement (actif/passif)">
          <Select
            value={causeCategorie}
            className={aCompleter(causeCategorie)}
            onChange={(e) => setCauseCategorie(e.target.value)}
            options={[
              { value: 'ACTIF', label: 'Actif - radio/transmission' },
              { value: 'PASSIF', label: 'Passif - énergie/environnement' },
            ]}
            placeholder="(non classé)"
          />
        </Field>
      </div>
      <Field label="Actions effectuées">
        <Input list="motifs-action" value={actions} onChange={(e) => setActions(e.target.value)} placeholder="ex. Rétablissement de l'énergie solaire" className={aCompleter(actions)} />
        <SuggestionsMotifs champ="action" valeurs={motifs.actions} valeur={actions} onChoisir={setActions} />
      </Field>
      <Field label="Observations"><Textarea value={observations} onChange={(e) => setObservations(e.target.value)} rows={2} /></Field>
      {coupure.incident && (
        <p className="mb-2 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
          Incident lié : <b>{coupure.incident.reference ?? coupure.incident.id.slice(0, 8)}</b> ({coupure.incident.statut})
          {reouverture && <span className="text-amber-700"> - la réouverture rouvrira cet incident et notifiera le prestataire.</span>}
        </p>
      )}
      {nbHeritees > 0 && dateFin && siteEntier && (
        <label className="mb-2 flex cursor-pointer items-start gap-2 rounded-lg bg-[rgb(var(--brand-tint))] p-3 text-sm text-[rgb(var(--brand))]">
          <input type="checkbox" checked={cloturerHeritees} onChange={(e) => setCloturerHeritees(e.target.checked)} className="mt-0.5 h-4 w-4 rounded" />
          <span>Clôturer aussi les <b>{nbHeritees} coupure(s) héritée(s)</b> des sites en aval (même heure de rétablissement).</span>
        </label>
      )}
      {errMsg && <p className="text-sm text-red-600">{errMsg}</p>}
      {errSuppr && <p className="text-sm text-red-600">{errSuppr}</p>}
      <HistoriqueBloc coupureId={coupure.id} />
      {confirmerSuppression ? (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3">
          <p className="text-sm text-red-800">
            Supprimer définitivement cette coupure{nbHeritees > 0 ? <> et ses <b>{nbHeritees} coupure(s) héritée(s)</b></> : null} ?
            Elle disparaîtra des rapports et du calcul de disponibilité
            {coupure.incident ? ' ; l’incident lié sera résolu s’il ne reste plus de coupure ouverte' : ''}.
          </p>
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" onClick={() => setConfirmerSuppression(false)} className="rounded-lg px-3 py-1.5 text-sm font-medium text-gray-600 hover:bg-white">Garder</button>
            <button type="button" onClick={() => suppression.mutate()} disabled={suppression.isPending}
              className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50">
              {suppression.isPending ? 'Suppression…' : 'Supprimer définitivement'}
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-4 flex items-center justify-between gap-2">
          {peutSupprimer ? (
            <button type="button" onClick={() => setConfirmerSuppression(true)}
              className="text-xs font-medium text-red-600 hover:underline">
              Supprimer (saisie erronée)
            </button>
          ) : <span />}
          <div className="flex gap-2">
            <button type="button" onClick={onClose} className="rounded-lg px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50">Annuler</button>
            <Button onClick={() => mutation.mutate()} disabled={mutation.isPending || inchange}
              title={inchange ? 'Aucune modification à enregistrer' : undefined}>
              {mutation.isPending ? 'Enregistrement…' : dateFin ? 'Clôturer la coupure' : 'Enregistrer'}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

// ── Historique des actions sur la coupure ───────────────────────────────────
// Chaque ligne du rapport doit pouvoir répondre à « qui a fait quoi, quand » :
// déclaration, prise en charge, requalification, clôture, réouverture… servies
// depuis les traces d'audit (celles de la ligne + celles de sa racine).

function HistoriqueBloc({ coupureId }: { coupureId: string }) {
  const { data: entrees, isLoading } = useQuery({
    queryKey: ['coupure-historique', coupureId],
    queryFn: () => api.get(`/coupures-reseau/${coupureId}/historique`).then(
      (r) => r.data.data as { date: string; par: string; libelle: string }[]
    ),
  });
  const fmtDH = (iso: string) => new Date(iso).toLocaleString('fr-FR', {
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  return (
    <div className="mt-4 border-t border-gray-100 pt-3">
      <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">Historique</p>
      {isLoading && <p className="text-xs text-gray-500">Chargement…</p>}
      {entrees && entrees.length === 0 && (
        <p className="text-xs text-gray-500">
          Aucune action tracée - les lignes issues d&apos;un import de rapport n&apos;ont pas d&apos;historique individuel avant leur première action.
        </p>
      )}
      {entrees && entrees.length > 0 && (
        <ul className="space-y-1.5">
          {entrees.map((e, i) => (
            <li key={i} className="flex items-baseline gap-2 text-xs">
              <span className="shrink-0 tabular-nums text-gray-500">{fmtDH(e.date)}</span>
              <span className="text-gray-700">{e.libelle}</span>
              <span className="shrink-0 text-gray-500">· {e.par}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Prise en charge d'une détection AUTO ────────────────────────────────────
// Le NOC adopte l'événement ; le serveur remonte la chaîne de transmission :
// si un site AMONT est aussi coupé, c'est lui la racine - les coupures aval
// (dont celle-ci) sont reclassées héritées et la liste retombe à un événement.

function PriseEnChargeBloc({ coupureId, siteId, technicienInitial, onDone }: { coupureId: string; siteId?: string; technicienInitial?: string | null; onDone: () => void }) {
  // Le NOC appelle un technicien PENDANT qu'il adopte l'événement : la saisie
  // est ici, pas seulement dans le formulaire d'édition (elle y reste
  // corrigeable). Laisser vide n'efface jamais une valeur déjà enregistrée.
  const [technicien, setTechnicien] = useState(technicienInitial ?? '');
  const [resultat, setResultat] = useState<{
    racineSiteNom: string; estRacine: boolean; heriteesReclassees: number; heriteesCreees: number; priseEnChargePar: string;
    incident?: { id: string; reference: string | null; reutilise: boolean } | null;
  } | null>(null);
  const mutation = useMutation({
    // creerAvalManquant toujours vrai : depuis la règle « aveugles uniquement »
    // côté serveur, c'est l'action juste dans tous les cas (rien si le parc est
    // 100 % NodeID, exactement ce qu'il faut si un site aveugle apparaît) — ce
    // n'est plus une décision humaine, la case a été retirée du modal.
    // Terrain déclenché SYSTÉMATIQUEMENT (demande exploitant) : la prise en
    // charge EST la confirmation humaine — si le NOC adopte, la panne est
    // réelle. Incident réutilisé s'il en existe un (pas de double SMS), et la
    // résolution automatique prévient les techniciens si le site se rétablit
    // seul. L'API accepte toujours creerIncident:false pour d'autres usages.
    mutationFn: () => api.post(`/coupures-reseau/${coupureId}/prise-en-charge`, {
      creerAvalManquant: true, creerIncident: true, technicienContacte: technicien || undefined,
    }).then((r) => r.data.data),
    onSuccess: (d) => { setResultat(d); onDone(); },
  });
  const errMsg = (mutation.error as { response?: { data?: { error?: string } } } | null)?.response?.data?.error;

  return (
    <div className="mb-3 rounded-lg bg-indigo-50 p-3 text-sm text-indigo-900">
      {resultat ? (
        <p>
          <CheckCircle2 size={14} className="mr-1 inline text-emerald-700" />
          Pris en charge par <b>{resultat.priseEnChargePar}</b> - racine : <b>{resultat.racineSiteNom}</b>
          {!resultat.estRacine && <span className="text-amber-700"> (panne amont détectée : cette coupure devient héritée)</span>}
          {resultat.heriteesReclassees > 0 && <> · <b>{resultat.heriteesReclassees}</b> coupure(s) aval reclassée(s) héritée(s)</>}
          {resultat.heriteesCreees > 0 && <> · <b>{resultat.heriteesCreees}</b> héritée(s) créée(s) pour l&apos;aval sans détection</>}
          {resultat.incident && (
            <span className="text-red-700">
              {' '}· incident <b>{resultat.incident.reference ?? resultat.incident.id.slice(0, 8)}</b>
              {resultat.incident.reutilise ? ' rattaché (déjà ouvert sur ce site)' : ' créé - SMS envoyés et intervention terrain déclenchée'}
            </span>
          )}
        </p>
      ) : (
        <>
          <p className="mb-2">
            Détection automatique <b>non prise en charge</b>. La prise en charge fait entrer
            l&apos;événement au rapport NOC et analyse la topologie : racine amont, aval reclassé en
            héritées - une seule panne, une seule ligne.
          </p>
          <p className="mb-2 rounded-md bg-red-50 p-2 text-xs text-red-800">
            <b>Le terrain sera déclenché</b> : incident de sévérité critique sur la racine,
            <b> SMS réels aux contacts passifs du lot</b> + notification aux techniciens.
            Incident déjà ouvert sur ce site : la coupure y est rattachée, sans nouveau SMS.
          </p>
          <div className="mb-2">
            <label id="champ-technicien-contacte-facultatif-label" htmlFor="champ-technicien-contacte-facultatif" className="mb-1 block text-xs font-medium text-indigo-900">Technicien contacté <span className="font-normal text-indigo-600">(facultatif)</span></label>
            <TechnicienContacte id="champ-technicien-contacte-facultatif" siteId={siteId} value={technicien} onChange={setTechnicien} />
          </div>
          <Button onClick={() => mutation.mutate()} disabled={mutation.isPending}>
            {mutation.isPending ? 'Analyse de la topologie…' : 'Prendre en charge (analyse amont/aval)'}
          </Button>
          {errMsg && <p className="mt-2 text-xs text-red-600">{errMsg}</p>}
        </>
      )}
    </div>
  );
}

// ── Validation a posteriori d'une détection auto déjà rétablie ──────────────
// Silencieuse : fait entrer l'événement clôturé au rapport de disponibilité
// sans rien déclencher (pas d'incident, pas de SMS). Le serveur refuse en
// dessous d'une durée minimale (anti micro-battement OSS).
function ValidationClotureeBloc({ coupureId, siteId, technicienInitial, onDone }: { coupureId: string; siteId?: string; technicienInitial?: string | null; onDone: () => void }) {
  const [technicien, setTechnicien] = useState(technicienInitial ?? '');
  const [resultat, setResultat] = useState<{ lignesValidees: number; dureeMin: number; priseEnChargePar: string } | null>(null);
  const mutation = useMutation({
    mutationFn: () => api.post(`/coupures-reseau/${coupureId}/prise-en-charge`, {
      technicienContacte: technicien || undefined,
    }).then((r) => r.data.data),
    onSuccess: (d) => { setResultat(d); onDone(); },
  });
  const errMsg = (mutation.error as { response?: { data?: { error?: string } } } | null)?.response?.data?.error;

  return (
    <div className="mb-3 rounded-lg bg-slate-50 p-3 text-sm text-slate-800">
      {resultat ? (
        <p>
          <CheckCircle2 size={14} className="mr-1 inline text-emerald-700" />
          Validée pour la disponibilité par <b>{resultat.priseEnChargePar}</b> · durée <b>{resultat.dureeMin} min</b>
          {resultat.lignesValidees > 1 && <> · <b>{resultat.lignesValidees}</b> ligne(s) comptée(s)</>}
        </p>
      ) : (
        <>
          <p className="mb-2">
            Détection automatique <b>déjà rétablie</b> et <b>non prise en charge</b> : elle n&apos;entre pas
            dans la disponibilité. La valider la fait <b>compter a posteriori</b> - sans rien déclencher
            (aucun incident, aucun SMS, c&apos;est terminé).
          </p>
          <div className="mb-2">
            <label id="champ-technicien-contacte-lot-label" htmlFor="champ-technicien-contacte-lot" className="mb-1 block text-xs font-medium text-slate-700">Technicien contacté <span className="font-normal text-slate-600">(facultatif)</span></label>
            <TechnicienContacte id="champ-technicien-contacte-lot" siteId={siteId} value={technicien} onChange={setTechnicien} />
          </div>
          <Button variant="secondary" onClick={() => mutation.mutate()} disabled={mutation.isPending}>
            {mutation.isPending ? 'Validation…' : 'Valider (compter dans la disponibilité)'}
          </Button>
          {errMsg && <p className="mt-2 text-xs text-red-600">{errMsg}</p>}
        </>
      )}
    </div>
  );
}

// ── Escalade terrain d'une coupure prise en charge ──────────────────────────
// Geste MANUEL et assumé : une coupure partielle se répare le plus souvent à
// distance (reset, reconfiguration). Quand ce n'est pas le cas, ce bouton crée
// l'incident (MAJEUR pour une partielle, CRITIQUE pour un site entier) et
// prévient le terrain - SMS aux contacts passifs + push aux techniciens.

function EscaladeTerrainBloc({ coupureId, siteEntier, onDone }: {
  coupureId: string; siteEntier: boolean; onDone: () => void;
}) {
  const [ref, setRef] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: () => api.post(`/coupures-reseau/${coupureId}/escalader-terrain`).then((r) => r.data.data),
    onSuccess: (d: { reference?: string | null }) => { setRef(d?.reference ?? '-'); onDone(); },
  });
  const errMsg = (mutation.error as { response?: { data?: { error?: string } } } | null)?.response?.data?.error;

  return (
    <div className="mb-3 rounded-lg bg-orange-50 px-3 py-2 text-xs text-orange-900">
      {ref ? (
        <p>Incident <b>{ref}</b> ouvert - SMS et notification partis au terrain.</p>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p>
            {siteEntier
              ? 'Aucun incident terrain sur cette coupure.'
              : "Dépannage à distance sans succès ? Envoyez quelqu'un sur place."}
          </p>
          <button type="button" onClick={() => mutation.mutate()} disabled={mutation.isPending}
            title={siteEntier
              ? 'Crée un incident CRITIQUE, notifie les contacts passifs et les techniciens du lot.'
              : 'Crée un incident MAJEUR (le site reste alimenté), notifie les contacts passifs et les techniciens du lot.'}
            className="font-medium text-orange-700 hover:underline disabled:opacity-50">
            {mutation.isPending ? 'Envoi…' : 'Envoyer au terrain'}
          </button>
          {errMsg && <p className="w-full text-red-600">{errMsg}</p>}
        </div>
      )}
    </div>
  );
}

// ── Annulation d'une prise en charge erronée ────────────────────────────────
// Défait proprement l'adoption : héritées fabriquées supprimées, héritées
// reclassées redevenues locales, estampille retirée - le NOC peut refaire
// l'analyse depuis la bonne coupure.

function AnnulationPriseEnChargeBloc({ coupureId, priseEnChargePar, onDone }: {
  coupureId: string; priseEnChargePar: string; onDone: () => void;
}) {
  const [resultat, setResultat] = useState<{ heriteesSupprimees: number; heriteesRedeclassees: number } | null>(null);
  const mutation = useMutation({
    mutationFn: () => api.post(`/coupures-reseau/${coupureId}/annuler-prise-en-charge`).then((r) => r.data.data),
    onSuccess: (d) => { setResultat(d); onDone(); },
  });
  const errMsg = (mutation.error as { response?: { data?: { error?: string } } } | null)?.response?.data?.error;

  return (
    <div className="mb-3 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
      {resultat ? (
        <p className="text-amber-800">
          Prise en charge <b>annulée</b> - {resultat.heriteesSupprimees > 0 && <>{resultat.heriteesSupprimees} héritée(s) fabriquée(s) supprimée(s) · </>}
          {resultat.heriteesRedeclassees} coupure(s) redevenue(s) locale(s). Refaites l&apos;analyse depuis la bonne coupure.
        </p>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p>Prise en charge par <b>{priseEnChargePar}</b>.</p>
          <button type="button" onClick={() => mutation.mutate()} disabled={mutation.isPending}
            title="Erreur d'adoption : supprime les héritées fabriquées, re-déclasse les autres en locales, retire l'estampille."
            className="font-medium text-red-600 hover:underline disabled:opacity-50">
            {mutation.isPending ? 'Annulation…' : 'Annuler la prise en charge'}
          </button>
          {errMsg && <p className="w-full text-red-600">{errMsg}</p>}
        </div>
      )}
    </div>
  );
}

// ── Import du rapport NOC ───────────────────────────────────────────────────

interface ImportResult {
  lignes: number; crees: number; doublonsIgnores: number;
  clotureesParImport?: number;
  dejaCouvertesParDetection?: number;
  incidentsResolus?: number;
  heriteesDetectees?: number;
  incidentsCrees?: number;
  sitesNonApparies: { site: string; lignes: number }[];
  erreurs: { feuille: string; ligne: number; message: string }[];
}

function ImportModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const mutation = useMutation({
    mutationFn: async () => {
      const form = new FormData();
      form.append('file', file as File);
      const r = await api.post('/coupures-reseau/import', form);
      return r.data.data as ImportResult;
    },
    onSuccess: onDone,
  });
  const result = mutation.data;
  const errMsg = (mutation.error as { response?: { data?: { error?: string } } } | null)?.response?.data?.error;

  return (
    <Modal titre="Importer le rapport de supervision" onClose={onClose}>
      <p className="mb-3 text-sm text-gray-600">
        Fichier <b>.xlsx</b> du NOC - seul l&apos;onglet des événements est repris.
        Ré-importer le même rapport ne crée pas de doublons.
      </p>
      <input aria-label="Fichier à importer" type="file" accept=".xlsx" onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        className="mb-3 block w-full text-sm text-gray-600 file:mr-3 file:rounded-lg file:border-0 file:bg-[rgb(var(--brand))] file:px-4 file:py-2 file:text-sm file:font-medium file:text-white hover:file:bg-[#16345a]" />
      {errMsg && <p className="mb-2 text-sm text-red-600">{errMsg}</p>}
      {result && (
        <div className="mb-3 rounded-lg bg-gray-50 p-3 text-sm">
          <p className="flex items-center gap-1.5 font-medium text-emerald-700"><CheckCircle2 size={15} /> {result.crees} coupure(s) créée(s) · {result.doublonsIgnores} déjà connue(s) sur {result.lignes} lignes</p>
          {(result.dejaCouvertesParDetection ?? 0) > 0 && (
            <p className="mt-1 text-indigo-700">
              {result.dejaCouvertesParDetection} ligne(s) site entier sautée(s) : la panne est déjà suivie par la détection AUTO (une seule coupure ouverte par site).
            </p>
          )}
          {(result.clotureesParImport ?? 0) > 0 && (
            <p className="mt-1 text-emerald-700">{result.clotureesParImport} coupure(s) ouverte(s) clôturée(s) par le rapport (apurement).</p>
          )}
          {(result.incidentsResolus ?? 0) > 0 && (
            <p className="mt-1 text-emerald-700">
              {result.incidentsResolus} incident(s) résolu(s) automatiquement - sites rétablis sans intervention terrain.
            </p>
          )}
          {(result.heriteesDetectees ?? 0) > 0 && (
            <p className="mt-1 text-purple-700">{result.heriteesDetectees} coupure(s) reclassée(s) « héritée(s) » via la topologie (impact d&apos;une panne amont - pas d&apos;incident ni d&apos;imputation aval).</p>
          )}
          {(result.incidentsCrees ?? 0) > 0 && (
            <p className="mt-1 text-[rgb(var(--brand))]">{result.incidentsCrees} incident(s) terrain créé(s) et transmis aux équipes terrain pour les sites entiers encore hors service.</p>
          )}
          {result.sitesNonApparies.length > 0 && (
            <div className="mt-2 text-amber-700">
              <p className="flex items-center gap-1.5 font-medium"><AlertTriangle size={14} /> Sites non reconnus ({result.sitesNonApparies.length}) :</p>
              <p className="mt-1 text-xs">{result.sitesNonApparies.slice(0, 12).map((s) => `${s.site} (${s.lignes})`).join(' · ')}{result.sitesNonApparies.length > 12 ? ' …' : ''}</p>
            </div>
          )}
          {result.erreurs.length > 0 && (
            <p className="mt-2 text-xs text-red-600">{result.erreurs.length} ligne(s) illisible(s) - ex. {result.erreurs[0].feuille} l.{result.erreurs[0].ligne} : {result.erreurs[0].message}</p>
          )}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-lg px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50">{result ? 'Fermer' : 'Annuler'}</button>
        {!result && (
          <Button onClick={() => mutation.mutate()} disabled={!file || mutation.isPending}>
            {mutation.isPending ? 'Import en cours…' : 'Importer'}
          </Button>
        )}
      </div>
    </Modal>
  );
}

// ── Coquille de modal locale ────────────────────────────────────────────────

// Formulations types (référentiel admin) suggérées dans les champs Cause et
// Actions : unifie l'orthographe du NOC (« Coupure CEET/pas de GE » ne se
// décline plus en variantes) sans jamais interdire la frappe libre.
function useMotifsCoupure() {
  const { data } = useQuery({
    queryKey: ['motifs-coupure'],
    queryFn: () => api.get('/motifs-coupure').then((r) => r.data.data as { champ: string; libelle: string; actif: boolean }[]),
    staleTime: 5 * 60_000,
  });
  const actifs = (data ?? []).filter((m) => m.actif);
  return {
    causes: actifs.filter((m) => m.champ === 'CAUSE').map((m) => m.libelle),
    actions: actifs.filter((m) => m.champ === 'ACTION').map((m) => m.libelle),
  };
}

/**
 * Suggestions VISIBLES sous le champ.
 *
 * Le `<datalist>` natif reste (confort clavier), mais il n'annonce rien : rien
 * à l'écran ne dit qu'un référentiel existe, et selon le navigateur il faut
 * taper le bon début de mot pour voir quoi que ce soit. Le NOC concluait que
 * « la suggestion ne marche pas ». Les formulations sont donc proposées en
 * pastilles cliquables, filtrées au fil de la frappe.
 */
function SuggestionsMotifs({ valeurs, valeur, onChoisir, champ }: {
  valeurs: string[]; valeur: string; onChoisir: (v: string) => void; champ: 'cause' | 'action';
}) {
  const saisi = valeur.trim().toLowerCase();
  // Une fois la formulation choisie telle quelle, les pastilles n'ont plus rien
  // à apporter : elles disparaissent au lieu d'encombrer le formulaire.
  if (valeurs.some((v) => v.toLowerCase() === saisi)) return null;
  const proposees = (saisi ? valeurs.filter((v) => v.toLowerCase().includes(saisi)) : valeurs).slice(0, 6);
  if (!valeurs.length) {
    return (
      <p className="mt-1 text-xs text-gray-500">
        Aucune formulation enregistrée pour {champ === 'cause' ? 'les causes' : 'les actions'} -
        Administration → Motifs de coupure.
      </p>
    );
  }
  if (!proposees.length) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {proposees.map((v) => (
        <button
          key={v}
          type="button"
          onClick={() => onChoisir(v)}
          title="Reprendre cette formulation"
          className="rounded-full border border-gray-200 bg-gray-50 px-2 py-px text-xs text-gray-600 hover:border-[rgb(var(--brand-light))] hover:bg-[rgb(var(--brand-light)/0.08)] hover:text-[rgb(var(--brand))]"
        >
          {v}
        </button>
      ))}
    </div>
  );
}

function DatalistsMotifs({ causes, actions }: { causes: string[]; actions: string[] }) {
  return (
    <>
      <datalist id="motifs-cause">{causes.map((l) => <option key={l} value={l} />)}</datalist>
      <datalist id="motifs-action">{actions.map((l) => <option key={l} value={l} />)}</datalist>
    </>
  );
}

function Modal({ titre, children, onClose }: { titre: string; children: React.ReactNode; onClose: () => void }) {
  return (
    <Modale onClose={onClose} className="max-h-[90vh] max-w-lg overflow-y-auto">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-base font-semibold text-gray-800"><WifiOff size={17} className="text-[rgb(var(--brand))]" /> {titre}</h3>
          <button aria-label="Fermer" type="button" onClick={onClose} className="text-gray-500 hover:text-gray-700"><X size={20} /></button>
        </div>
        {children}
      </Modale>
  );
}
