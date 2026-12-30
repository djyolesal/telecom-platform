'use client';

import { useState } from 'react';
import { L_STATUT_BL, L_STATUT_LIGNE } from '@/lib/constants';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, AlertTriangle, Plus, X, Trash2, Download, FileText, Ban, Pencil, Navigation, Truck } from 'lucide-react';
import { api } from '@/lib/api';
import { downloadFile } from '@/lib/download';
import { PageHeader } from '@/components/shared/PageHeader';
import { Loading, ErrorState } from '@/components/shared/states';
import { Badge } from '@/components/shared/Badge';
import { BoutonIcone, BoutonTexte, Button } from '@/components/shared/Button';
import { Field, Input, Select, Textarea } from '@/components/shared/Form';
import { SearchSelect } from '@/components/shared/SearchSelect';
import { compter, fmtNumber, fmtDate } from '@/lib/utils';
import { errorMessage, toast } from '@/lib/toast';
import { Modale } from '@/components/shared/Modale';

const MOIS = ['', 'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
const TOL = 0.5;
const BL_COLORS: Record<string, string> = { PLANIFIE: 'bg-amber-100 text-amber-700', CHARGE: 'bg-blue-100 text-blue-700', LIVRE: 'bg-green-100 text-green-700', ANNULE: 'bg-red-100 text-red-700' };
const LIGNE_COLORS: Record<string, string> = { PREVU: 'bg-gray-100 text-gray-600', PARTIEL: 'bg-amber-100 text-amber-700', LIVRE: 'bg-green-100 text-green-700', ANNULE: 'bg-red-100 text-red-700' };

interface SiteLite { id: string; code: string; nom: string; accesPickup?: boolean; cuveVolumeLitres?: number | string | null }
interface Ligne {
  id: string; volumePrevuLitres: number; volumeLivreReel: number; ecart: number; statut: string;
  site: { code: string; nom: string; region: string; latitude?: number | null; longitude?: number | null; accesPickup?: boolean };
  /** Surcharge du mode d'accès pour CE plan ; null = réglage du site. */
  pickup?: boolean | null;
  depotages: { id: string; dateDepotage: string; volumeLitres: number }[];
}
interface BL {
  id: string; numeroBL: string; mois: number; annee: number; immatriculation: string; numeroClient: string | null;
  volumeChargeLitres: number; dateChargement: string; dateTraitement?: string; statut: string; observations?: string; isBrouillon?: boolean;
  blPdfPath?: string; bordereauPdfPath?: string;
  /** URLs signées fournies par l'API (le bucket n'est plus lisible par son chemin). */
  blPdfUrl?: string | null; bordereauPdfUrl?: string | null;
  bonCommandeId: string;
  bonCommande?: { numero: string; annee: number; trimestre: number };
  transporteur?: { id: string; nom: string };
  chauffeur?: { id: string; nom: string } | null;
  vehicule?: { id: string; libelle: string; capaciteCiterneLitres?: number | null } | null;
  lignes: Ligne[]; sommeLignes: number; coherenceCharge: boolean;
  // Clôture comptable : ventilation du reste en citerne.
  dateCloture?: string | null; estClos?: boolean;
  resteRetourDepotLitres?: number | null; restePerteLitres?: number | null; resteReportLitres?: number | null;
  reportSurBlId?: string | null; motifCloture?: string | null;
  bonRetourPath?: string | null; bonRetourUrl?: string | null;
  reste?: number; resteVentile?: number; resteAExpliquer?: number;
  // Reports REÇUS d'autres chargements : ces litres sont dans cette citerne.
  reportsRecus?: { id: string; numeroBL: string; resteReportLitres: number }[];
  reportSurBl?: { id: string; numeroBL: string } | null;
  reportRecu?: number; volumeDisponible?: number;
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return <div className="flex justify-between py-1.5 text-sm border-b last:border-0"><span className="text-gray-500">{label}</span><span className="font-medium text-gray-800">{value}</span></div>;
}

/** Litres reçus du reste d'autres chargements. */
const recuExact = (bl: BL) => (bl.reportsRecus ?? []).reduce((s, r) => s + Number(r.resteReportLitres), 0);

interface LigneEdit { siteId: string; volume: string; pickup: boolean | null }

// Upload d'une pièce jointe (bon de retour) → renvoie la clé de stockage.
async function uploadPdfBl(file: File): Promise<string> {
  const fd = new FormData();
  fd.append('folder', 'documents');
  fd.append('file', file);
  const r = await api.post('/upload/document', fd);
  return r.data?.data?.key as string;
}

// Éditeur de plan (réservé au manager) : associe des sites + volumes au BL.
function EditPlanModal({ bl, onClose }: { bl: BL; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [lignes, setLignes] = useState<LigneEdit[]>(
    bl.lignes.length ? bl.lignes.map((l) => ({ siteId: '', volume: String(Math.round(l.volumePrevuLitres)), pickup: l.pickup ?? null })) : [{ siteId: '', volume: '', pickup: null }]
  );
  const [error, setError] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);

  const { data: sites = [] } = useQuery({
    queryKey: ['sites-all'],
    queryFn: () => api.get('/sites', { params: { all: true } }).then((r) => r.data.data as SiteLite[]),
  });

  // Pré-remplit les sites existants une fois la liste chargée.
  const [seeded, setSeeded] = useState(false);
  if (!seeded && sites.length && bl.lignes.length) {
    const byCode = new Map(sites.map((s) => [s.code, s.id]));
    setLignes(bl.lignes.map((l) => ({ siteId: byCode.get(l.site.code) ?? '', volume: String(Math.round(l.volumePrevuLitres)), pickup: l.pickup ?? null })));
    setSeeded(true);
  }

  // Pickup : la ligne hérite du réglage du site (`pickup === null`). Le bouton
  // n'affiche donc que l'état EFFECTIF ; on ne stocke une valeur explicite que
  // si elle s'écarte du site, pour que le plan suive une correction ultérieure
  // de la fiche site.
  const parId = new Map(sites.map((x) => [x.id, x]));
  const pickupEffectif = (l: LigneEdit) => l.pickup ?? (parId.get(l.siteId)?.accesPickup ?? false);
  const basculerPickup = (i: number) => setLignes((arr) => arr.map((x, j) => {
    if (j !== i) return x;
    const voulu = !pickupEffectif(x);
    const defautSite = parId.get(x.siteId)?.accesPickup ?? false;
    return { ...x, pickup: voulu === defautSite ? null : voulu };
  }));

  // Seuls les sites à cuve sont proposés, et un site déjà choisi sur une autre
  // ligne disparaît des suivantes : une ligne par site.
  const aCuve = (x?: SiteLite) => Number(x?.cuveVolumeLitres ?? 0) > 0;
  const choisis = new Set(lignes.map((l) => l.siteId).filter(Boolean));
  const optionsPour = (siteId: string) => sites
    .filter((x) => x.id === siteId || (aCuve(x) && !choisis.has(x.id)))
    .map((x) => ({ value: x.id, label: `${x.code} - ${x.nom}` }));

  const somme = lignes.reduce((s, l) => s + (Number(l.volume) || 0), 0);
  // Même règle que le serveur : chargé au dépôt + reste reçu d'autres camions.
  // Valeurs exactes, `reportRecu` étant arrondi pour l'affichage.
  const recu = recuExact(bl);
  const charge = Number(bl.volumeChargeLitres) + recu;
  const coherent = lignes.every((l) => l.siteId && Number(l.volume) > 0) && Math.abs(somme - charge) <= TOL;

  const mutation = useMutation({
    mutationFn: () => api.put(`/bons-livraison/${bl.id}/plan`, {
      lignes: lignes.filter((l) => l.siteId && Number(l.volume) > 0).map((l) => ({ siteId: l.siteId, volumePrevuLitres: Number(l.volume), pickup: l.pickup })),
    }),
    onSuccess: (r: { data?: { warnings?: string[] } }) => {
      queryClient.invalidateQueries({ queryKey: ['bon-livraison', bl.id] });
      const w = r.data?.warnings ?? [];
      if (w.length) setWarnings(w); else onClose();
    },
    onError: (e: { response?: { data?: { error?: string } } }) => setError(e.response?.data?.error || 'Erreur'),
  });

  return (
    <Modale onClose={onClose} fermerAuFond={false} className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-gray-800">Plan de livraison - {bl.numeroBL}</h2>
          <BoutonIcone label="Fermer" icon={X} onClick={onClose} />
        </div>
        {error && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}
        {warnings.length > 0 && (
          <div className="mb-3 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800">
            <p className="font-semibold mb-1">Plan enregistré, avec alertes :</p>
            <ul className="list-disc pl-4">{warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
            <div className="mt-2 text-right"><Button type="button" onClick={onClose}>Fermer</Button></div>
          </div>
        )}
        {warnings.length === 0 && (
          <form onSubmit={(e) => { e.preventDefault(); setError(''); mutation.mutate(); }}>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs font-semibold text-gray-500">Sites à approvisionner <span className="font-normal text-gray-500">(sites à cuve, une ligne par site)</span></p>
              <BoutonTexte icon={Plus} className="shrink-0 text-sm" onClick={() => setLignes((l) => [...l, { siteId: '', volume: '', pickup: null }])}>Ajouter un site</BoutonTexte>
            </div>
            <div className="space-y-2">
              {lignes.map((l, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2 max-sm:border-b max-sm:border-gray-100 max-sm:pb-2 sm:flex-nowrap">
                  <div className="flex-1 max-sm:basis-full">
                    <SearchSelect value={l.siteId} onChange={(v) => setLignes((arr) => arr.map((x, j) => j === i ? { ...x, siteId: v } : x))}
                      placeholder="Rechercher un site (nom ou code)…"
                      options={optionsPour(l.siteId)} />
                    {l.siteId && parId.has(l.siteId) && !aCuve(parId.get(l.siteId)) && (
                      <p className="mt-0.5 text-xs text-amber-700">Aucune cuve renseignée sur la fiche de ce site.</p>
                    )}
                  </div>
                  <div className="w-28 shrink-0"><Input aria-label={`Volume de la ligne ${i + 1}, en litres`} type="number" value={l.volume} placeholder="L" onChange={(e) => setLignes((arr) => arr.map((x, j) => j === i ? { ...x, volume: e.target.value } : x))} /></div>
                  <button type="button" onClick={() => basculerPickup(i)} disabled={!l.siteId} aria-pressed={pickupEffectif(l)}
                    title={pickupEffectif(l) ? 'Site inaccessible au camion citerne : livraison par pickup. Cliquer pour revenir à l’accès direct.' : 'Accès direct du camion citerne. Cliquer si le site nécessite un pickup.'}
                    className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium max-sm:min-h-10 disabled:opacity-40 ${pickupEffectif(l) ? 'border-amber-300 bg-amber-100 text-amber-800' : 'border-gray-200 bg-white text-gray-500 hover:bg-gray-50'}`}>
                    <span className="flex items-center gap-1"><Truck size={12} /> Pickup</span>
                  </button>
                  <BoutonIcone label={`Supprimer la ligne ${i + 1}`} icon={Trash2} ton="danger" className="max-sm:ml-auto" onClick={() => setLignes((arr) => arr.filter((_, j) => j !== i))} />
                </div>
              ))}
            </div>
            <div className={`mt-3 flex items-center justify-between rounded-md px-3 py-2 text-sm font-medium ${coherent ? 'bg-green-50 text-green-700' : 'bg-amber-50 text-amber-700'}`}>
              <span>Total plan : {fmtNumber(somme)} L</span>
              <span>{recu > 0 ? `À bord : ${fmtNumber(charge)} L (dont ${fmtNumber(recu)} L reçus d’un autre camion)` : `Chargé : ${fmtNumber(charge)} L`} {coherent ? '✓' : `(écart ${fmtNumber(somme - charge)} L)`}</span>
            </div>
            {lignes.filter((l) => l.siteId && pickupEffectif(l)).length > 0 && (
              <p className="mt-2 text-xs text-amber-700">
                {lignes.filter((l) => l.siteId && pickupEffectif(l)).length} site(s) en pickup : le camion citerne n’y accède pas, prévoir un véhicule de transfert. Le repère figure sur le PDF du plan.
              </p>
            )}
            <div className="flex justify-end gap-2 pt-3">
              <Button type="button" variant="secondary" onClick={onClose}>Annuler</Button>
              <Button type="submit" loading={mutation.isPending} disabled={!coherent}>Enregistrer le plan</Button>
            </div>
          </form>
        )}
      </Modale>
  );
}

interface Transporteur { id: string; nom: string }
interface BCOption { id: string; numero: string; annee: number; trimestre: number; volumesMensuels: { mois: number }[] }
const todayStr = () => new Date().toISOString().slice(0, 10);

// Édition de l'entête du BL (manager) - sert à finaliser un brouillon.
function EditHeaderModal({ bl, onClose }: { bl: BL; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    numeroBL: bl.numeroBL.startsWith('BR-') ? '' : bl.numeroBL,
    immatriculation: bl.immatriculation === 'À AFFECTER' ? '' : bl.immatriculation,
    volumeChargeLitres: String(Math.round(Number(bl.volumeChargeLitres))),
    // Brouillon (réappro prédictif) : la date de chargement stockée est fabriquée
    // (date de planification). On la laisse VIDE pour forcer la saisie de la
    // date réelle du camion à la finalisation ; sinon on garde la date existante.
    dateChargement: bl.numeroBL.startsWith('BR-') ? '' : (bl.dateChargement ? bl.dateChargement.slice(0, 10) : ''),
    transporteurId: bl.transporteur?.id ?? '',
    nomChauffeur: bl.chauffeur?.nom ?? '',
    statut: bl.statut,
    bonCommandeId: bl.bonCommandeId,
    mois: '',
  });
  const [error, setError] = useState('');
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const { data: transporteurs = [] } = useQuery({
    queryKey: ['transporteurs'],
    queryFn: () => api.get('/prestataires', { params: { is_transporteur: true, is_active: true, limit: 100 } }).then((r) => r.data.data as Transporteur[]),
  });
  const { data: chauffeurs = [] } = useQuery({
    queryKey: ['chauffeurs-options'],
    queryFn: () => api.get('/chauffeurs', { params: { actifs: true, limit: 200 } }).then((r) => r.data.data as { id: string; nom: string }[]),
  });

  // Seuls les bons de commande ouverts acceptent un chargement ; si celui du BL
  // est clôturé, il n'est pas dans la liste et le BL ne peut plus en sortir.
  const { data: commandes = [] } = useQuery({
    queryKey: ['bons-commande', { ouverts: true }],
    queryFn: () => api.get('/bons-commande', { params: { statut: 'OUVERT', limit: 100 } }).then((r) => r.data.data as BCOption[]),
  });
  const bcOuvert = commandes.some((c) => c.id === bl.bonCommandeId);
  const cible = form.bonCommandeId !== bl.bonCommandeId ? commandes.find((c) => c.id === form.bonCommandeId) : undefined;
  // Le mois du BL n'existe pas dans la commande choisie : il faut l'y replacer.
  const moisAChoisir = !!cible?.volumesMensuels.length && !cible.volumesMensuels.some((v) => v.mois === bl.mois);

  const mutation = useMutation({
    mutationFn: () => api.put(`/bons-livraison/${bl.id}`, {
      ...(cible && { bonCommandeId: cible.id, ...(moisAChoisir && { mois: Number(form.mois) }) }),
      numeroBL: form.numeroBL, immatriculation: form.immatriculation,
      volumeChargeLitres: Number(form.volumeChargeLitres) || 0,
      dateChargement: form.dateChargement,
      transporteurId: form.transporteurId || null,
      nomChauffeur: form.nomChauffeur || undefined,
      statut: form.statut,
    }),
    onSuccess: (r) => {
      for (const cle of ['bon-livraison', 'bons-livraison', 'bon-commande', 'bons-commande', 'rapprochement', 'manquants']) {
        queryClient.invalidateQueries({ queryKey: [cle] });
      }
      if (cible) {
        toast(`${bl.numeroBL} rattaché au bon de commande ${cible.numero}`, 'success');
        ((r.data.warnings ?? []) as string[]).forEach((w) => toast(w, 'info'));
      }
      onClose();
    },
    onError: (e: { response?: { data?: { error?: string } } }) => setError(e.response?.data?.error || 'Erreur'),
  });

  return (
    <Modale onClose={onClose} fermerAuFond={false} className="max-w-lg">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-gray-800">Entête du bon de livraison</h2>
          <BoutonIcone label="Fermer" icon={X} onClick={onClose} />
        </div>
        {error && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}
        <form onSubmit={(e) => { e.preventDefault(); setError(''); mutation.mutate(); }} className="grid grid-cols-2 gap-3">
          <Field label="N° bon de livraison" required><Input value={form.numeroBL} onChange={(e) => set('numeroBL', e.target.value)} required placeholder="BL-00123" /></Field>
          <Field label="Bon de commande"
            hint={!bcOuvert && commandes.length ? 'Commande clôturée ou annulée : ce bon ne peut plus en être retiré.' : undefined}>
            <Select value={form.bonCommandeId} disabled={!bcOuvert}
              onChange={(e) => setForm((f) => ({ ...f, bonCommandeId: e.target.value, mois: '' }))}
              options={bcOuvert
                ? commandes.map((c) => ({ value: c.id, label: `${c.numero} (T${c.trimestre} ${c.annee})` }))
                : [{ value: bl.bonCommandeId, label: bl.bonCommande?.numero ?? '-' }]} />
          </Field>
          {moisAChoisir && (
            <Field label="Mois dans cette commande" required className="col-span-2"
              hint={`La commande ${cible.numero} ne prévoit rien en ${MOIS[bl.mois].toLowerCase()}.`}>
              <Select value={form.mois} required placeholder="Choisir le mois" onChange={(e) => set('mois', e.target.value)}
                options={cible.volumesMensuels.map((v) => ({ value: String(v.mois), label: MOIS[v.mois] }))} />
            </Field>
          )}
          <Field label="Immatriculation" required><Input value={form.immatriculation} onChange={(e) => set('immatriculation', e.target.value)} required placeholder="TG-1234-AB" /></Field>
          <Field label="Volume chargé (L)" required><Input type="number" value={form.volumeChargeLitres} onChange={(e) => set('volumeChargeLitres', e.target.value)} required /></Field>
          <Field label="Date chargement" required><Input type="date" max={todayStr()} value={form.dateChargement} onChange={(e) => set('dateChargement', e.target.value)} required /></Field>
          <Field label="Transporteur"><Select value={form.transporteurId} onChange={(e) => set('transporteurId', e.target.value)} placeholder="-" options={transporteurs.map((tr) => ({ value: tr.id, label: tr.nom }))} /></Field>
          <Field label="Chauffeur (déclaré au départ)">
            <Input list="chauffeurs-connus-bl" value={form.nomChauffeur} onChange={(e) => set('nomChauffeur', e.target.value)} placeholder="Nom et prénom" />
            <datalist id="chauffeurs-connus-bl">{chauffeurs.map((c) => <option key={c.id} value={c.nom} />)}</datalist>
          </Field>
          {/* « Annulé » ne se choisit pas ici : l'annulation exige un motif et a son propre bouton. */}
          <Field label="Statut"><Select value={form.statut} onChange={(e) => set('statut', e.target.value)} options={['PLANIFIE', 'CHARGE', 'LIVRE', ...(bl.statut === 'ANNULE' ? ['ANNULE'] : [])].map((s) => ({ value: s, label: L_STATUT_BL[s] ?? s }))} /></Field>
          <div className="col-span-2 flex justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" onClick={onClose}>Annuler</Button>
            <Button type="submit" loading={mutation.isPending}>Enregistrer</Button>
          </div>
        </form>
      </Modale>
  );
}


/**
 * Une ligne du plan. Deux apports pour le transporteur :
 *  - « Itinéraire » : le chauffeur doit trouver le site (coordonnées du site).
 *  - le détail des dépotages RÉELS (date + volume) : l'API les envoyait déjà
 *    mais l'écran n'affichait qu'un total ; c'est pourtant la preuve de ce qui
 *    a été réceptionné, et ce sur quoi porte tout litige.
 */
function LignePlan({ ligne: l }: { ligne: Ligne }) {
  const [ouvert, setOuvert] = useState(false);
  const aCoord = l.site.latitude != null && l.site.longitude != null;
  const nbDepotages = l.depotages?.length ?? 0;
  // Réglage de la ligne s'il existe, sinon celui de la fiche site.
  const pickup = l.pickup ?? l.site.accesPickup ?? false;

  return (
    <>
      <tr className="border-b last:border-0">
        <td className="py-2">
          <span className="font-medium text-gray-800">{l.site.nom}</span>
          {pickup && (
            <span
              title="Le camion citerne n'accède pas à ce site : livraison par véhicule de transfert."
              className="ml-2 inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800"
            >
              <Truck size={11} /> Pickup
            </span>
          )}
          {aCoord && (
            <a
              href={`https://www.google.com/maps/dir/?api=1&destination=${l.site.latitude},${l.site.longitude}`}
              target="_blank" rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              title="Ouvrir l'itinéraire vers ce site"
              className="ml-2 inline-flex items-center gap-1 rounded border border-gray-200 px-1.5 py-0.5 text-xs text-gray-600 hover:bg-gray-50"
            >
              <Navigation size={11} /> Itinéraire
            </a>
          )}
        </td>
        <td className="text-gray-600">{l.site.region}</td>
        <td className="text-right">{fmtNumber(Number(l.volumePrevuLitres))}</td>
        <td className="text-right">
          {l.volumeLivreReel > 0 ? fmtNumber(l.volumeLivreReel) : '-'}
          {nbDepotages > 0 && (
            <BoutonTexte className="ml-1.5" onClick={() => setOuvert((o) => !o)}>
              {ouvert ? 'masquer' : `${nbDepotages} dépotage${nbDepotages > 1 ? 's' : ''}`}
            </BoutonTexte>
          )}
        </td>
        <td className={`text-right font-medium ${Math.abs(l.ecart) <= 0.5 ? 'text-gray-500' : l.ecart > 0 ? 'text-blue-600' : 'text-amber-700'}`}>
          {l.volumeLivreReel > 0 ? `${l.ecart > 0 ? '+' : ''}${fmtNumber(l.ecart)}` : '-'}
        </td>
        <td><Badge className={LIGNE_COLORS[l.statut] || ''}>{L_STATUT_LIGNE[l.statut] ?? l.statut}</Badge></td>
      </tr>
      {ouvert && nbDepotages > 0 && (
        <tr className="bg-gray-50/60">
          <td colSpan={6} className="px-3 py-2">
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Réceptions sur ce site</p>
            <ul className="space-y-0.5">
              {l.depotages.map((d) => (
                <li key={d.id} className="flex justify-between text-xs text-gray-700">
                  <span>{fmtDate(d.dateDepotage)}</span>
                  <span className="tabular-nums font-medium">{fmtNumber(Number(d.volumeLitres))} L</span>
                </li>
              ))}
            </ul>
          </td>
        </tr>
      )}
    </>
  );
}

/**
 * Clôture d'un chargement : le geste qui SOLDE un camion. Tant que le reste en
 * citerne n'est pas ventilé (retour dépôt / perte / report), il reste un
 * manquant camion perpétuel - et rien ne distingue un retour honnête d'un
 * siphonnage. La somme des trois destinations doit égaler le reste.
 */
function ClotureModal({ bl, reste, onClose }: { bl: BL; reste: number; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [retour, setRetour] = useState('');
  const [perte, setPerte] = useState('');
  const [report, setReport] = useState('');
  const [reportSurBlId, setReportSurBlId] = useState('');
  const [motif, setMotif] = useState('');
  const [bonRetourPath, setBonRetourPath] = useState('');
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');

  const num = (v: string) => (v.trim() === '' ? 0 : Number(v.replace(',', '.')) || 0);
  const somme = num(retour) + num(perte) + num(report);
  const equilibre = Math.abs(somme - reste) <= TOL;

  // Cibles de report : chargements ouverts (ni brouillon, ni annulés, ni clos).
  const { data: cibles = [] } = useQuery({
    queryKey: ['bls-report', bl.id],
    queryFn: () => api.get('/bons-livraison', { params: { limit: 50 } })
      .then((r) => (r.data.data as BL[]).filter((x) => x.id !== bl.id && !x.isBrouillon && x.statut !== 'ANNULE' && !x.dateCloture)),
    enabled: num(report) > TOL,
  });

  const mutation = useMutation({
    mutationFn: () => api.post(`/bons-livraison/${bl.id}/cloturer`, {
      resteRetourDepotLitres: num(retour),
      restePerteLitres: num(perte),
      resteReportLitres: num(report),
      reportSurBlId: num(report) > TOL ? reportSurBlId : undefined,
      motifCloture: motif || undefined,
      bonRetourPath: bonRetourPath || undefined,
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['bon-livraison', bl.id] });
      onClose();
    },
    onError: (e: { response?: { data?: { error?: string } } }) => setError(e.response?.data?.error ?? 'Clôture impossible'),
  });

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setUploading(true);
    try { setBonRetourPath(await uploadPdfBl(f)); }
    catch { setError('Envoi du bon de retour impossible'); }
    finally { setUploading(false); }
  };

  return (
    <Modale onClose={onClose} className="max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-lg font-bold text-gray-800">Clôturer le chargement {bl.numeroBL}</h2>
          <BoutonIcone label="Fermer" icon={X} onClick={onClose} />
        </div>
        <p className="mb-4 text-xs text-gray-500">
          Reste en citerne à expliquer : <strong className="text-gray-800">{fmtNumber(reste)} L</strong>
          {' '}({fmtNumber(Number(bl.volumeChargeLitres) + recuExact(bl))} L à bord − {fmtNumber(Number(bl.volumeChargeLitres) + recuExact(bl) - reste)} L livrés).
        </p>

        <form onSubmit={(e) => { e.preventDefault(); setError(''); mutation.mutate(); }} className="space-y-3">
          <Field label="Retour au dépôt (L)">
            <Input type="number" value={retour} onChange={(e) => setRetour(e.target.value)} placeholder="0" />
          </Field>
          {num(retour) > TOL && (
            <div>
              <label id="champ-bon-de-retour-signe-label" htmlFor="champ-bon-de-retour-signe" className="mb-1 block text-xs text-gray-600">Bon de retour signé du dépôt *</label>
              <input id="champ-bon-de-retour-signe" type="file" accept="application/pdf,image/*" onChange={(e) => onFile(e.target.files?.[0])}
                className="block w-full text-xs text-gray-600 file:mr-3 file:rounded-lg file:border-0 file:bg-gray-100 file:px-3 file:py-1.5" />
              {uploading && <p className="mt-1 text-xs text-gray-500">Envoi…</p>}
              {bonRetourPath && <p className="mt-1 text-xs text-green-700">Pièce jointe enregistrée.</p>}
            </div>
          )}
          <Field label="Perte constatée (L)">
            <Input type="number" value={perte} onChange={(e) => setPerte(e.target.value)} placeholder="0" />
          </Field>
          <Field label="Report sur un autre chargement (L)">
            <Input type="number" value={report} onChange={(e) => setReport(e.target.value)} placeholder="0" />
          </Field>
          {num(report) > TOL && (
            <Field label="Chargement qui reprend ce reste *">
              <SearchSelect value={reportSurBlId} onChange={setReportSurBlId} placeholder="Rechercher un chargement (N° BL ou camion)…"
                options={cibles.map((c) => ({ value: c.id, label: `${c.numeroBL} · ${c.immatriculation}` }))} />
            </Field>
          )}
          <Field label={num(perte) > TOL ? 'Motif (obligatoire pour une perte) *' : 'Motif / observations'}>
            <Input value={motif} onChange={(e) => setMotif(e.target.value)} placeholder="Ex. fuite constatée au dépotage du site X" />
          </Field>

          <div className={`rounded-lg px-3 py-2 text-sm ${equilibre ? 'bg-green-50 text-green-800' : 'bg-amber-50 text-amber-800'}`}>
            Ventilé : {fmtNumber(somme)} L / {fmtNumber(reste)} L
            {!equilibre && ` - écart de ${fmtNumber(Math.abs(somme - reste))} L`}
          </div>
          {error && <p className="text-sm text-red-600">{error}</p>}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="secondary" onClick={onClose}>Annuler</Button>
            <Button type="submit" loading={mutation.isPending} disabled={!equilibre || uploading}>Clôturer</Button>
          </div>
        </form>
      </Modale>
  );
}

/** Annulation d'un bon réel : il reste consultable mais sort de tous les calculs. */
function AnnulationModal({ bl, onClose, onFait }: { bl: BL; onClose: () => void; onFait: () => void }) {
  const [motif, setMotif] = useState('');
  const [error, setError] = useState('');
  const mutation = useMutation({
    mutationFn: () => api.put(`/bons-livraison/${bl.id}`, { statut: 'ANNULE', motifAnnulation: motif.trim() }),
    onSuccess: () => { toast(`Bon de livraison ${bl.numeroBL} annulé`, 'success'); onFait(); onClose(); },
    onError: (e) => setError(errorMessage(e, 'Annulation impossible')),
  });
  return (
    <Modale onClose={onClose} fermerAuFond={false} className="max-w-lg">
      <div className="mb-1 flex items-center justify-between">
        <h2 className="text-lg font-bold text-gray-800">Annuler le bon {bl.numeroBL}</h2>
        <BoutonIcone label="Fermer" icon={X} onClick={onClose} />
      </div>
      <p className="mb-4 text-sm text-gray-600">
        Le bon reste consultable, avec son motif, mais ses {fmtNumber(Number(bl.volumeChargeLitres))} L ne comptent plus
        dans le bon de commande ni dans les rapports. Son numéro reste pris.
      </p>
      <form onSubmit={(e) => { e.preventDefault(); setError(''); mutation.mutate(); }} className="space-y-3">
        <Field label="Motif de l'annulation" required hint="5 caractères minimum.">
          <Textarea rows={3} value={motif} onChange={(e) => setMotif(e.target.value)} placeholder="Ex. camion non parti du dépôt" />
        </Field>
        {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>Retour</Button>
          <Button type="submit" variant="danger" loading={mutation.isPending} disabled={motif.trim().length < 5}>Annuler le bon</Button>
        </div>
      </form>
    </Modale>
  );
}

export default function BonLivraisonDetailPage() {
  const { id } = useParams<{ id: string }>();
  // Ouvert depuis un bon de commande : « Retour » y ramène, pas à la liste des BL.
  const bc = useSearchParams().get('bc');
  const retour = bc && /^[\w-]+$/.test(bc) ? `/carburant/commandes/${bc}` : '/carburant/livraisons';
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const role = (session?.user as { role?: string })?.role ?? '';
  const isManager = role === 'MANAGER' || role === 'ADMIN';
  const [showPlan, setShowPlan] = useState(false);
  const [showHeader, setShowHeader] = useState(false);
  const [showCloture, setShowCloture] = useState(false);
  const [showAnnulation, setShowAnnulation] = useState(false);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['bon-livraison', id],
    queryFn: () => api.get(`/bons-livraison/${id}`).then((r) => r.data.data as BL),
  });

  // Les litres du bon sont repris par les listes, le bon de commande et ses rapports.
  const rafraichir = () => {
    for (const cle of ['bons-livraison', 'bon-commande', 'bons-commande', 'rapprochement', 'manquants']) {
      queryClient.invalidateQueries({ queryKey: [cle] });
    }
  };

  // Suppression définitive : brouillon par le manager, bon réel par
  // l'administrateur seul. L'API refuse tout bon portant des dépotages.
  const supprimer = useMutation({
    mutationFn: () => api.delete(`/bons-livraison/${id}`),
    onSuccess: () => { rafraichir(); router.push(retour); },
    onError: (e) => toast(errorMessage(e, 'Suppression impossible'), 'error'),
  });

  if (isLoading) return <Loading />;
  if (isError || !data) return <div className="p-6"><ErrorState /></div>;

  const totalLivreReel = data.lignes.reduce((s, l) => s + l.volumeLivreReel, 0);
  // Ce qui n'est pas encore descendu du camion (jamais négatif : une
  // sur-livraison ne se lit pas comme un reste).
  // Volume réellement embarqué = chargé au dépôt + reports reçus. Sans les
  // compter, ce camion livrait plus qu'il n'avait « chargé » et ressortait en
  // sur-livraison pour avoir fait ce qui était prévu.
  const reportRecu = data.reportRecu ?? 0;
  const volumeDisponible = Number(data.volumeChargeLitres) + reportRecu;
  const resteCiterne = Math.max(0, volumeDisponible - totalLivreReel);
  const hasPlan = data.lignes.length > 0;
  const nbDepotages = data.lignes.reduce((s, l) => s + l.depotages.length, 0);
  const clos = !!data.dateCloture;
  // Clôturable : un chargement réel, non annulé, pas déjà soldé.
  const peutCloturer = isManager && !clos && !data.isBrouillon && data.statut !== 'ANNULE';

  return (
    <div>
      <PageHeader
        title={`Bon de livraison ${data.numeroBL}`}
        subtitle={`${MOIS[data.mois]} ${data.annee} · BC ${data.bonCommande?.numero ?? ''} · Camion ${data.immatriculation}`}
        backHref={retour}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {hasPlan && <Button variant="secondary" icon={Download} onClick={() => downloadFile(`/bons-livraison/${data.id}/plan.xlsx`, `plan-${data.numeroBL}.xlsx`)}>Excel</Button>}
            {hasPlan && <Button variant="secondary" icon={FileText} onClick={() => downloadFile(`/bons-livraison/${data.id}/plan.pdf`, `plan-${data.numeroBL}.pdf`)}>PDF</Button>}
            {isManager && <Button variant="secondary" icon={Pencil} onClick={() => setShowHeader(true)}>Entête</Button>}
            {isManager && <Button icon={hasPlan ? Pencil : Plus} onClick={() => setShowPlan(true)}>{hasPlan ? 'Éditer le plan' : 'Générer le plan'}</Button>}
            {peutCloturer && (
              <Button variant="secondary" icon={CheckCircle2} onClick={() => setShowCloture(true)}>Clôturer</Button>
            )}
            {isManager && data.isBrouillon && (
              <Button variant="secondary" icon={Trash2} loading={supprimer.isPending}
                onClick={() => {
                  if (window.confirm(`Annuler le brouillon ${data.numeroBL} ? Il sera supprimé du plan d'approvisionnement.`)) {
                    supprimer.mutate();
                  }
                }}>
                Annuler le brouillon
              </Button>
            )}
          </div>
        }
      />

      {data.statut === 'ANNULE' && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          Bon annulé : ses litres ne comptent plus dans le bon de commande ni dans les rapports. Le motif figure dans les observations.
        </div>
      )}

      {clos && (
        <div className="mb-4 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">
          Chargement clôturé le {fmtDate(data.dateCloture!)} - le reste en citerne a été ventilé, ce camion ne compte plus dans les écarts.
          {data.motifCloture ? ` Motif : ${data.motifCloture}` : ''}
        </div>
      )}

      {data.numeroBL.startsWith('BR-') && (
        <div className="mb-4 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800">
          Brouillon généré par le réapprovisionnement prédictif - finalisez l’entête (N° BL réel, camion, transporteur) puis ajustez le plan si besoin.
        </div>
      )}

      <div className="grid md:grid-cols-2 gap-4 mb-4">
        <div className="bg-white rounded-xl border border-gray-100 p-5">
          <h3 className="font-semibold text-gray-700 text-sm mb-2">Détails du chargement</h3>
          <Row label="N° client" value={data.numeroClient ?? '-'} />
          <Row label="Transporteur" value={data.transporteur?.nom ?? '-'} />
          <Row label="Camion" value={data.immatriculation} />
          {/* Le chauffeur déclaré est la référence du contrôle terrain : sans lui,
              la signature manuscrite exigée au dépotage ne valait rien en litige. */}
          <Row label="Chauffeur déclaré" value={data.chauffeur?.nom ?? <span className="text-amber-700">non déclaré</span>} />
          {data.vehicule?.capaciteCiterneLitres != null && (
            <Row label="Capacité citerne" value={`${fmtNumber(Number(data.vehicule.capaciteCiterneLitres))} L`} />
          )}
          <Row label="Volume chargé" value={`${fmtNumber(Number(data.volumeChargeLitres))} L`} />
          <Row label="Date chargement" value={fmtDate(data.dateChargement)} />
          {data.dateTraitement && <Row label="Date traitement" value={fmtDate(data.dateTraitement)} />}
          {(data.blPdfPath || data.bordereauPdfPath) && (
            <div className="flex gap-2 pt-3">
              {data.blPdfPath && <a href={data.blPdfUrl ?? undefined} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs text-gray-700 hover:bg-gray-50"><FileText size={13} className="text-red-600" /> PDF du BL</a>}
              {data.bordereauPdfPath && <a href={data.bordereauPdfUrl ?? undefined} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs text-gray-700 hover:bg-gray-50"><FileText size={13} className="text-red-600" /> Bordereau</a>}
            </div>
          )}
        </div>
        <div className={`rounded-xl border p-5 ${data.coherenceCharge ? 'border-green-100 bg-green-50/50' : 'border-amber-200 bg-amber-50/60'}`}>
          <h3 className="font-semibold text-sm mb-2 flex items-center gap-2">
            {data.coherenceCharge ? <CheckCircle2 size={16} className="text-green-700" /> : <AlertTriangle size={16} className="text-amber-700" />}
            Contrôle de cohérence
          </h3>
          <Row label="Total du plan (prévu)" value={`${fmtNumber(data.sommeLignes)} L`} />
          <Row label="Volume chargé camion" value={`${fmtNumber(Number(data.volumeChargeLitres))} L`} />
          {reportRecu > 0 && (
            <Row
              label="Reste reçu d'un autre chargement"
              value={
                <span className="text-blue-700">
                  +{fmtNumber(reportRecu)} L
                  {data.reportsRecus?.length ? ` (${data.reportsRecus.map((r) => r.numeroBL).join(', ')})` : ''}
                </span>
              }
            />
          )}
          <Row label="Total livré (réel)" value={`${fmtNumber(totalLivreReel)} L`} />
          {/* Ce qui reste dans la citerne : c'est l'écart camion sur lequel le
              pilotage interpelle le transporteur - il doit le voir en premier. */}
          <Row label="Reste à livrer (citerne)"
            value={<span className={resteCiterne > 0.5 ? 'text-amber-700 font-semibold' : 'text-green-700 font-semibold'}>
              {fmtNumber(resteCiterne)} L
            </span>} />
          {/* Ventilation du reste : la preuve que le camion est soldé. */}
          {clos && (
            <div className="mt-2 border-t pt-2">
              <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Reste ventilé à la clôture</p>
              {Number(data.resteRetourDepotLitres) > 0 && <Row label="Retour au dépôt" value={`${fmtNumber(Number(data.resteRetourDepotLitres))} L`} />}
              {Number(data.restePerteLitres) > 0 && <Row label="Perte constatée" value={`${fmtNumber(Number(data.restePerteLitres))} L`} />}
              {Number(data.resteReportLitres) > 0 && (
                <Row label="Reporté sur un autre chargement"
                  value={`${fmtNumber(Number(data.resteReportLitres))} L${data.reportSurBl ? ` → ${data.reportSurBl.numeroBL}` : ''}`} />
              )}
              {data.bonRetourUrl && (
                <a href={data.bonRetourUrl} target="_blank" rel="noopener noreferrer"
                  className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-700 hover:bg-gray-50">
                  <FileText size={13} className="text-red-600" /> Bon de retour
                </a>
              )}
            </div>
          )}
          <p className={`mt-2 text-sm font-medium ${data.coherenceCharge ? 'text-green-700' : 'text-amber-700'}`}>
            {!hasPlan ? 'Plan non encore défini par le manager.' : data.coherenceCharge ? `Plan cohérent : Σ sites = volume ${reportRecu > 0 ? 'à bord' : 'chargé'}.` : `Incohérence : la somme des volumes prévus diffère du volume ${reportRecu > 0 ? 'à bord' : 'chargé'}.`}
          </p>
        </div>
      </div>

      {/* Plan de livraison : sites + prévu vs livré réel */}
      <div className="bg-white rounded-xl border border-gray-100 p-5">
        <h3 className="font-semibold text-gray-700 text-sm mb-3">Plan de livraison ({data.lignes.length} sites)</h3>
        {!hasPlan ? (
          <p className="text-sm text-gray-500">Aucun plan. {isManager ? 'Cliquez sur « Générer le plan » pour associer les sites à ce chargement.' : 'Le manager doit générer le plan.'}</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-gray-500 text-xs border-b">
                <th className="text-left py-2">Site</th>
                <th className="text-left">Région</th>
                <th className="text-right">Prévu (L)</th>
                <th className="text-right">Livré réel (L)</th>
                <th className="text-right">Écart</th>
                <th className="text-left">Statut</th>
              </tr>
            </thead>
            <tbody>
              {data.lignes.map((l) => (
                <LignePlan key={l.id} ligne={l} />
              ))}
            </tbody>
          </table>
        )}
      </div>

      {data.observations && (
        <div className="bg-white rounded-xl border border-gray-100 p-5 mt-4">
          <h3 className="font-semibold text-gray-700 text-sm mb-1">Observations</h3>
          <p className="text-sm text-gray-600 whitespace-pre-line">{data.observations}</p>
        </div>
      )}

      {/* Retirer un bon réel : en bas de page, à l'écart des actions courantes. */}
      {!data.isBrouillon && (role === 'ADMIN' || (isManager && data.statut !== 'ANNULE')) && (
        <div className="bg-white rounded-xl border border-gray-100 p-5 mt-4">
          <h3 className="font-semibold text-gray-700 text-sm mb-1">Bon erroné ?</h3>
          {nbDepotages > 0 ? (
            <p className="text-sm text-gray-600">
              Ce bon ne peut être ni annulé ni supprimé : {compter(nbDepotages, 'dépotage y est rattaché', 'dépotages y sont rattachés')} et
              ce carburant compte dans le stock des sites. Corrigez ou supprimez d’abord les dépotages concernés.
            </p>
          ) : (
            <>
              <p className="text-sm text-gray-600">
                {data.statut !== 'ANNULE' && 'Annuler garde le bon et son motif, sans compter ses litres. '}
                {role === 'ADMIN' && 'Supprimer l’efface définitivement et libère son numéro.'}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {data.statut !== 'ANNULE' && (
                  <Button variant="secondary" icon={Ban} onClick={() => setShowAnnulation(true)}>Annuler le bon</Button>
                )}
                {role === 'ADMIN' && (
                  <Button variant="danger" icon={Trash2} loading={supprimer.isPending}
                    onClick={() => {
                      if (window.confirm(
                        `Supprimer définitivement le bon ${data.numeroBL} (${fmtNumber(Number(data.volumeChargeLitres))} L, camion ${data.immatriculation}) ?\n`
                        + 'Il ne pourra pas être récupéré.'
                      )) supprimer.mutate();
                    }}>
                    Supprimer
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {showPlan && <EditPlanModal bl={data} onClose={() => setShowPlan(false)} />}
      {showHeader && <EditHeaderModal bl={data} onClose={() => setShowHeader(false)} />}
      {showAnnulation && (
        <AnnulationModal
          bl={data}
          onClose={() => setShowAnnulation(false)}
          onFait={() => { rafraichir(); queryClient.invalidateQueries({ queryKey: ['bon-livraison', id] }); }}
        />
      )}
      {showCloture && <ClotureModal bl={data} reste={resteCiterne} onClose={() => setShowCloture(false)} />}
    </div>
  );
}
