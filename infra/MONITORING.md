# Monitoring & alertes

Stack : Prometheus (collecte) + node-exporter (métriques hôte) + Alertmanager
(notifications email) + Grafana (visualisation). Objectif : **être prévenu**
d'une panne (disque plein, API down, mémoire saturée) au lieu de la découvrir
par les techniciens terrain.

## Mise en route (une fois, sur le serveur)

Alertmanager envoie les emails via Brevo (déjà configuré pour l'app). Deux
valeurs à renseigner :

1. **Login SMTP Brevo** dans `infra/alertmanager/alertmanager.yml`
   (`smtp_auth_username`) — remplacer `REMPLACER_PAR_LOGIN_SMTP_BREVO`.
2. **Mot de passe SMTP Brevo** dans un fichier de secret (non versionné) :
   ```bash
   mkdir -p /opt/telecom/secrets
   printf '%s' 'CLE_SMTP_BREVO' > /opt/telecom/secrets/alertmanager-smtp-password
   chmod 600 /opt/telecom/secrets/alertmanager-smtp-password
   ```
3. Adresse(s) destinataire des alertes : `to:` dans `alertmanager.yml`
   (par défaut `mindhirou@gmail.com`).

Puis démarrer les nouveaux services :
```bash
docker compose up -d node-exporter alertmanager prometheus grafana
docker compose ps        # les 4 doivent être Up
```

Dossier où `backup.sh` dépose l'horodatage de chaque sauvegarde (à créer une
fois, au nom de l'utilisateur qui lance la sauvegarde de 3 h) :

```bash
sudo install -d -m 755 -o "$USER" /opt/telecom/metrics
```

Ensuite, toute modification de nginx, de Grafana ou de ce dossier
`infra/prometheus` s'applique avec `make update-infra` (`make update` n'y touche
pas). Les configurations sont vérifiées avant tout remplacement.

## Vérifier

- **Prometheus** (tunnel SSH) `http://localhost:9090/targets` → toutes les cibles
  `UP` (api, node, prometheus). Plus de cibles fantômes.
- **Prometheus** `/alerts` → règles chargées (aucune active si tout va bien).
- **Grafana**, fermé au public, par tunnel SSH
  (`ssh -L 3030:localhost:3030 <utilisateur>@<serveur>`) puis
  `http://localhost:3030/grafana/` → dashboards « API — Vue d'ensemble » et
  « Infrastructure — Santé serveur » (disque, RAM, CPU, services up) avec données.
- **Test d'alerte** : abaisser temporairement le seuil disque à `> 0.01` dans
  `alerts.yml`, `docker compose restart prometheus`, attendre 5 min → email reçu.
  Remettre `0.80` ensuite.
- **Test d'envoi seul**, sans toucher aux seuils (l'e-mail arrive en une minute) :
  ```bash
  docker compose exec alertmanager amtool alert add TestEnvoi severity=warning --annotation=summary="Essai" --alertmanager.url=http://localhost:9093
  ```

## Alertes configurées

| Alerte | Seuil | Sévérité |
|--------|-------|----------|
| Disque bientôt plein | > 80 % pendant 10 min | warning |
| Disque presque saturé | > 92 % pendant 5 min | critical |
| Mémoire haute | > 90 % pendant 10 min | warning |
| API injoignable | up=0 pendant 3 min | critical |
| Sonde hôte injoignable | up=0 pendant 5 min | warning |
| Sauvegarde de la base en retard | > 26 h | critical |
| Sauvegarde des fichiers en retard | > 26 h | critical |
| Aucune trace de sauvegarde | 2 h | warning |
| Copie externe en échec | > 26 h, si `BACKUP_REMOTE` est défini | warning |
| Aucune copie externe | rappel le lundi à 8 h, si `BACKUP_REMOTE` est vide | warning |

Rappel toutes les 6 h tant qu'une alerte dure ; email « resolved » à la fin.
