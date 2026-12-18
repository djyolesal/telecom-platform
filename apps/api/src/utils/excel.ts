import ExcelJS from 'exceljs';

export interface ExcelColumn {
  header: string;
  key: string;
  width?: number;
}

/** Titre/sous-titre du rapport → feuille « À propos » (bandeau de marque). */
export interface XlsxMeta {
  title: string;
  subtitle?: string;
}

// Charte E&M OpS — mêmes couleurs que le web et le PDF.
const NAVY = 'FF1B3F6B';
const ZEBRA = 'FFF7F9FB';
const INK = 'FF2C3E50';
const GRIS = 'FF6B7280';
const BORDURE = 'FFE5E8EB';

// ─── Typage des cellules ───────────────────────────────────────────────────
// Les contrôleurs écrivent souvent des dates déjà mises en texte (« 05/10/2026
// 11:30 ») ou des quantités avec leur unité (« 24 h », « 12 % ») : dans Excel,
// ce sont des TEXTES, qu'on ne trie ni ne filtre ni n'additionne. On les rend
// ici en vraies dates et en vrais nombres, sans toucher aux contrôleurs (le PDF
// garde le texte tel quel).

const FR_DATE = /^(\d{2})\/(\d{2})\/(\d{4})(?:(?:\s+à)?\s+(\d{2})[:h](\d{2})(?::(\d{2}))?)?$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
/** Nombre suivi d'une unité courte : « 1 234,5 L », « 24 h », « 12 % ». */
const AVEC_UNITE = /^(-?\d{1,3}(?:[\u00a0\u202f ]\d{3})*(?:[.,]\d+)?|-?\d+(?:[.,]\d+)?)\s?(%|h|j|min|L|kVA|kWh)$/;
/** Années, mois, numéros d'ordre : jamais de séparateur de milliers (« 2 026 »). */
const ENTETE_ENTIER_BRUT = /^(ann[ée]e|mois|trimestre|semaine|n°|no\b|num[ée]ro|rang)/i;
const ENTETE_COORDONNEE = /^(lat|long)/i;

/** Date d'après ses composants (heure de Lomé = UTC), ou null si incohérente. */
function dateUTC(a: number, mo: number, j: number, h = 0, mi = 0, se = 0): Date | null {
  const d = new Date(Date.UTC(a, mo - 1, j, h, mi, se));
  return d.getUTCFullYear() === a && d.getUTCMonth() === mo - 1 && d.getUTCDate() === j && h < 24 && mi < 60 && se < 60 ? d : null;
}

