import { arreterProprement } from './arret';

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('arrêt propre du serveur', () => {
  it('ne ferme la base qu\'une fois la dernière requête terminée', async () => {
    const journal: string[] = [];
    const ok = await arreterProprement({
      delaiMs: 1000,
      entrees: [
        { nom: 'http', fermer: async () => { await pause(40); journal.push('requête finie'); } },
        { nom: 'cron', fermer: () => { journal.push('cron arrêté'); } },
      ],
      ressources: [
        { nom: 'base', fermer: async () => { await pause(5); journal.push('base fermée'); } },
        { nom: 'redis', fermer: () => { journal.push('redis fermé'); } },
      ],
    });
    expect(ok).toBe(true);
    expect(journal).toEqual(['cron arrêté', 'requête finie', 'base fermée', 'redis fermé']);
  });

  it('rend la main au plafond quand une étape ne se termine jamais', async () => {
    const base = jest.fn();
    const t0 = Date.now();
    const ok = await arreterProprement({
      delaiMs: 50,
      entrees: [{ nom: 'http', fermer: () => new Promise(() => undefined) }],
      ressources: [{ nom: 'base', fermer: base }],
    });
    expect(ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(base).not.toHaveBeenCalled();
  });

  it('signale une étape en échec et ferme quand même les suivantes', async () => {
    const surErreur = jest.fn();
    const redis = jest.fn();
    const ok = await arreterProprement({
      delaiMs: 1000,
      entrees: [],
      ressources: [
        { nom: 'base', fermer: () => { throw new Error('déjà fermée'); } },
        { nom: 'redis', fermer: redis },
      ],
      surErreur,
    });
    expect(ok).toBe(true);
    expect(surErreur).toHaveBeenCalledWith('base', expect.any(Error));
    expect(redis).toHaveBeenCalled();
  });
});
