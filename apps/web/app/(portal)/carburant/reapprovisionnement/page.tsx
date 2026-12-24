'use client';

import { useState } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { AlertTriangle, Droplet, Truck, MapPin, Check, Sparkles, ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import { defilable } from '@/lib/defilable';
import { api } from '@/lib/api';
import { PageHeader } from '@/components/shared/PageHeader';
import { MenuExport } from '@/components/shared/MenuExport';
import { StatCard } from '@/components/shared/StatCard';
import { DataTable, Column } from '@/components/shared/DataTable';
import { Loading, EmptyState } from '@/components/shared/states';
import { Badge, NiveauCuveBadge } from '@/components/shared/Badge';
import { Button } from '@/components/shared/Button';
import { Select } from '@/components/shared/Form';
import { SearchSelect } from '@/components/shared/SearchSelect';
import { regionOptions } from '@/lib/constants';
import { fmtNumber, fmtDate } from '@/lib/utils';
import { Onglets } from '@/components/shared/Onglets';

const MOIS = ['', 'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
const PRIO_COLORS: Record<string, string> = { CRITIQUE: 'bg-red-600 text-white', URGENT: 'bg-amber-100 text-amber-700', A_PLANIFIER: 'bg-gray-100 text-gray-600' };
const PRIO_LABEL: Record<string, string> = { CRITIQUE: 'Critique', URGENT: 'Urgent', A_PLANIFIER: 'À planifier' };

const SOURCES_CONSO: Record<string, { label: string; classe: string; aide: string }> = {
  bilan:      { label: 'Bilan de cuve', classe: 'bg-green-100 text-green-700', aide: 'Gasoil réellement sorti de la cuve entre les dernières visites : jauges, livraisons et mouvements' },
  horametre:  { label: 'Mesurée',    classe: 'bg-blue-100 text-blue-700', aide: 'Débit réel × heures de marche mesurées (compteur horaire)' },
  historique: { label: 'Historique', classe: 'bg-blue-100 text-blue-700',   aide: "Moyenne mobile des litres/jour d'après les relevés de cuve" },
  regional:   { label: 'Régionale',  classe: 'bg-amber-100 text-amber-700', aide: 'Heures de coupure médianes de la région × débit du GE' },
  theorique:  { label: 'Théorique',  classe: 'bg-gray-200 text-gray-600',   aide: 'Formule kVA × facteur de charge - aucune mesure terrain disponible' },
};

interface SiteForecast { siteId: string; code: string; nom: string; region: string; stockActuel: number; fondCuve: number; niveauCuve: 'SOUS_ROBINET' | 'SOUS_RESERVE' | null; stockMesure: number; derniereMesure: string | null; dateRupture: string | null; consoJour: number; source: string; tendance: string; autonomieJours: number | null; dateLivraisonCible: string | null; joursAvantLivraison: number | null; quantiteRecommandee: number; priorite: string; rangEnergie?: number; livraisonPrevue?: LivraisonPrevue | null }
interface LivraisonPrevue { litres: number; date: string | null; bons: string[]; brouillon: boolean; apresRupture: boolean }

// Dépendance au gasoil (ordre exploitant) : plus le rang est bas, plus la
// panne sèche est grave — départage l'ordre à urgence temporelle égale.
const DEPENDANCE: Record<number, { label: string; classe: string; aide: string }> = {
  0: { label: '100 % gasoil', classe: 'bg-red-100 text-red-700', aide: 'GE permanent ou GE seul : cuve vide = site coupé immédiatement, aucun secours. Passe Critique avec quelques jours d\'avance.' },
  1: { label: 'Hybride GE', classe: 'bg-amber-100 text-amber-700', aide: 'Solaire + GE : le solaire amortit, pas de secteur.' },
  2: { label: 'Solaire', classe: 'bg-green-100 text-green-700', aide: 'Solaire uniquement.' },
  3: { label: 'Secouru CEET', classe: 'bg-gray-100 text-gray-600', aide: 'Cuve vide = risque seulement pendant les coupures secteur.' },
};
interface Anomalie { siteId: string; code: string; nom: string; region: string; consoReelleJour: number; consoTheoriqueJour: number; ecartPct: number; type: string; tendance: string; manquantAssocie: boolean; severite: string }
interface Tournee {
  region: string; total: number; complement: number; capacite: number; distanceKm: number; tauxRemplissage: number;
  nbCritiques: number; livrerAvant: string | null;
  sites: Array<{ siteId: string; code: string; nom: string; quantite: number; passage?: number; nbPassages?: number; complement?: { detourKm: number; autonomieJours: number } }>;
}
interface Flotte { capacites: number[]; source: 'FLOTTE' | 'PARAMETRE'; nbSansCapacite: number }
interface HorsTournee { siteId: string; nom: string; quantite: number; priorite: string; motif: 'SANS_CUVE' | 'SOUS_PAS' | 'DEJA_PREVU'; prevu?: number; date?: string | null }
interface ReapproData { sites: SiteForecast[]; tournees: Tournee[]; horsTournees: HorsTournee[]; params: { horizonJours: number; hauteurRobinetCm: number; hauteurReserveCm: number; flotte: Flotte; sitesMaxParTournee: number; complementJours: number; complementDetourKm: number; pasTourneeLitres: number }; totaux: { nbSites: number; nbReserveSeule: number; nbCritiques: number; nbCritiquesSansCamion?: number; volumeRecommande: number; nbTournees: number; volumeComplement: number; totalKm: number } }
interface BCOption { id: string; numero: string }

/** La tournée sans les compléments décochés. Chacun rend le détour qu'il ajoutait. */
function sansRetires(tr: Tournee, retires: Set<string>): Tournee {
  const otes = tr.sites.filter((s) => s.complement && retires.has(s.siteId));
  if (!otes.length) return tr;
  const litres = otes.reduce((s, x) => s + x.quantite, 0);
  const total = tr.total - litres;
  return {
    ...tr, total, complement: tr.complement - litres,
    sites: tr.sites.filter((s) => !otes.includes(s)),
    distanceKm: Math.max(0, tr.distanceKm - otes.reduce((s, x) => s + x.complement!.detourKm, 0)),
    tauxRemplissage: Math.round((total / tr.capacite) * 100),
  };
}

export default function ReapprovisionnementPage() {
  const [tab, setTab] = useState<'sites' | 'tournees' | 'anomalies'>('sites');
  const [region, setRegion] = useState('');
  const [horizon, setHorizon] = useState('14');
  const [bcId, setBcId] = useState('');
  const [mois, setMois] = useState(String(new Date().getMonth() + 1));
  // Brouillons créés ici. La tournée d'origine disparaît au recalcul (son gasoil
  // est désormais prévu) : un repère par numéro d'ordre désignerait la suivante.
  const [crees, setCrees] = useState<{ id: string; libelle: string }[]>([]);

  // Compléments décochés par le responsable (un site ne complète qu'une tournée).
  const [retires, setRetires] = useState<Set<string>>(new Set());
  const basculer = (id: string) => setRetires((s) => {
    const n = new Set(s);
    if (!n.delete(id)) n.add(id);
    return n;
  });

  const { data: bcs = [] } = useQuery({
    queryKey: ['bcs-options'],
    queryFn: () => api.get('/bons-commande', { params: { limit: 100 } }).then((r) => r.data.data as BCOption[]),
  });

  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: ['reappro', region, horizon],
    queryFn: () => api.get('/rapports/reapprovisionnement', { params: { region: region || undefined, horizon } }).then((r) => r.data.data as ReapproData),
  });

  const { data: anomData } = useQuery({
    queryKey: ['anomalies', region],
    queryFn: () => api.get('/rapports/anomalies-conso', { params: { region: region || undefined } }).then((r) => r.data.data as { anomalies: Anomalie[]; totaux: { nb: number; nbElevees: number; nbSurconso: number } }),
  });

  // Synthèse Claude - générée à la demande.
  const synthese = useMutation({
    mutationFn: () => api.get('/rapports/synthese-appro', { params: { region: region || undefined } }).then((r) => r.data.data as { texte: string; source: string }),
  });

  const createBrouillon = useMutation({
    mutationFn: (vars: { tournee: Tournee }) => api.post('/bons-livraison/brouillon', {
      bonCommandeId: bcId, mois: parseInt(mois), citerneLitres: vars.tournee.capacite,
      lignes: vars.tournee.sites.map((s) => ({ siteId: s.siteId, volumePrevuLitres: s.quantite })),
    }).then((r) => r.data.data as { id: string }),
  });

  if (isLoading) return <Loading />;
  const t = data?.totaux;
  const tournees = (data?.tournees ?? []).map((tr) => ({ complete: tr, retenue: sansRetires(tr, retires) }));
  const somme = (f: (tr: Tournee) => number) => tournees.reduce((s, x) => s + f(x.retenue), 0);
  const complements = somme((tr) => tr.complement);
  const flotte = data?.params.flotte;
  const nbCamions = flotte?.source === 'FLOTTE' ? flotte.capacites.length : 0;

  const cols: Column<SiteForecast>[] = [
    { key: 'nom', header: 'Site', render: (s) => <span className="font-medium text-gray-800">{s.nom}</span> },
    { key: 'region', header: 'Région' },
    // Stock ESTIMÉ aujourd'hui ; dessous, le dernier niveau connu et sa date,
    // pour juger de ce que vaut l'estimation (une mesure ancienne pèse moins).
    { key: 'stockActuel', header: 'Stock estimé (L)', align: 'right', render: (s) => (
      <span title={`Dernier stock connu, moins la consommation écoulée depuis. Gasoil sous le robinet, inutilisable : ${fmtNumber(s.fondCuve)} L`}>
        {fmtNumber(s.stockActuel)}
        {s.niveauCuve && <span className="block"><NiveauCuveBadge value={s.niveauCuve} /></span>}
        <span className="block whitespace-nowrap text-xs text-gray-500">
          {s.derniereMesure ? `${fmtNumber(s.stockMesure)} L le ${fmtDate(s.derniereMesure)}` : `${fmtNumber(s.stockMesure)} L livrés, jamais mesuré`}
        </span>
      </span>
    ) },
    { key: 'consoJour', header: 'Conso/j (L)', align: 'right', render: (s) => fmtNumber(s.consoJour) },
    // La SOURCE du chiffre, en clair : un manager doit voir d'un coup d'œil si
    // la conso d'un site vient de sa cuve, du compteur horaire, est déduite de l'historique,
    // ou simplement supposée - l'infobulle au survol ne suffisait pas.
    { key: 'source', header: 'Source', align: 'center', render: (s) => {
      const src = SOURCES_CONSO[s.source] ?? SOURCES_CONSO.theorique;
      return <Badge className={src.classe}><span title={src.aide}>{src.label}</span></Badge>;
    } },
    { key: 'tendance', exportKey: 'tendance', header: 'Tend.', align: 'center', render: (s) => <span title={`Tendance ${s.tendance.toLowerCase()}`} className={s.tendance === 'HAUSSE' ? 'text-red-600' : s.tendance === 'BAISSE' ? 'text-green-700' : 'text-gray-500'}>{s.tendance === 'HAUSSE' ? '↗' : s.tendance === 'BAISSE' ? '↘' : '→'}</span> },
    { key: 'dependance', exportKey: 'dependance', header: 'Dépendance', align: 'center', render: (s) => {
      const d = DEPENDANCE[s.rangEnergie ?? 3];
      return d ? <Badge className={d.classe}><span title={d.aide}>{d.label}</span></Badge> : '-';
    } },
    { key: 'autonomie', exportKey: 'autonomie', header: 'Autonomie', align: 'right', render: (s) => s.autonomieJours != null ? `${s.autonomieJours} j` : '-' },
    { key: 'dateRupture', exportKey: 'rupture', header: 'Rupture', render: (s) => {
      if (!s.dateRupture) return '-';
      const passee = new Date(s.dateRupture) <= new Date();
      return <span className={passee ? 'font-medium text-red-600' : ''} title={passee ? 'D\'après la consommation, la cuve a déjà dû se vider : à vérifier sur place' : undefined}>{fmtDate(s.dateRupture)}</span>;
    } },
    { key: 'livraison', exportKey: 'cible', header: 'À livrer le', render: (s) => s.dateLivraisonCible ? <span className={(s.joursAvantLivraison ?? 1) <= 0 ? 'text-red-600 font-medium' : ''}>{fmtDate(s.dateLivraisonCible)}</span> : '-' },
    { key: 'quantite', exportKey: 'quantite', header: 'Quantité reco (L)', align: 'right', render: (s) => {
      const p = s.livraisonPrevue;
      return (
        <span className="inline-flex flex-col items-end">
          <span className="font-semibold text-gray-800">{fmtNumber(s.quantiteRecommandee)}</span>
          {/* Le gasoil déjà sur un camion est déduit : on dit lequel, et s'il arrive trop tard. */}
          {p && (
            <span className={`whitespace-nowrap text-xs ${p.apresRupture ? 'font-medium text-red-600' : 'text-gray-500'}`}
              title={`Déjà prévu et déduit : ${p.bons.join(', ')}${p.date ? ' (date de chargement)' : ''}${p.apresRupture ? '. Le chargement annoncé est postérieur à la rupture estimée.' : ''}`}>
              + {fmtNumber(p.litres)} L prévus<br />
              {p.date ? `le ${fmtDate(p.date)}` : 'brouillon'}{p.apresRupture ? ', trop tard' : ''}
            </span>
          )}
        </span>
      );
    } },
    { key: 'priorite', header: 'Priorité', align: 'center', render: (s) => <Badge className={PRIO_COLORS[s.priorite] || ''}>{PRIO_LABEL[s.priorite] || s.priorite}</Badge> },
  ];

  return (
    <div>
      <PageHeader
        title="Réapprovisionnement prédictif"
        subtitle={`Prévision de rupture et tournées suggérées · horizon ${data?.params.horizonJours ?? 14} j`}
        backHref="/carburant/commandes"
        actions={
          <>
            <MenuExport base="/rapports/reapprovisionnement/export"
              name="Sites à réapprovisionner"
              // Mêmes filtres que l'écran. Sans l'horizon, le serveur prenait
              // celui des paramètres et le document ignorait le choix fait ici.
              query={`horizon=${horizon}${region ? `&region=${encodeURIComponent(region)}` : ''}`} />
            <Button icon={Sparkles} loading={synthese.isPending} onClick={() => synthese.mutate()}>Synthèse intelligente</Button>
          </>
        }
      />

      {synthese.data && (
        <div className="mb-5 rounded-xl border border-indigo-100 bg-indigo-50/50 p-5">
          <div className="flex items-center gap-2 mb-2">
            <Sparkles size={16} className="text-indigo-600" />
            <h3 className="font-semibold text-indigo-900 text-sm">Synthèse opérationnelle</h3>
            <span className="text-xs text-gray-500">· {synthese.data.source === 'claude' ? 'générée par Claude' : 'résumé automatique'}</span>
          </div>
          <p className="text-sm text-gray-700 whitespace-pre-line">{synthese.data.texte}</p>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-5">
        <StatCard title="Sites à livrer" value={String(t?.nbSites ?? 0)} icon={MapPin} color="bg-[rgb(var(--brand))]"
          subtitle={t?.nbReserveSeule ? `dont ${t.nbReserveSeule} pour la seule réserve` : undefined} />
        <StatCard title="Critiques" value={String(t?.nbCritiques ?? 0)} icon={AlertTriangle} color="bg-[#C0392B]"
          subtitle={t?.nbCritiquesSansCamion != null && t.nbCritiquesSansCamion !== t.nbCritiques ? `dont ${t.nbCritiquesSansCamion} sans camion à temps` : undefined} />
        <StatCard title="Volume recommandé" value={`${fmtNumber(t?.volumeRecommande ?? 0)} L`} icon={Droplet} color="bg-[rgb(var(--brand-light))]" />
        <StatCard title="Tournées suggérées" value={String(t?.nbTournees ?? 0)} icon={Truck} color="bg-[rgb(var(--accent))]" />
      </div>

      <div className="flex flex-wrap items-center gap-3 mb-4">
        <div className="w-48"><Select value={region} onChange={(e) => setRegion(e.target.value)} placeholder="Toutes régions" options={regionOptions} /></div>
        <div className="w-36"><Select aria-label="Horizon de prévision" value={horizon} onChange={(e) => setHorizon(e.target.value)} options={[{ value: '7', label: '7 jours' }, { value: '14', label: '14 jours' }, { value: '30', label: '30 jours' }, { value: '60', label: '60 jours' }]} /></div>
      </div>

      <Onglets etiquette="Volets" value={tab} onChange={setTab} options={[
        { value: 'sites', label: 'Sites à livrer', icon: MapPin },
        { value: 'tournees', label: 'Tournées suggérées', icon: Truck },
        { value: 'anomalies', label: <>Anomalies conso {anomData?.totaux.nb ? <Badge className="ml-1 bg-red-100 text-red-700">{anomData.totaux.nb}</Badge> : null}</>, icon: ShieldAlert },
      ]} />

      {tab === 'sites' && (data?.sites.length
        ? <><DataTable columns={cols} data={data.sites} rowKey={(s) => s.siteId} rowClassName={(s) => s.priorite === 'CRITIQUE' ? 'bg-red-50' : undefined} />
            <p className="text-xs text-gray-500 mt-2">Stock estimé = dernier stock connu moins la consommation depuis la mesure. L&apos;autonomie et la rupture ne comptent que le gasoil au-dessus du robinet de sortie ({fmtNumber(data.params.hauteurRobinetCm)} cm du fond), converti avec le barème de chaque cuve ou, à défaut, estimé d&apos;après sa capacité.{data.params.hauteurReserveCm > 0 ? ` Un site sous la réserve (${fmtNumber(data.params.hauteurReserveCm)} cm) est à livrer quelle que soit son autonomie.` : ''} Une date de rupture en rouge est déjà passée. La colonne « Source » indique d&apos;où vient chaque conso : bilan de cuve (gasoil sorti entre les dernières visites) ou, si les jauges manquent, mesurée (compteur horaire), historique (relevés de cuve), régionale (coupures médianes) ou théorique (formule kVA). Survolez le badge pour le détail. La quantité recommandée déduit le gasoil déjà prévu sur des camions planifiés ou en route, brouillons compris ; un bon planifié depuis plus de 15 jours sans livraison n&apos;est plus déduit.</p></>
        : <EmptyState title="Aucun site à livrer sur l'horizon" hint="Tous les sites ont une autonomie supérieure à l'horizon choisi et une cuve au-dessus de la réserve." />)}

      {tab === 'tournees' && (
        <div>
          <div className="mb-3 flex flex-wrap items-center gap-x-6 gap-y-1 text-sm text-gray-600">
            <span><Truck size={14} className="inline -mt-0.5 mr-1 text-[rgb(var(--accent))]" /><b>{tournees.length}</b> tournées, les plus urgentes d&apos;abord</span>
            <span>≈ <b>{fmtNumber(Math.round(somme((tr) => tr.distanceKm)))}</b> km au total</span>
            <span>remplissage moyen <b>{tournees.length ? Math.round(somme((tr) => tr.tauxRemplissage) / tournees.length) : 0} %</b></span>
            {complements > 0 && <span>dont <b>{fmtNumber(complements)} L</b> de compléments</span>}
            {(data?.params.pasTourneeLitres ?? 0) > 1 && (
              <span className="text-xs text-gray-500">Quantités par pas de {fmtNumber(data!.params.pasTourneeLitres)} L, arrondies en dessous pour ne pas dépasser la cuve.{data!.params.sitesMaxParTournee > 0 ? ` ${data!.params.sitesMaxParTournee} sites au plus par tournée.` : ''}</span>
            )}
          </div>

          {flotte && (
            <p className={`mb-3 rounded-lg border px-3 py-2 text-xs ${nbCamions ? 'border-gray-200 bg-gray-50 text-gray-700' : 'border-amber-200 bg-amber-50 text-amber-800'}`}>
              {nbCamions
                ? <><b>{nbCamions} camion(s) de la flotte</b> à tour de rôle : {flotte.capacites.map((c) => `${fmtNumber(c)} L`).join(', ')}.{tournees.length > nbCamions ? ` Il faut environ ${Math.ceil(tournees.length / nbCamions)} voyages par camion.` : ''}</>
                : <><b>Aucun camion actif n&apos;a de capacité renseignée</b> : tournées calculées avec {fmtNumber(flotte.capacites[0])} L par camion.</>}
              {flotte.nbSansCapacite > 0 && ` ${flotte.nbSansCapacite} camion(s) actif(s) sans capacité exploitable ne sont pas comptés.`}
              {' '}<Link href="/carburant/flotte" className="underline">Flotte transport</Link>
              {data!.params.complementJours > 0 && <span className="mt-1 block">Un complément est un site pas encore à livrer, mais dont le tour vient dans les {fmtNumber(data!.params.complementJours)} jours après l&apos;horizon, à {fmtNumber(data!.params.complementDetourKm)} km de détour au plus. Sa quantité tient dans sa cuve aujourd&apos;hui. Décochez ceux que vous ne voulez pas.</span>}
            </p>
          )}

          {/* Un site à livrer absent des tournées doit se voir, surtout s'il est critique. */}
          {(() => {
            const couverts = (data?.horsTournees ?? []).filter((h) => h.motif === 'DEJA_PREVU');
            if (!couverts.length) return null;
            return (
              <p className="mb-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700">
                <b>{couverts.length} site(s) déjà couverts</b> par une livraison déjà prévue (brouillon, camion planifié ou en route), retirés des tournées : {couverts.map((h) =>
                  `${h.nom} (${fmtNumber(h.prevu ?? 0)} L${h.date ? ` le ${fmtDate(h.date)}` : ', brouillon'})`).join(', ')}
              </p>
            );
          })()}
          {(['SOUS_PAS', 'SANS_CUVE'] as const).map((motif) => {
            const hors = (data?.horsTournees ?? []).filter((h) => h.motif === motif);
            if (!hors.length) return null;
            return (
              <p key={motif} className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                <b>{hors.length} site(s) hors tournée</b> - {motif === 'SOUS_PAS'
                  ? `besoin inférieur à ${fmtNumber(data!.params.pasTourneeLitres)} L`
                  : 'capacité de cuve non renseignée sur la fiche du site'} : {hors.map((h) =>
                    `${h.nom} (${fmtNumber(h.quantite)} L${h.priorite === 'CRITIQUE' ? ', critique' : ''})`).join(', ')}
              </p>
            );
          })}

          <div className="flex flex-wrap items-center gap-3 mb-4 rounded-lg bg-gray-50 border border-gray-200 p-3">
            <span className="text-sm font-medium text-gray-600">Pour créer les brouillons :</span>
            <div className="w-56"><SearchSelect value={bcId} onChange={setBcId} placeholder="Bon de commande…" options={bcs.map((b) => ({ value: b.id, label: b.numero }))} /></div>
            <div className="w-36"><Select aria-label="Mois" value={mois} onChange={(e) => setMois(e.target.value)} options={MOIS.slice(1).map((m, i) => ({ value: String(i + 1), label: m }))} /></div>
          </div>

          {crees.length > 0 && (
            <div role="status" className="mb-4 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">
              <p className="flex items-center gap-1.5 font-medium"><Check size={15} /> {crees.length} brouillon(s) créé(s), retiré(s) des tournées suggérées</p>
              <ul className="mt-1 space-y-0.5">
                {crees.map((c) => (
                  <li key={c.id}><Link href={`/carburant/livraisons/${c.id}`} className="inline-block py-0.5 underline">{c.libelle}</Link></li>
                ))}
              </ul>
            </div>
          )}

          {!tournees.length ? (
            <EmptyState title="Aucune tournée suggérée" />
          ) : (
            <div className="grid md:grid-cols-2 gap-4">
              {tournees.map(({ complete, retenue: tr }, i) => {
                const pct = Math.min(100, Math.round((tr.total / tr.capacite) * 100));
                return (
                  <div key={i} className="bg-white rounded-xl border border-gray-100 p-4">
                    <div className="flex items-center justify-between mb-2">
                      <h3 className="font-semibold text-gray-800 text-sm">
                        {tr.region} · {tr.sites.length} site(s)
                        {tr.nbCritiques > 0 && <Badge className={`ml-2 ${PRIO_COLORS.CRITIQUE}`}>{tr.nbCritiques} critique(s)</Badge>}
                      </h3>
                      <span className="text-xs text-gray-500">{fmtNumber(tr.total)} / {fmtNumber(tr.capacite)} L · {tr.tauxRemplissage}%</span>
                    </div>
                    <div className="h-1.5 w-full rounded bg-gray-100 mb-1"><div className="h-1.5 rounded bg-[rgb(var(--accent))]" style={{ width: `${pct}%` }} /></div>
                    <p className="text-xs text-gray-500 mb-3">
                      Citerne de {fmtNumber(tr.capacite)} L · ≈ {fmtNumber(tr.distanceKm)} km
                      {tr.livrerAvant && <> · <span className={new Date(tr.livrerAvant) <= new Date() ? 'font-medium text-red-600' : ''}>à livrer le {fmtDate(tr.livrerAvant)}</span></>}
                    </p>
                    <div ref={defilable} aria-label="Sites de la tournée" className="mb-3 max-h-56 overflow-y-auto">
                    <ul className="text-sm space-y-1">
                      {complete.sites.map((s, si) => {
                        const retire = !!s.complement && retires.has(s.siteId);
                        const libelle = (
                          <span className={retire ? 'text-gray-500 line-through' : 'text-gray-700'}>
                            {s.nom}
                            {s.nbPassages && s.nbPassages > 1 && (
                              <span className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-700" title="Ce site nécessite plusieurs camions">passage {s.passage}/{s.nbPassages}</span>
                            )}
                          </span>
                        );
                        return (
                          <li key={`${s.siteId}-${si}`} className="flex justify-between gap-3">
                            {s.complement ? (
                              <label className="flex min-w-0 cursor-pointer items-start gap-2">
                                <input type="checkbox" className="mt-1" checked={!retire} onChange={() => basculer(s.siteId)} />
                                <span>{libelle}<span className="block text-xs text-gray-500">complément · autonomie {fmtNumber(s.complement.autonomieJours)} j · + {fmtNumber(s.complement.detourKm)} km</span></span>
                              </label>
                            ) : libelle}
                            <span className={`whitespace-nowrap font-medium ${retire ? 'text-gray-500 line-through' : ''}`}>{fmtNumber(s.quantite)} L</span>
                          </li>
                        );
                      })}
                    </ul>
                    </div>
                    {/* Bloqué pendant le recalcul : la liste va changer sous le curseur. */}
                    <Button className="w-full" disabled={!bcId || createBrouillon.isPending || isFetching} onClick={async () => {
                        const r = await createBrouillon.mutateAsync({ tournee: tr });
                        setCrees((l) => [...l, { id: r.id, libelle: `${tr.region}, ${tr.sites.length} site(s), ${fmtNumber(tr.total)} L` }]);
                        refetch();
                      }}>
                      {bcId ? 'Créer le brouillon de livraison' : 'Choisir un bon de commande'}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'anomalies' && (
        <div>
          {/* CE N'EST PAS UN VERDICT. L'écart au théorique kVA est un budget
              d'approvisionnement : il sert à savoir quoi livrer, pas à conclure
              qu'on vole. La conclusion se lit sur « Pertes carburant », où le
              bilan matière tranche. Sans ce rappel, l'écran faisait une
              quatrième voix sur la même question. */}
          <div className="mb-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-600">
            Écart entre la consommation relevée et la consommation <b>théorique</b> (puissance × heures GE). C&apos;est un signal
            d&apos;<b>approvisionnement</b> : il dit quels sites consomment autrement que prévu, donc quoi livrer.
            Pour savoir si du gasoil <b>disparaît</b>, la référence est le bilan matière -{' '}
            <Link href="/carburant/pertes" className="underline">Pertes carburant</Link>, qui tranche et dit sur quoi il s&apos;appuie.
          </div>
          {!anomData?.anomalies.length ? (
            <EmptyState title="Aucune anomalie détectée" hint="La consommation réelle des sites suit l'attendu (dans la tolérance configurée)." />
          ) : (
            <DataTable
              columns={[
                { key: 'nom', header: 'Site', render: (a: Anomalie) => <span className="font-medium text-gray-800">{a.nom}</span> },
                { key: 'code', header: 'Code', render: (a: Anomalie) => <span className="text-xs text-gray-500">{a.code}</span> },
                { key: 'region', header: 'Région' },
                { key: 'reelle', header: 'Réelle/j (L)', align: 'right', render: (a: Anomalie) => fmtNumber(a.consoReelleJour) },
                { key: 'theo', header: 'Attendue/j (L)', align: 'right', render: (a: Anomalie) => fmtNumber(a.consoTheoriqueJour) },
                { key: 'ecart', header: 'Écart', align: 'right', render: (a: Anomalie) => <span className={a.ecartPct > 0 ? 'text-red-600 font-semibold' : 'text-amber-700 font-medium'}>{a.ecartPct > 0 ? '+' : ''}{a.ecartPct}%</span> },
                { key: 'type', header: 'Type', render: (a: Anomalie) => a.type === 'SURCONSOMMATION' ? 'Surconsommation' : 'Sous-consommation' },
                { key: 'manquant', header: 'Manquant', align: 'center', render: (a: Anomalie) => a.manquantAssocie ? <Badge className="bg-red-100 text-red-700">oui</Badge> : <span className="text-gray-500">-</span> },
                { key: 'severite', header: 'Sévérité', align: 'center', render: (a: Anomalie) => <Badge className={a.severite === 'ELEVEE' ? 'bg-red-600 text-white' : 'bg-amber-100 text-amber-700'}>{a.severite === 'ELEVEE' ? 'Élevée' : 'Moyenne'}</Badge> },
              ]}
              data={anomData.anomalies}
              rowKey={(a) => a.siteId}
              rowClassName={(a) => a.severite === 'ELEVEE' ? 'bg-red-50' : undefined}
            />
          )}
        </div>
      )}
    </div>
  );
}