/** « 05/10/2026 11:30:00 », « 2026-10-05 » ou ISO complet → Date ; sinon null. */
export function lireDateTexte(v: string): Date | null {
  const t = v.trim();
  const fr = FR_DATE.exec(t);
  if (fr) return dateUTC(+fr[3], +fr[2], +fr[1], +(fr[4] ?? 0), +(fr[5] ?? 0), +(fr[6] ?? 0));
  const iso = ISO_DATE.exec(t);
  if (!iso) return null;
  if (iso[7]) {
    const d = new Date(t);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return dateUTC(+iso[1], +iso[2], +iso[3], +(iso[4] ?? 0), +(iso[5] ?? 0), +(iso[6] ?? 0));
}

const decimales = (n: number) => {
  const s = String(n);
  if (s.includes('e')) return 2;
  return s.includes('.') ? s.split('.')[1].length : 0;
};
const formatNombre = (dec: number, unite = '') =>
  `#,##0${dec > 0 ? `.${'0'.repeat(dec)}` : ''}${unite ? `" ${unite}"` : ''}`;

/**
 * Donne à chaque cellule son vrai type et un format lisible : dates en date,
 * quantités en nombre (séparateur de milliers, même nombre de décimales sur
 * toute la colonne, alignés à droite). Les textes purement numériques (code,
 * identifiant de nœud, fréquence) restent du texte : ce sont des libellés.
 */
export function typerColonne(ws: ExcelJS.Worksheet, col: number, derniereLigne: number): void {
  const entete = String(ws.getRow(1).getCell(col).value ?? '');
  const nombres: ExcelJS.Cell[] = [];
  let nonVides = 0;
  for (let r = 2; r <= derniereLigne; r++) {
    const cell = ws.getRow(r).getCell(col);
    let v = cell.value as unknown;
    if (v == null || v === '') continue;
    nonVides++;
    // Decimal de Prisma (ou tout objet numérique) : un nombre, pas un texte.
    if (typeof v === 'object' && !(v instanceof Date) && v !== null && 'toNumber' in v && typeof (v as { toNumber: unknown }).toNumber === 'function') {
      v = (v as { toNumber: () => number }).toNumber();
      cell.value = v as number;
    }
    if (typeof v === 'string') {
      const d = lireDateTexte(v);
      if (d) { cell.value = d; v = d; } else {
        const u = AVEC_UNITE.exec(v.trim());
        if (u) {
          const n = Number(u[1].replace(/[\u00a0\u202f ]/g, '').replace(',', '.'));
          if (Number.isFinite(n)) {
            cell.value = n;
            cell.numFmt = formatNombre(Math.min(decimales(n), 2), u[2]);
            cell.alignment = { vertical: 'middle', horizontal: 'right', indent: 1 };
            nombres.push(cell);
            continue;
          }
        }
      }
    }
    if (v instanceof Date) {
      // Minuit pile = un jour sans heure : « 00:00 » n'y apprendrait rien.
      cell.numFmt = v.getTime() % 86_400_000 === 0 ? 'dd/mm/yyyy' : 'dd/mm/yyyy hh:mm';
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      nombres.push(cell);
    }
  }
  if (!nombres.length) return;

  const sansUnite = nombres.filter((c) => !c.numFmt || c.numFmt === 'General');
  const dec = Math.min(2, Math.max(0, ...sansUnite.map((c) => decimales(c.value as number))));
  const fmt = ENTETE_COORDONNEE.test(entete) ? '0.000000'
    : ENTETE_ENTIER_BRUT.test(entete) && dec === 0 ? '0'
      : formatNombre(dec);
  for (const c of sansUnite) {
    c.numFmt = fmt;
    c.alignment = { vertical: 'middle', horizontal: 'right', indent: 1 };
  }
  // Colonne surtout numérique : en-tête et « - » à droite aussi, la colonne reste alignée.
  if (nombres.length * 2 >= nonVides) {
    for (let r = 1; r <= derniereLigne; r++) {
      const cell = ws.getRow(r).getCell(col);
      if (typeof cell.value !== 'number') cell.alignment = { ...(cell.alignment ?? {}), vertical: 'middle', horizontal: 'right', indent: 1 };
    }
  }
}

/**
 * Feuille MISE EN PAGE à la main (synthèse, tableau de bord) : pas de colonnes
 * régulières, donc cellule par cellule. Un nombre sans format reçoit le
 * séparateur de milliers ; « 12 % » ou « 24 h » devient un nombre qui garde son
 * unité. L'alignement choisi par la mise en page est conservé.
 */
export function formaterNombres(ws: ExcelJS.Worksheet): void {
  ws.eachRow((row) => row.eachCell((cell) => {
    if (cell.isMerged && cell.master !== cell) return;
    const v = cell.value;
    if (typeof v === 'number' && Number.isFinite(v) && (!cell.numFmt || cell.numFmt === 'General')) {
      cell.numFmt = formatNombre(Math.min(decimales(v), 2));
    } else if (typeof v === 'string') {
      const u = AVEC_UNITE.exec(v.trim());
      if (!u) return;
      const n = Number(u[1].replace(/[\u00a0\u202f ]/g, '').replace(',', '.'));
      if (!Number.isFinite(n)) return;
      cell.value = n;
      cell.numFmt = formatNombre(Math.min(decimales(n), 2), u[2]);
    }
  }));
}

/**
 * Mise en forme commune d'une feuille de données : en-tête navy figé au
 * défilement + filtres automatiques, lignes zébrées, fines bordures.
 * L'en-tête RESTE en ligne 1 : les fichiers exportés (sites, topologie…)
 * demeurent ré-importables tels quels.
 */
function styliserFeuille(ws: ExcelJS.Worksheet, nbCols: number): void {
  if (!nbCols) return;
  const head = ws.getRow(1);
  head.height = 22;
  for (let c = 1; c <= nbCols; c++) {
    const cell = head.getCell(c);
    cell.font = { size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
    cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  }
  ws.views = [{ state: 'frozen', ySplit: 1, showGridLines: false }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: nbCols } };

  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    row.height = 18;
    for (let c = 1; c <= nbCols; c++) {
      const cell = row.getCell(c);
      cell.font = { size: 10, color: { argb: INK } };
      cell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      if (r % 2 === 1) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ZEBRA } };
      cell.border = { bottom: { style: 'hair', color: { argb: BORDURE } } };
      // Injection de formule : une cellule texte issue d'une saisie terrain
      // commençant par = + - @ est interprétée comme une FORMULE par Excel
      // (exécution DDE, exfiltration via HYPERLINK). On la préfixe d'une
      // apostrophe → forcée en texte, comme pour l'export CSV.
      if (typeof cell.value === 'string' && /^[=+\-@\t\r]/.test(cell.value)) {
        cell.value = `'${cell.value}`;
      }
    }
  }
  // Après le style de base (qui aligne tout à gauche) : dates en date,
  // nombres formatés et alignés à droite.
  for (let c = 1; c <= nbCols; c++) typerColonne(ws, c, ws.rowCount);
}

