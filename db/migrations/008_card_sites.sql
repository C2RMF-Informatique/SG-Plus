-- 008 : cartes ICOM / ICOMOS par site (Paris, Versailles).
--
-- Chaque site a ses propres cartes, son tableau, ses réservations et sa
-- gestion, totalement séparés. Les cartes existantes sont rattachées à Paris.
-- Un même nom de carte peut exister sur les deux sites (ex. « ICOM 1 »).
--
-- Migration additive : aucune réservation n'est modifiée.

ALTER TABLE cards ADD COLUMN IF NOT EXISTS site VARCHAR(20) NOT NULL DEFAULT 'paris';

ALTER TABLE cards DROP CONSTRAINT IF EXISTS cards_site_check;
ALTER TABLE cards ADD CONSTRAINT cards_site_check CHECK (site IN ('paris', 'versailles'));

-- Unicité du nom : par site et par type (au lieu de par type seulement)
ALTER TABLE cards DROP CONSTRAINT IF EXISTS cards_kind_label_key;
CREATE UNIQUE INDEX IF NOT EXISTS cards_site_kind_label_key ON cards(site, kind, label);
