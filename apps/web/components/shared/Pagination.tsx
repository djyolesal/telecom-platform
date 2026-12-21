import { ChevronLeft, ChevronRight } from 'lucide-react';
import { compter } from '@/lib/utils';

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
  hasPrev: boolean;
}

/** « 558 sites, page 1 sur 28 » : à passer au tableau (`compte`). */
export const compteListe = (meta: PaginationMeta | undefined, un: string, des?: string) =>
  meta && `${compter(meta.total, un, des)}${meta.totalPages > 1 ? `, page ${meta.page} sur ${meta.totalPages}` : ''}`;

export function Pagination({ meta, onChange }: { meta?: PaginationMeta; onChange: (page: number) => void }) {
  if (!meta || meta.total === 0) return null;
  const start = (meta.page - 1) * meta.limit + 1;
  const end = Math.min(meta.page * meta.limit, meta.total);

  return (
    <nav aria-label="Pagination" className="flex items-center justify-between px-1 py-3 text-xs text-gray-500">
      <span>
        {start}–{end} sur {meta.total.toLocaleString('fr-FR')}
      </span>
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => onChange(meta.page - 1)}
          disabled={!meta.hasPrev}
          className="flex items-center gap-1 rounded border border-gray-200 px-2 py-1 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <ChevronLeft size={14} aria-hidden="true" /> Précédent
        </button>
        <span className="px-2 font-medium text-gray-600">
          {meta.page} / {meta.totalPages}
        </span>
        <button
          type="button"
          onClick={() => onChange(meta.page + 1)}
          disabled={!meta.hasNext}
          className="flex items-center gap-1 rounded border border-gray-200 px-2 py-1 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          Suivant <ChevronRight size={14} aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}
