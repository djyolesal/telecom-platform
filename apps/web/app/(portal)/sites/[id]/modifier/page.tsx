'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Save, Trash2 } from 'lucide-react';
import { api } from '@/lib/api';
import { PageHeader } from '@/components/shared/PageHeader';
import { FormCard, Field, Input, Select } from '@/components/shared/Form';
import { Button } from '@/components/shared/Button';
import { SearchSelect } from '@/components/shared/SearchSelect';
import { Loading, ErrorState } from '@/components/shared/states';
import { regionOptions, POWER_CONFIGS, TYPES_PYLONE, FORMES_CUVE, OUI_NON, ACCES_OPTIONS } from '@/lib/constants';
import { explicationEnergie, libelleRoleGE, roleGE, rolesSupplementaires } from '@/lib/energie';
import { useTypesLiaison } from '@/lib/liaisons';
import { volumeMaxLitres, resoudreConfigCuve, LIBELLES_SOURCE_CUVE, type ConfigCuve, type PointBaremage } from '@/lib/cuve';
import { useZonesMaintenance } from '@/lib/zones';

export default function ModifierSitePage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    code: '', nom: '', region: '', ville: '', adresse: '',
    powerConfig: 'CEET_GE', puissanceGEkva: '0',
    latitude: '', longitude: '', lotId: '', lotSolaireId: '',
    hasClimatiseur: 'false', hasExtincteurs: 'false', typePylone: '', typeSite: '', dateMiseEnService: '',
    accesPickup: 'false',
    cuveVolumeLitres: '', formeCuve: '', cuveDimensions: '',
    cuveLongueurCm: '', cuveLargeurCm: '', cuveHauteurCm: '', cuveDiametreCm: '', modeleCuveId: '', zoneMaintenanceId: '',
    hasGardien: 'false', gardiennageNuitSeulement: 'false', societeGardiennage: '', gardiennagePrestataireId: '', telephoneSite: '',
    parentTransmissionId: '', typeLiaison: '', nodeId: '',
    marqueGE: '',
  });
  const { data: societesGardiennage } = useQuery({
    queryKey: ['prestataires-gardiennage'],
    queryFn: () => api.get('/prestataires', { params: { is_gardiennage: 'true', is_active: 'true', limit: 200 } }).then((r) => r.data.data as { id: string; nom: string }[]),
  });
  const gardiennageOptions = (societesGardiennage ?? []).map((p) => ({ value: p.id, label: p.nom }));
  const [error, setError] = useState('');
  // Groupes électrogènes supplémentaires (GE n°2, 3…). Le GE n°1 = champs statut/puissance ci-dessus.
  const [extraGEs, setExtraGEs] = useState<{ puissanceKva: string; statut: string; marque: string }[]>([]);
  // Table de barémage de la cuve (hauteur cm → litres) : prioritaire sur les
  // dimensions pour la conversion. Remplacée en bloc à l'enregistrement.
  const [bareme, setBareme] = useState<{ hauteurCm: string; litres: string }[]>([]);
  const [collerBareme, setCollerBareme] = useState(false);
  const [texteBareme, setTexteBareme] = useState('');

  const { data: site, isLoading, isError } = useQuery({
    queryKey: ['site', id],
    queryFn: () => api.get(`/sites/${id}`).then((r) => r.data.data),
  });

  const { data: typesPylone } = useQuery({
    queryKey: ['types-pylone'],
    queryFn: () => api.get('/types-pylone').then((r) => r.data.data as { code: string; libelle: string }[]),
  });
  const pyloneOptions = typesPylone?.map((t) => ({ value: t.code, label: t.libelle })) ?? TYPES_PYLONE;
  const { data: zonesMaintenance } = useZonesMaintenance();
  // Modèles de cuve (5000 L, 3000 L…) : un barème partagé par catégorie.
  const { data: modelesCuve } = useQuery({
    queryKey: ['modeles-cuve'],
    queryFn: () => api.get('/modeles-cuve').then((r) => r.data.data as {
      id: string; nom: string; capaciteLitres: number; isActive: boolean; calculable: boolean;
    }[]),
  });
  const { data: modeleChoisi } = useQuery({
    queryKey: ['modele-cuve', form.modeleCuveId],
    queryFn: () => api.get(`/modeles-cuve/${form.modeleCuveId}`).then((r) => r.data.data as {
      id: string; nom: string; capaciteLitres: number; formeCuve: ConfigCuve['formeCuve'];
      longueurCm: number | null; largeurCm: number | null; hauteurCm: number | null; diametreCm: number | null;
      baremage: PointBaremage[];
    }),
    enabled: !!form.modeleCuveId,
  });
  const { data: typesSite } = useQuery({
    queryKey: ['types-site'],
    queryFn: () => api.get('/types-site').then((r) => r.data.data as { code: string; libelle: string }[]),
  });
  const { data: lots } = useQuery({
    queryKey: ['lots-select'],
    queryFn: () => api.get('/lots', { params: { limit: 500 } }).then((r) => r.data.data),
  });
  const { data: tousSites } = useQuery({
    queryKey: ['sites-all'],
    queryFn: () => api.get('/sites', { params: { all: 'true' } }).then((r) => r.data.data as { id: string; nom: string }[]),
    staleTime: 5 * 60_000,
  });
  const parentOptions = (tousSites ?? []).filter((s) => s.id !== id).map((s) => ({ value: s.id, label: s.nom }));

  // Référentiel des types de liaison ; une valeur héritée hors référentiel reste sélectionnable.
  const { liste: typesLiaisonRef } = useTypesLiaison();
  const typeLiaisonOptions = [
    ...(form.typeLiaison && !typesLiaisonRef.some((t) => t.code === form.typeLiaison)
      ? [{ value: form.typeLiaison, label: form.typeLiaison }] : []),
    ...typesLiaisonRef.map((t) => ({ value: t.code, label: `${t.code} - ${t.libelle} (${t.constructeur})` })),
  ];

  // Deux découpages : lots passifs/actifs pour le rattachement principal,
  // lots SOLAIRES pour le contrat solaire.
  const lotOptions = (lots ?? [])
    .filter((l: { contrat?: string }) => l.contrat !== 'SOLAIRE')
    .map((l: { id: string; code: string; nom: string }) => ({ value: l.id, label: `${l.code} - ${l.nom}` }));
  const lotSolaireOptions = (lots ?? [])
    .filter((l: { contrat?: string }) => l.contrat === 'SOLAIRE')
    .map((l: { id: string; code: string; nom: string }) => ({ value: l.id, label: `${l.code} - ${l.nom}` }));

  useEffect(() => {
    if (!site) return;
    const propre = site.cuvePropre ?? site;
    setForm({
      code: site.code ?? '',
      nom: site.nom ?? '',
      region: site.region ?? '',
      ville: site.ville ?? '',
      adresse: site.adresse ?? '',
      powerConfig: site.powerConfig ?? 'CEET_GE',
      puissanceGEkva: site.puissanceGEkva != null ? String(site.puissanceGEkva) : '0',
      latitude: site.latitude != null ? String(site.latitude) : '',
      longitude: site.longitude != null ? String(site.longitude) : '',
      lotId: site.lotId ?? '',
      lotSolaireId: site.lotSolaireId ?? '',
      hasClimatiseur: site.hasClimatiseur ? 'true' : 'false',
      accesPickup: site.accesPickup ? 'true' : 'false',
      hasExtincteurs: site.hasExtincteurs ? 'true' : 'false',
      typePylone: site.typePylone ?? '',
      typeSite: site.typeSite ?? '',
      dateMiseEnService: site.dateMiseEnService ? String(site.dateMiseEnService).slice(0, 10) : '',
      cuveVolumeLitres: site.cuveVolumeLitres != null ? String(site.cuveVolumeLitres) : '',
      // La configuration STOCKÉE sur la fiche (les champs de premier niveau de
      // l'API sont la conversion qui fait foi, éventuellement celle du modèle).
      formeCuve: propre.formeCuve ?? '',
      cuveDimensions: site.cuveDimensions ?? '',
      cuveLongueurCm: propre.cuveLongueurCm != null ? String(propre.cuveLongueurCm) : '',
      cuveLargeurCm: propre.cuveLargeurCm != null ? String(propre.cuveLargeurCm) : '',
      cuveHauteurCm: propre.cuveHauteurCm != null ? String(propre.cuveHauteurCm) : '',
      cuveDiametreCm: propre.cuveDiametreCm != null ? String(propre.cuveDiametreCm) : '',
      modeleCuveId: site.modeleCuve?.id ?? '',
      zoneMaintenanceId: site.zoneMaintenance?.id ?? '',
      hasGardien: site.hasGardien ? 'true' : 'false',
      gardiennageNuitSeulement: site.gardiennageNuitSeulement ? 'true' : 'false',
      societeGardiennage: site.societeGardiennage ?? '',
      gardiennagePrestataireId: site.gardiennagePrestataireId ?? '',
      telephoneSite: site.telephoneSite ?? '',
      parentTransmissionId: site.parentTransmissionId ?? '',
      typeLiaison: site.typeLiaison ?? '',
      nodeId: site.nodeId ?? '',
      marqueGE: (site.groupes as { numero: number; marque?: string | null }[] | undefined)?.find((g) => g.numero === 1)?.marque ?? '',
    });
    const extras = (site.groupes ?? [])
      .filter((g: { numero: number }) => g.numero > 1)
      .sort((a: { numero: number }, b: { numero: number }) => a.numero - b.numero)
      .map((g: { puissanceKva: number; statut: string; marque?: string | null }) => ({ puissanceKva: String(g.puissanceKva ?? 0), statut: g.statut ?? 'GE_SECOURS', marque: g.marque ?? '' }));
    setExtraGEs(extras);
    setBareme(((propre.baremage ?? []) as { hauteurCm: number; litres: number }[])
      .map((b) => ({ hauteurCm: String(Number(b.hauteurCm)), litres: String(Number(b.litres)) })));
  }, [site]);

  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  // Éligibilité solaire : seuls les sites hybrides ou solaires (config avec
  // panneaux) peuvent porter un lot solaire. Miroir de la règle serveur.
  const solaireEligible = ['HYBRIDE_GE', 'HYBRIDE_CEET_GE', 'SOLAIRE_UNIQUEMENT'].includes(form.powerConfig);
  // Changer la config vers une valeur sans panneaux retire d'office le lot
  // solaire (le serveur refuserait sinon la sauvegarde).
  const onPowerConfigChange = (v: string) => setForm((f) => ({
    ...f,
    powerConfig: v,
    ...(['HYBRIDE_GE', 'HYBRIDE_CEET_GE', 'SOLAIRE_UNIQUEMENT'].includes(v) ? {} : { lotSolaireId: '' }),
  }));

  // Le rôle du GE découle de la configuration : il s'affiche, il ne se choisit
  // pas. Seul un groupe supplémentaire d'un site 100 % GE garde un choix.
  const role = roleGE(form.powerConfig);
  const avecGE = role !== 'PAS_DE_GE';
  const rolesExtra = rolesSupplementaires(form.powerConfig);
  const roleExtra = (statut: string) => (rolesExtra.some((r) => r.value === statut) ? statut : rolesExtra[0]?.value ?? 'GE_SECOURS');
  // Ce que l'enregistrement va changer au groupe, dit AVANT de cliquer : une
  // fiche contradictoire peut l'être par sa configuration.
  const groupesEnregistres = (site?.groupes ?? []) as { numero: number; statut: string }[];
  const changementGE = !site ? null
    : !avecGE && groupesEnregistres.length
      ? `Cette configuration ne comporte pas de GE : ${groupesEnregistres.length > 1 ? `les ${groupesEnregistres.length} groupes enregistrés seront retirés` : 'le groupe enregistré sera retiré'} du site (historique conservé). Si un groupe est bien sur place, choisissez une configuration avec GE.`
      : avecGE && site.statutGE !== role
        ? `Cette fiche indique « ${libelleRoleGE(site.statutGE)} ». Avec cette configuration, l'enregistrement passera à « ${libelleRoleGE(role)} ». Si ce n'est pas le cas sur le terrain, corrigez la configuration.`
        : null;

  // Points de barème valides (lignes vides ignorées) pour l'API et l'aperçu.
  // La hauteur 0 est un point LÉGITIME (« cuve vide → volume résiduel ») : le
  // moteur de conversion et l'API l'acceptent, le formulaire aussi. Les lignes
  // vides se filtrent donc sur la chaîne saisie et non sur la valeur, sinon
  // Number('') === 0 les ferait passer pour un point à 0 cm.
  const pointsBareme = () => bareme
    .filter((b) => b.hauteurCm.trim() !== '' && b.litres.trim() !== '')
    .map((b) => ({ hauteurCm: Number(b.hauteurCm), litres: Number(b.litres) }))
    .filter((p) => Number.isFinite(p.hauteurCm) && Number.isFinite(p.litres) && p.hauteurCm >= 0 && p.litres >= 0);

  // Aperçu en direct : la config telle que saisie → volume théorique + écart
  // au volume nominal (même moteur que le serveur et le mobile).
  const configCuve: ConfigCuve = {
    formeCuve: (form.formeCuve || null) as ConfigCuve['formeCuve'],
    cuveLongueurCm: form.cuveLongueurCm ? Number(form.cuveLongueurCm) : null,
    cuveLargeurCm: form.cuveLargeurCm ? Number(form.cuveLargeurCm) : null,
    cuveHauteurCm: form.cuveHauteurCm ? Number(form.cuveHauteurCm) : null,
    cuveDiametreCm: form.cuveDiametreCm ? Number(form.cuveDiametreCm) : null,
    baremage: pointsBareme(),
  };
  // Avec un modèle : la conversion qui fera foi (barème propre, sinon modèle,
  // sinon dimensions) et la capacité du modèle, que le serveur imposera.
  const modeleActif = form.modeleCuveId && modeleChoisi?.id === form.modeleCuveId ? modeleChoisi : null;
  const resolu = resoudreConfigCuve(configCuve, modeleActif ? {
    formeCuve: modeleActif.formeCuve, cuveLongueurCm: modeleActif.longueurCm, cuveLargeurCm: modeleActif.largeurCm,
    cuveHauteurCm: modeleActif.hauteurCm, cuveDiametreCm: modeleActif.diametreCm, baremage: modeleActif.baremage,
  } : null);
  const volumeTheorique = volumeMaxLitres(resolu.config);
  const capaciteModele = form.modeleCuveId ? modelesCuve?.find((m) => m.id === form.modeleCuveId)?.capaciteLitres ?? null : null;
  const nominal = capaciteModele ?? (form.cuveVolumeLitres ? Number(form.cuveVolumeLitres) : null);
  const optionsModeles = (modelesCuve ?? [])
    .filter((m) => m.isActive || m.id === form.modeleCuveId)
    .map((m) => ({ value: m.id, label: `${m.nom}${m.calculable ? '' : ' (non calculable)'}${m.isActive ? '' : ' - désactivé'}` }));
  const ecartPct = volumeTheorique != null && nominal
    ? Math.round(Math.abs(volumeTheorique - nominal) / nominal * 1000) / 10 : null;

  const collerLignesBareme = () => {
    // Formats acceptés : « hauteur;litres », « hauteur<tab>litres », « hauteur litres » — une ligne par point.
    const points = texteBareme.split(/\r?\n/)
      .map((l) => l.trim().split(/[;\t ]+/).map((v) => Number(v.replace(',', '.'))))
      .filter((v) => v.length >= 2 && Number.isFinite(v[0]) && Number.isFinite(v[1]))
      .map(([h, l]) => ({ hauteurCm: String(h), litres: String(l) }));
    if (points.length) { setBareme(points); setCollerBareme(false); setTexteBareme(''); }
  };

  const mutation = useMutation({
    mutationFn: async () => {
      await api.put(`/sites/${id}`, {
        code: form.code, nom: form.nom, region: form.region, ville: form.ville || null,
        adresse: form.adresse || null, powerConfig: form.powerConfig,
        puissanceGEkva: avecGE ? Number(form.puissanceGEkva) || 0 : 0,
        latitude: form.latitude ? Number(form.latitude) : null,
        longitude: form.longitude ? Number(form.longitude) : null,
        lotId: form.lotId || null,
        lotSolaireId: form.lotSolaireId || null,
        hasClimatiseur: form.hasClimatiseur === 'true',
        accesPickup: form.accesPickup === 'true',
        hasExtincteurs: form.hasExtincteurs === 'true',
        typePylone: form.typePylone || null,
        typeSite: form.typeSite || null,
        dateMiseEnService: form.dateMiseEnService || null,
        cuveVolumeLitres: form.cuveVolumeLitres ? Number(form.cuveVolumeLitres) : null,
        formeCuve: form.formeCuve || null,
        cuveDimensions: form.cuveDimensions || null,
        cuveLongueurCm: form.cuveLongueurCm ? Number(form.cuveLongueurCm) : null,
        cuveLargeurCm: form.cuveLargeurCm ? Number(form.cuveLargeurCm) : null,
        cuveHauteurCm: form.cuveHauteurCm ? Number(form.cuveHauteurCm) : null,
        cuveDiametreCm: form.cuveDiametreCm ? Number(form.cuveDiametreCm) : null,
        modeleCuveId: form.modeleCuveId || null,
        zoneMaintenanceId: form.zoneMaintenanceId || null,
        hasGardien: form.hasGardien === 'true',
        gardiennageNuitSeulement: form.gardiennageNuitSeulement === 'true',
        societeGardiennage: form.societeGardiennage || null,
        gardiennagePrestataireId: form.gardiennagePrestataireId || null,
        telephoneSite: form.telephoneSite || null,
        parentTransmissionId: form.parentTransmissionId || null,
        typeLiaison: form.typeLiaison || null,
        nodeId: form.nodeId.trim() || null,
      });
      // Synchronise la liste des GE : n°1 = champs ci-dessus, n°2+ = liste supplémentaire.
      const groupes: { numero: number; puissanceKva: number; statut: string; marque?: string }[] = [];
      if (avecGE) {
        groupes.push({ numero: 1, puissanceKva: Number(form.puissanceGEkva) || 0, statut: role, marque: form.marqueGE || undefined });
        extraGEs.forEach((g, i) => groupes.push({ numero: i + 2, puissanceKva: Number(g.puissanceKva) || 0, statut: roleExtra(g.statut), marque: g.marque || undefined }));
      }
      await api.put(`/sites/${id}/groupes`, { groupes });
      // Barémage : remplacement complet (lignes vides ignorées).
      await api.put(`/sites/${id}/baremage`, { points: pointsBareme() });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['site', id] });
      queryClient.invalidateQueries({ queryKey: ['sites'] });
      queryClient.invalidateQueries({ queryKey: ['coherence-energie'] });
      router.push(`/sites/${id}`);
    },
    onError: (e: { response?: { data?: { error?: string } } }) => setError(e.response?.data?.error || 'Erreur lors de la mise à jour'),
  });

  if (isLoading) return <Loading />;
  if (isError || !site) return <ErrorState message="Site introuvable" />;

  return (
    <div>
      <PageHeader title={`Modifier - ${site.nom}`} backHref={`/sites/${id}`} />
      <FormCard>
        {error && <div className="mb-4 rounded-lg bg-red-50 border border-red-200 px-4 py-2.5 text-sm text-red-700">{error}</div>}
        <form
          onSubmit={(e) => { e.preventDefault(); setError(''); mutation.mutate(); }}
          className="grid grid-cols-1 md:grid-cols-2 gap-4"
        >
          <Field label="Code" required>
            <Input value={form.code} onChange={(e) => set('code', e.target.value)} required />
          </Field>
          <Field label="Nom" required>
            <Input value={form.nom} onChange={(e) => set('nom', e.target.value)} required />
          </Field>
          <Field label="Région" required>
            {/* La région du site peut venir d'un import (« LOME & GOLFE »…) et ne pas
                figurer au référentiel : on l'ajoute aux options, sinon le champ requis
                reste vide et la validation navigateur bloque TOUT enregistrement. */}
            <Select
              value={form.region}
              onChange={(e) => set('region', e.target.value)}
              required
              options={form.region && !regionOptions.some((o) => o.value === form.region)
                ? [{ value: form.region, label: form.region }, ...regionOptions]
                : regionOptions}
              placeholder="Sélectionner…"
            />
          </Field>
          <Field label="Ville">
            <Input value={form.ville} onChange={(e) => set('ville', e.target.value)} />
          </Field>
          <Field label="Configuration énergie" required hint={explicationEnergie(form.powerConfig)}>
            <Select value={form.powerConfig} onChange={(e) => onPowerConfigChange(e.target.value)} options={POWER_CONFIGS} />
          </Field>
          <Field label="Rôle du GE n°1" hint="Déduit de la configuration énergie.">
            <Input value={libelleRoleGE(role)} disabled readOnly />
          </Field>
          {changementGE && (
            <div className="md:col-span-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">{changementGE}</div>
          )}
          <Field label="Puissance GE n°1 (kVA)">
            <Input type="number" step="0.01" disabled={!avecGE} value={avecGE ? form.puissanceGEkva : ''} onChange={(e) => set('puissanceGEkva', e.target.value)} />
          </Field>
          <Field label="Lot (rattachement / prestataire)">
            <Select value={form.lotId} onChange={(e) => set('lotId', e.target.value)} options={lotOptions} placeholder="Aucun lot" />
          </Field>
          <Field label="Lot solaire (contrat solaire, découpage distinct)">
            <Select value={form.lotSolaireId} onChange={(e) => set('lotSolaireId', e.target.value)} options={lotSolaireOptions} placeholder="Aucun (site sans contrat solaire)" disabled={!solaireEligible} />
            {!solaireEligible && <p className="mt-1 text-xs text-gray-500">Réservé aux sites hybrides ou solaires.</p>}
          </Field>
          <Field label="Zone de maintenance (terrain)" hint="Donne le responsable (FME) du site ; ses alertes SMS en dépendent.">
            <Select value={form.zoneMaintenanceId} onChange={(e) => set('zoneMaintenanceId', e.target.value)}
              options={(zonesMaintenance ?? []).map((z) => ({ value: z.id, label: z.responsable ? `${z.nom} · ${z.responsable.prenom} ${z.responsable.nom}` : z.nom }))}
              placeholder="Aucune zone" />
          </Field>
          <Field label="Adresse">
            <Input value={form.adresse} onChange={(e) => set('adresse', e.target.value)} />
          </Field>
          <Field label="Latitude">
            <Input type="number" step="0.000001" value={form.latitude} onChange={(e) => set('latitude', e.target.value)} placeholder="6.1725" />
          </Field>
          <Field label="Longitude">
            <Input type="number" step="0.000001" value={form.longitude} onChange={(e) => set('longitude', e.target.value)} placeholder="1.2314" />
          </Field>

          <div className="md:col-span-2 mt-2 border-t border-gray-100 pt-3 text-sm font-semibold text-gray-700">Infrastructure</div>
          <Field label="Type de pylône">
            <Select value={form.typePylone} onChange={(e) => set('typePylone', e.target.value)} options={pyloneOptions} placeholder="Sélectionner…" />
          </Field>
          <Field label="Mise en service" hint="Jour de mise en service du site. Laisser vide si la date n'est pas connue - mieux vaut pas de date qu'une date inventée.">
            <Input type="date" value={form.dateMiseEnService} onChange={(e) => set('dateMiseEnService', e.target.value)} />
          </Field>
          <Field label="Nature du site" hint="Descriptif. Il sert à cibler une population pour les exclusions contractuelles - il n'entre jamais dans le calcul du dû.">
            <Select value={form.typeSite} onChange={(e) => set('typeSite', e.target.value)}
              options={(typesSite ?? []).map((t) => ({ value: t.code, label: t.libelle }))} placeholder="Standard" />
          </Field>
          <Field label="Climatiseur sur le site">
            <Select value={form.hasClimatiseur} onChange={(e) => set('hasClimatiseur', e.target.value)} options={OUI_NON} />
          </Field>
          <Field label="Extincteurs sur le site">
            <Select value={form.hasExtincteurs} onChange={(e) => set('hasExtincteurs', e.target.value)} options={OUI_NON} />
          </Field>
          <Field label="Accès camion citerne" hint="« Livraison par pickup » : le camion citerne ne peut pas atteindre le site, un véhicule de transfert prend le relais.">
            <Select value={form.accesPickup} onChange={(e) => set('accesPickup', e.target.value)} options={ACCES_OPTIONS} />
          </Field>
          <div className="md:col-span-2 mt-2 border-t border-gray-100 pt-3 text-sm font-semibold text-gray-700">Cuve gasoil - conversion hauteur → litres</div>
          <Field label="Modèle de cuve" hint="Le barème du modèle sert à ce site et sa capacité devient celle du site. Laissez vide pour un site à deux cuves.">
            <Select value={form.modeleCuveId} onChange={(e) => set('modeleCuveId', e.target.value)} options={optionsModeles} placeholder="Aucun (configuration propre au site)" />
          </Field>
          <Field label="Volume nominal (L)" hint={capaciteModele != null ? 'Celui du modèle de cuve.' : undefined}>
            <Input type="number" step="0.01" value={capaciteModele != null ? String(capaciteModele) : form.cuveVolumeLitres}
              onChange={(e) => set('cuveVolumeLitres', e.target.value)} placeholder="2000" disabled={capaciteModele != null} />
          </Field>
          {form.modeleCuveId && (
            <p className="md:col-span-2 -mt-1 text-xs text-gray-500">
              Les champs ci-dessous sont la configuration PROPRE au site. Avec un modèle, ils ne servent que dans deux cas : un barème
              saisi ici (certificat de cette cuve précise) passe devant celui du modèle ; des dimensions ne servent que si le modèle
              n&apos;est pas calculable.
            </p>
          )}
          {form.modeleCuveId && pointsBareme().length >= 2 && (
            <p className="md:col-span-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              Ce site a son propre barème ({pointsBareme().length} points) : c&apos;est lui qui sert, pas celui du modèle. Si la cuve est
              bien une « {modelesCuve?.find((m) => m.id === form.modeleCuveId)?.nom} », videz la table de barémage ci-dessous.
              <button type="button" onClick={() => setBareme([])} className="ml-2 font-medium underline">Vider la table</button>
            </p>
          )}
          <Field label="Forme de la cuve">
            <Select value={form.formeCuve} onChange={(e) => set('formeCuve', e.target.value)} options={FORMES_CUVE} placeholder="Sélectionner…" />
          </Field>
          {form.formeCuve === 'RECTANGULAIRE' && (
            <>
              <Field label="Longueur interne (cm)"><Input type="number" step="0.1" value={form.cuveLongueurCm} onChange={(e) => set('cuveLongueurCm', e.target.value)} placeholder="200" /></Field>
              <Field label="Largeur interne (cm)"><Input type="number" step="0.1" value={form.cuveLargeurCm} onChange={(e) => set('cuveLargeurCm', e.target.value)} placeholder="100" /></Field>
              <Field label="Hauteur interne (cm)"><Input type="number" step="0.1" value={form.cuveHauteurCm} onChange={(e) => set('cuveHauteurCm', e.target.value)} placeholder="100" /></Field>
            </>
          )}
          {form.formeCuve === 'CYLINDRE_COUCHE' && (
            <>
              <Field label="Diamètre interne (cm)"><Input type="number" step="0.1" value={form.cuveDiametreCm} onChange={(e) => set('cuveDiametreCm', e.target.value)} placeholder="100" /></Field>
              <Field label="Longueur interne (cm)"><Input type="number" step="0.1" value={form.cuveLongueurCm} onChange={(e) => set('cuveLongueurCm', e.target.value)} placeholder="255" /></Field>
            </>
          )}
          {form.cuveDimensions && (
            <Field label="Dimensions (texte hérité, lecture)">
              <Input value={form.cuveDimensions} onChange={(e) => set('cuveDimensions', e.target.value)} />
              <p className="mt-1 text-xs text-gray-500">Ancienne saisie libre - reportez les valeurs dans les champs structurés ci-dessus (en cm), seuls eux servent au calcul.</p>
            </Field>
          )}

          <div className="md:col-span-2">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-medium text-gray-700">Table de barémage <span className="font-normal text-gray-500">(certificat de jaugeage - prioritaire sur les dimensions)</span></span>
              <span className="flex gap-3">
                <button type="button" onClick={() => setCollerBareme((v) => !v)} className="text-sm font-medium text-[rgb(var(--brand-light))] hover:underline">Coller un barème</button>
                <button type="button" onClick={() => setBareme((b) => [...b, { hauteurCm: '', litres: '' }])} className="text-sm font-medium text-[rgb(var(--brand-light))] hover:underline">+ Ajouter un point</button>
              </span>
            </div>
            {collerBareme && (
              <div className="mb-2 rounded-lg border border-gray-200 bg-gray-50 p-3">
                <textarea aria-label="Barème à coller" value={texteBareme} onChange={(e) => setTexteBareme(e.target.value)} rows={5}
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm font-mono"
                  placeholder={'Une ligne par point : hauteur_cm;litres\n20;300\n60;1100\n100;1900'} />
                <div className="mt-2 flex justify-end gap-2">
                  <button type="button" onClick={() => setCollerBareme(false)} className="rounded-lg px-3 py-1.5 text-sm text-gray-600 hover:bg-white">Annuler</button>
                  <button type="button" onClick={collerLignesBareme} className="rounded-lg bg-[rgb(var(--brand))] px-3 py-1.5 text-sm font-medium text-white">Remplacer la table</button>
                </div>
              </div>
            )}
            {bareme.length === 0 ? (
              <p className="text-xs text-gray-500">
                {form.modeleCuveId
                  ? 'Aucun barème propre au site : celui du modèle de cuve s’applique. N’en saisissez un que si CETTE cuve a son propre certificat.'
                  : 'Aucun barème - la conversion utilisera les dimensions ci-dessus. Si la cuve a une table de jaugeage (plaque ou certificat), saisissez-la : elle est plus précise.'}
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {bareme.map((b, i) => (
                  <span key={i} className="flex items-center gap-1 rounded-lg border border-gray-200 px-2 py-1">
                    <input aria-label={`Hauteur du point ${i + 1}, en cm`} value={b.hauteurCm} onChange={(e) => setBareme((arr) => arr.map((x, j) => j === i ? { ...x, hauteurCm: e.target.value } : x))}
                      className="w-14 border-0 p-0 text-right text-sm focus:ring-0" placeholder="cm" inputMode="decimal" />
                    <span className="text-xs text-gray-500">cm →</span>
                    <input aria-label={`Volume du point ${i + 1}, en litres`} value={b.litres} onChange={(e) => setBareme((arr) => arr.map((x, j) => j === i ? { ...x, litres: e.target.value } : x))}
                      className="w-16 border-0 p-0 text-right text-sm focus:ring-0" placeholder="L" inputMode="decimal" />
                    <span className="text-xs text-gray-500">L</span>
                    <button aria-label={`Supprimer le point ${i + 1}`} type="button" onClick={() => setBareme((arr) => arr.filter((_, j) => j !== i))} className="ml-1 text-red-600 hover:text-red-700"><Trash2 size={13} /></button>
                  </span>
                ))}
              </div>
            )}
            {pointsBareme().length === 1 && <p className="mt-1 text-xs text-red-600">Un barème utilisable compte au moins 2 points.</p>}
            {volumeTheorique != null ? (
              <p className={`mt-2 text-xs ${ecartPct != null && ecartPct > 15 ? 'text-amber-700' : 'text-green-700'}`}>
                Conversion active ({resolu.source === 'MODELE' && modeleActif ? `modèle « ${modeleActif.nom} »` : resolu.source ? LIBELLES_SOURCE_CUVE[resolu.source] : ''}) : volume calculé à hauteur max = <b>{volumeTheorique.toLocaleString('fr-FR')} L</b>
                {ecartPct != null && <> - écart au volume nominal : <b>{ecartPct} %</b>{ecartPct > 15 ? ' (vérifiez dimensions ou barème)' : ''}</>}
              </p>
            ) : (
              <p className="mt-2 text-xs text-gray-500">Conversion inactive : renseignez les dimensions internes ou un barème d&apos;au moins 2 points.</p>
            )}
          </div>

          <div className="md:col-span-2 mt-2 border-t border-gray-100 pt-3 text-sm font-semibold text-gray-700">Gardiennage & contact</div>
          <Field label="Agent de sécurité sur le site">
            <Select value={form.hasGardien} onChange={(e) => set('hasGardien', e.target.value)} options={OUI_NON} />
          </Field>
          {form.hasGardien === 'true' && (
            <Field label="Poste de nuit uniquement (dès 18h GMT)">
              <Select value={form.gardiennageNuitSeulement} onChange={(e) => set('gardiennageNuitSeulement', e.target.value)} options={OUI_NON} />
              <p className="mt-1 text-xs text-gray-500">Une absence constatée en journée sur ce site sera classée « hors plage » - elle ne comptera pas dans le taux d&apos;absence de la société.</p>
            </Field>
          )}
          <Field label="Société de gardiennage">
            <Select value={form.gardiennagePrestataireId} onChange={(e) => set('gardiennagePrestataireId', e.target.value)} options={gardiennageOptions} placeholder="(aucune)" />
            {form.societeGardiennage && !form.gardiennagePrestataireId && (
              <p className="mt-1 text-xs text-amber-700">Saisie libre héritée : « {form.societeGardiennage} » - créez la société dans Administration → Prestataires (case gardiennage) pour la rapprocher.</p>
            )}
          </Field>
          <Field label="Téléphone du site (gardien / contact local)">
            <Input value={form.telephoneSite} onChange={(e) => set('telephoneSite', e.target.value)} placeholder="+228 90 00 00 00" />
          </Field>
          <Field label="Site parent (transmission) - une coupure amont impacte ce site">
            <SearchSelect
              value={form.parentTransmissionId}
              onChange={(v) => set('parentTransmissionId', v)}
              options={parentOptions}
              placeholder="Rechercher un site…"
              emptyLabel="Aucun (raccordement direct)"
            />
          </Field>
          <Field label="Type de liaison vers l'amont">
            <Select
              value={form.typeLiaison}
              onChange={(e) => set('typeLiaison', e.target.value)}
              options={typeLiaisonOptions}
              placeholder="(non renseigné)"
            />
          </Field>
          <Field label="Identifiant réseau du site (615-03-Macro-…)">
            <Input value={form.nodeId} onChange={(e) => set('nodeId', e.target.value)} placeholder="ex. 2848" />
            <p className="mt-1 text-xs text-gray-500">Fourni par l&apos;équipe réseau - sans lui, les coupures de ce site ne sont pas détectées automatiquement.</p>
          </Field>

          <div className="md:col-span-2 mt-2 border-t border-gray-100 pt-3">
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-semibold text-gray-700">Groupes électrogènes supplémentaires</span>
              {avecGE && <button type="button" onClick={() => setExtraGEs((g) => [...g, { puissanceKva: '0', statut: 'GE_SECOURS', marque: '' }])} className="text-sm font-medium text-[rgb(var(--brand-light))] hover:underline">+ Ajouter un GE</button>}
            </div>
            {!avecGE ? (
              <p className="text-xs text-gray-500">Configuration sans groupe électrogène.</p>
            ) : extraGEs.length === 0 ? (
              <p className="text-xs text-gray-500">Le GE n°1 est défini ci-dessus. Ajoutez un GE n°2, 3… pour les sites multi-générateurs (cuve partagée).</p>
            ) : (
              <div className="space-y-2">
                {extraGEs.map((g, i) => (
                  <div key={i} className="flex items-end gap-2">
                    <span className="pb-2 text-xs font-medium text-gray-500 w-12">n°{i + 2}</span>
                    <Field label="Rôle" className="flex-1">
                      <Select value={roleExtra(g.statut)} disabled={rolesExtra.length < 2} onChange={(e) => setExtraGEs((arr) => arr.map((x, j) => j === i ? { ...x, statut: e.target.value } : x))} options={rolesExtra} />
                    </Field>
                    <Field label="Puissance (kVA)" className="flex-1">
                      <Input type="number" step="0.01" value={g.puissanceKva} onChange={(e) => setExtraGEs((arr) => arr.map((x, j) => j === i ? { ...x, puissanceKva: e.target.value } : x))} />
                    </Field>
                    <Field label="Marque" className="flex-1">
                      <Input value={g.marque} onChange={(e) => setExtraGEs((arr) => arr.map((x, j) => j === i ? { ...x, marque: e.target.value } : x))} placeholder="CATERPILLAR" />
                    </Field>
                    <button aria-label="Supprimer" type="button" onClick={() => setExtraGEs((arr) => arr.filter((_, j) => j !== i))} className="pb-2 text-red-600 hover:text-red-700"><Trash2 size={16} /></button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="md:col-span-2 flex justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" onClick={() => router.back()}>Annuler</Button>
            <Button type="submit" icon={Save} loading={mutation.isPending}>Enregistrer</Button>
          </div>
        </form>
      </FormCard>
    </div>
  );
}
