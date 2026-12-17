-- Vues enregistrées de la page « Vue du parc » : un nom posé sur des colonnes,
-- des filtres et un tri. Aucune donnée de site n'y est stockée : les lignes sont
-- recalculées à l'ouverture, dans le périmètre de CELUI QUI REGARDE.
-- Privée par défaut ; partagée = visible des comptes de la même société.
-- Additive, aucune donnée existante touchée.

CREATE TABLE "vues_parc" (
  "id" TEXT NOT NULL,
  "nom" VARCHAR(60) NOT NULL,
  "etat" JSONB NOT NULL,
  "partagee" BOOLEAN NOT NULL DEFAULT false,
  "proprietaire_id" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "vues_parc_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "vues_parc_proprietaire_id_fkey" FOREIGN KEY ("proprietaire_id")
    REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "vues_parc_proprietaire_id_nom_key" ON "vues_parc"("proprietaire_id", "nom");
