import ExcelJS from 'exceljs';
import { buildXlsx, formaterNombres, lireDateTexte, typerColonne } from './excel';

const feuille = (entete: string, valeurs: unknown[]) => {
  const ws = new ExcelJS.Workbook().addWorksheet('t');
  ws.addRow([entete]);
  valeurs.forEach((v) => ws.addRow([v]));
  typerColonne(ws, 1, ws.rowCount);
  return (i: number) => ws.getRow(i + 2).getCell(1);
};

describe('lireDateTexte', () => {
  it('formats français et ISO', () => {
    expect(lireDateTexte('05/10/2026 11:30:00')?.toISOString()).toBe('2026-10-05T11:30:00.000Z');
    expect(lireDateTexte('27/08/2026')?.toISOString()).toBe('2026-08-27T00:00:00.000Z');
    expect(lireDateTexte('2014-01-01')?.toISOString()).toBe('2014-01-01T00:00:00.000Z');
    expect(lireDateTexte('2026-12-17T08:15:00.000Z')?.toISOString()).toBe('2026-12-17T08:15:00.000Z');
  });
  it('refuse ce qui n\'est pas une vraie date', () => {
    for (const v of ['31/02/2026', '2026-13-01', 'BL-2026-0001', '12/2026', '40000']) expect(lireDateTexte(v)).toBeNull();
  });
});

describe('typerColonne', () => {
  it('nombres : même nombre de décimales sur la colonne, à droite', () => {
    const c = feuille('Volume livré (L)', [756.2, 1398, 48.55]);
    expect(c(0).numFmt).toBe('#,##0.00');
    expect(c(1).numFmt).toBe('#,##0.00');
    expect(c(0).alignment?.horizontal).toBe('right');
  });
  it('années et numéros sans séparateur, coordonnées en 6 décimales', () => {
    expect(feuille('Année', [2026])(0).numFmt).toBe('0');
    expect(feuille('N° GE', [2])(0).numFmt).toBe('0');
    expect(feuille('latitude', [7.295456])(0).numFmt).toBe('0.000000');
  });
  it('dates écrites en texte deviennent des dates', () => {
    const c = feuille('Date', ['05/10/2026 23:30:00', '27/08/2026']);
    expect(c(0).value).toBeInstanceOf(Date);
    expect(c(0).numFmt).toBe('dd/mm/yyyy hh:mm');
    expect(c(1).numFmt).toBe('dd/mm/yyyy');
  });
  it('quantité avec unité : nombre qui garde son unité à l\'affichage', () => {
    const c = feuille('Cumul', ['720 h', '12,5 %', '-', '1 234 L']);
    expect(c(0).value).toBe(720);
    expect(c(0).numFmt).toBe('#,##0" h"');
    expect(c(1).value).toBe(12.5);
    expect(c(1).numFmt).toBe('#,##0.0" %"');
    expect(c(2).value).toBe('-');
    expect(c(3).value).toBe(1234);
  });
  it('libellés numériques laissés en texte', () => {
    expect(feuille('nodeId', ['40000'])(0).value).toBe('40000');
    expect(feuille('Code', ['MAR-001'])(0).value).toBe('MAR-001');
  });
});

describe('buildXlsx', () => {
  it('relu, un nombre formaté garde sa valeur (les imports lisent les exports)', async () => {
    const buf = await buildXlsx('S', [{ header: 'cuveVolumeLitres', key: 'v' }, { header: 'dateMiseEnService', key: 'd' }], [{ v: 2002.8, d: '2014-01-01' }]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
    const row = wb.worksheets[0].getRow(2);
    expect(row.getCell(1).text).toBe('2002.8');
    expect((row.getCell(2).value as Date).toISOString()).toBe('2014-01-01T00:00:00.000Z');
  });
});

describe('formaterNombres (feuille mise en page)', () => {
  it('nombres formatés, pourcentages en nombre, mise en page gardée', () => {
    const ws = new ExcelJS.Workbook().addWorksheet('s');
    ws.getCell('B5').value = 17738;
    ws.getCell('C5').value = '12 %';
    ws.getCell('C5').alignment = { horizontal: 'center' };
    ws.getCell('D5').value = 0.5;
    ws.getCell('D5').numFmt = '0%';
    ws.getCell('E5').value = 'Rapport des coupures';
    formaterNombres(ws);
    expect(ws.getCell('B5').numFmt).toBe('#,##0');
    expect(ws.getCell('C5').value).toBe(12);
    expect(ws.getCell('C5').numFmt).toBe('#,##0" %"');
    expect(ws.getCell('C5').alignment?.horizontal).toBe('center');
    expect(ws.getCell('D5').numFmt).toBe('0%');
    expect(ws.getCell('E5').value).toBe('Rapport des coupures');
  });
});

describe('formaterNombres (feuille mise en page)', () => {
  it('nombres formatés, pourcentages en nombre, mise en page gardée', () => {
    const ws = new ExcelJS.Workbook().addWorksheet('s');
    ws.getCell('B5').value = 17738;
    ws.getCell('C5').value = '12 %';
    ws.getCell('C5').alignment = { horizontal: 'center' };
    ws.getCell('D5').value = 0.5;
    ws.getCell('D5').numFmt = '0%';
    ws.getCell('E5').value = 'Rapport des coupures';
    formaterNombres(ws);
    expect(ws.getCell('B5').numFmt).toBe('#,##0');
    expect(ws.getCell('C5').value).toBe(12);
    expect(ws.getCell('C5').numFmt).toBe('#,##0" %"');
    expect(ws.getCell('C5').alignment?.horizontal).toBe('center');
    expect(ws.getCell('D5').numFmt).toBe('0%');
    expect(ws.getCell('E5').value).toBe('Rapport des coupures');
  });
});
