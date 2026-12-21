'use client';

import Link from 'next/link';
import { useTitrePage } from '@/lib/hooks/useTitrePage';
import { useSession } from 'next-auth/react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { FileText, Fuel, Zap, AlertTriangle, CalendarRange, ClipboardCheck, CalendarClock, FileSpreadsheet , ShieldCheck, Shield, Leaf, WifiOff, Download, Columns3 } from 'lucide-react';

// `internesSeulement` = bloqué serveur pour les comptes prestataires (liste
// INTERNE_ONLY de l'API) : la carte ne doit pas s'afficher pour eux.
// `roles` = rbac serveur plus étroit que l'accès à la page Rapports.
const RAPPORTS: Array<{
  href: string; icon: React.ComponentType<{ size?: number; className?: string }>;
  title: string; desc: string; roles?: string[]; internesSeulement?: boolean;
}> = [
  { href: '/rapports/vue-parc', icon: Columns3, title: 'Vue du parc', desc: 'Une ligne par site, avec les colonnes de votre choix : carburant, rupture probable, heures GE, vidange, maintenance, incidents.', roles: ['SUPERVISEUR', 'MANAGER', 'ADMIN', 'DIRECTION'] },
  { href: '/rapports/mensuel', icon: CalendarRange, title: 'Rapport mensuel', desc: 'Synthèse PDF complète par mois, à consulter ou envoyer par email.', roles: ['MANAGER', 'ADMIN', 'DIRECTION'] },
  { href: '/rapports/publies', icon: Download, title: 'Rapports mensuels publiés', desc: 'Rapport d\u2019activit\u00e9 et fiche de validation par lot et par mois, du plus r\u00e9cent au plus ancien.' },
  { href: '/rapports/activite-mensuelle', icon: FileText, title: 'Rapport mensuel d\u2019activit\u00e9 (prestataire)', desc: 'T\u00e2ches dues non r\u00e9alis\u00e9es et chaque intervention au format du rapport unitaire, sous une couverture co-sign\u00e9e.', roles: ['ADMIN'], internesSeulement: true },
  { href: '/rapports/fiche-validation', icon: FileSpreadsheet, title: 'Fiche de validation (prestataire)', desc: 'Export Excel ou PDF des travaux contractuels réalisés par prestataire et par mois, au format de validation.', internesSeulement: true },
  { href: '/rapports/echeancier-preventif', icon: CalendarClock, title: 'Échéancier préventif', desc: 'Tâches contractuelles dues / en retard par site et prestataire, et génération du planning.' },
  { href: '/rapports/conformite', icon: ClipboardCheck, title: 'Conformité maintenances', desc: 'Maintenances passives clôturées avec relevés énergie, par prestataire.' },
  { href: '/rapports/sla', icon: ShieldCheck, title: 'SLA prestataires', desc: 'Respect des délais et du préventif par prestataire, pénalités estimées.' },
  { href: '/rapports/gardiennage', icon: Shield, title: 'Gardiennage', desc: 'Présence des agents de sécurité constatée en intervention, par société.', internesSeulement: true },
  { href: '/rapports/stocks-mensuels', icon: Fuel, title: 'Stocks carburant mensuels', desc: 'Bilan matière par site et par mois : stocks aux frontières, consommation, gasoil non expliqué (vol/fuite).', roles: ['MANAGER', 'ADMIN', 'SUPERVISEUR', 'DIRECTION'] },
  { href: '/energie/rapports', icon: Zap, title: 'Consommation énergie', desc: 'Tendances kWh et gasoil sur la période.' },
  { href: '/rapports/empreinte-carbone', icon: Leaf, title: 'Empreinte carbone', desc: 'Émissions de CO₂ (gasoil GE, réseau CEET) et émissions évitées par le solaire, par mois, région et site.', internesSeulement: true },
  { href: '/rapports/arcep', icon: ShieldCheck, title: 'Conformité ARCEP (DR1/DR2)', desc: 'Seuils réglementaires : indisponibilités ≥ 1 h par mois (DR1) et durée par jour (DR2), station par station.' },
  { href: '/rapports/disponibilite-reseau', icon: WifiOff, title: 'Disponibilité réseau', desc: 'Coupures radio (NOC) : downtime par site, coupures en cours, part imputable à l\u2019énergie.' },
  { href: '/incidents/kpis', icon: AlertTriangle, title: 'Indicateurs des incidents', desc: 'MTTR, MTTI et taux de résolution.' },
];

export default function RapportsHubPage() {
  useTitrePage('Rapports');
  const { data: session } = useSession();
  const role = (session?.user as { role?: string })?.role ?? '';
  // Même requête (et même cache) que le layout : non-null = compte prestataire.
  const { data: maSociete, isLoading: societeInconnue } = useQuery({
    queryKey: ['ma-societe'],
    queryFn: () => api.get('/ma-societe').then((r) => r.data.data as { nom: string } | null),
    staleTime: 10 * 60_000,
  });
  const visibles = RAPPORTS.filter((r) =>
    (!r.roles || r.roles.includes(role))
    && (!r.internesSeulement || (!societeInconnue && !maSociete)));

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-xl font-bold text-gray-800">Rapports</h1>
        <p className="text-sm text-gray-500 mt-0.5">Centre des rapports et exports</p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {visibles.map((r) => {
          const Icon = r.icon;
          return (
            <Link key={r.href} href={r.href} className="group bg-white rounded-xl border border-gray-100 p-5 hover:shadow-md hover:border-[rgb(var(--brand-light)/0.3)] transition-all">
              <div className="flex items-start gap-3">
                <div className="p-3 rounded-xl bg-[rgb(var(--brand))] group-hover:bg-[rgb(var(--brand-light))] transition-colors">
                  <Icon size={20} className="text-white" />
                </div>
                <div>
                  <h3 className="font-semibold text-gray-800 text-sm flex items-center gap-1">{r.title} <FileText size={12} className="text-gray-500" /></h3>
                  <p className="text-xs text-gray-500 mt-1">{r.desc}</p>
                </div>
              </div>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