/**
 * Feuille « À propos » finale (bandeau de marque, période/sous-titre, date de
 * génération, contenu du classeur). Placée en DERNIER : les imports lisent
 * `worksheets[0]`, qui reste la feuille de données.
 */
function ajouterAPropos(wb: ExcelJS.Workbook, meta: XlsxMeta, feuilles: Array<{ name: string; lignes: number }>): void {
  const ws = wb.addWorksheet('À propos', { views: [{ showGridLines: false }] });
  ws.columns = [{ width: 3 }, { width: 46 }, { width: 24 }, { width: 3 }];

  ws.mergeCells('B2:C2');
  const titre = ws.getCell('B2');
  titre.value = `E&M OpS - ${meta.title}`;
  titre.font = { name: 'Calibri', size: 16, bold: true, color: { argb: 'FFFFFFFF' } };
  titre.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
  titre.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(2).height = 30;

  const genere = new Date().toLocaleString('fr-FR', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lome',
  });
  ws.mergeCells('B3:C3');
  const sous = ws.getCell('B3');
  sous.value = `${meta.subtitle ? `${meta.subtitle} · ` : ''}généré le ${genere} (heure de Lomé)`;
  sous.font = { size: 10, color: { argb: GRIS } };

  const he = ws.getRow(5);
  ['Feuille', 'Lignes'].forEach((h, i) => {
    const c = he.getCell(2 + i);
    c.value = h;
    c.font = { size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
    c.alignment = { horizontal: i === 0 ? 'left' : 'right', indent: 1 };
  });
  feuilles.forEach((f, r) => {
    const row = ws.getRow(6 + r);
    row.getCell(2).value = f.name;
    row.getCell(3).value = f.lignes;
    row.getCell(2).font = { size: 10 };
    row.getCell(3).font = { size: 10 };
    row.getCell(3).alignment = { horizontal: 'right', indent: 1 };
    if (r % 2 === 1) {
      row.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ZEBRA } };
      row.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ZEBRA } };
    }
  });
}

/**
 * Génère un classeur xlsx à partir d'une liste d'objets et renvoie un Buffer.
 * `meta` (titre/sous-titre) ajoute la feuille « À propos » en fin de classeur.
 */
export async function buildXlsx(
  sheetName: string,
  columns: ExcelColumn[],
  rows: Record<string, unknown>[],
  meta?: XlsxMeta
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'E&M OpS';
  wb.created = new Date();

  const ws = wb.addWorksheet(sheetName);
  ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: c.width ?? 20 }));
  rows.forEach((r) => ws.addRow(r));
  styliserFeuille(ws, columns.length);

  if (meta) ajouterAPropos(wb, meta, [{ name: sheetName, lignes: rows.length }]);

  const arrayBuffer = await wb.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

/** Génère un classeur multi-feuilles (une feuille par entrée) et renvoie un Buffer. */
export async function buildXlsxMulti(
  sheets: Array<{ name: string; columns: ExcelColumn[]; rows: Record<string, unknown>[] }>,
  meta?: XlsxMeta
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'E&M OpS';
  wb.created = new Date();

  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name.slice(0, 30));
    ws.columns = s.columns.map((c) => ({ header: c.header, key: c.key, width: c.width ?? 20 }));
    s.rows.forEach((r) => ws.addRow(r));
    styliserFeuille(ws, s.columns.length);
  }

  if (meta) ajouterAPropos(wb, meta, sheets.map((s) => ({ name: s.name.slice(0, 30), lignes: s.rows.length })));

  const arrayBuffer = await wb.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

/** Helper Express : positionne les en-têtes de téléchargement xlsx. */
export function setXlsxHeaders(
  res: { setHeader: (k: string, v: string) => void },
  filename: string
): void {
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
}
