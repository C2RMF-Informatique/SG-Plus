-- 009 : prolongation d'un emprunt en cours (même carte) et historique des cartes.
--
-- Avant : une « prolongation » était une NOUVELLE réservation, qui ne pouvait pas
-- chevaucher l'emprunt en cours et tombait souvent sur une autre carte. La carte
-- réellement gardée par l'emprunteur apparaissait libre après la date initiale.
--
-- Désormais, une prolongation modifie la réservation en cours :
--  - ext_status 'pending' : demande en attente des RH / du SG ; la carte reste
--    bloquée pour l'emprunteur jusqu'à ext_end_date ;
--  - acceptée : end_date devient ext_end_date (initial_end_date garde la date
--    d'origine) ; refusée ou annulée : end_date ne change pas.
--
-- card_reservation_events : journal de chaque réservation (création, décision,
-- prolongation, restitution, annulation) avec l'auteur, pour l'historique RH.
-- Les événements des réservations existantes sont reconstitués quand la date est connue.
--
-- Migration additive : aucune réservation existante n'est modifiée.

ALTER TABLE card_reservations ADD COLUMN IF NOT EXISTS initial_end_date DATE;
ALTER TABLE card_reservations ADD COLUMN IF NOT EXISTS ext_status VARCHAR(12);
ALTER TABLE card_reservations ADD COLUMN IF NOT EXISTS ext_end_date DATE;
ALTER TABLE card_reservations ADD COLUMN IF NOT EXISTS ext_comment TEXT;
ALTER TABLE card_reservations ADD COLUMN IF NOT EXISTS ext_requested_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE card_reservations ADD COLUMN IF NOT EXISTS ext_decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE card_reservations ADD COLUMN IF NOT EXISTS ext_decided_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE card_reservations ADD COLUMN IF NOT EXISTS ext_decision_note TEXT;
ALTER TABLE card_reservations ADD COLUMN IF NOT EXISTS returned_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE card_reservations ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE card_reservations ADD COLUMN IF NOT EXISTS cancelled_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE card_reservations DROP CONSTRAINT IF EXISTS card_reservations_ext_status_check;
ALTER TABLE card_reservations ADD CONSTRAINT card_reservations_ext_status_check
    CHECK (ext_status IS NULL OR ext_status IN ('pending', 'approved', 'refused', 'cancelled'));

CREATE INDEX IF NOT EXISTS idx_card_res_ext_pending ON card_reservations(ext_requested_at) WHERE ext_status = 'pending';

CREATE TABLE IF NOT EXISTS card_reservation_events (
    id SERIAL PRIMARY KEY,
    reservation_id INTEGER NOT NULL REFERENCES card_reservations(id) ON DELETE CASCADE,
    at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action VARCHAR(30) NOT NULL,
    details JSONB
);
CREATE INDEX IF NOT EXISTS idx_card_events_res ON card_reservation_events(reservation_id, at);

-- Reconstitution pour les réservations existantes (dates connues seulement)
INSERT INTO card_reservation_events (reservation_id, at, actor_id, action, details)
SELECT id, created_at, user_id, CASE WHEN needs_approval THEN 'requested' ELSE 'reserved' END,
       jsonb_build_object('start', start_date, 'end', end_date)
  FROM card_reservations r
 WHERE NOT EXISTS (SELECT 1 FROM card_reservation_events e WHERE e.reservation_id = r.id);

INSERT INTO card_reservation_events (reservation_id, at, actor_id, action, details)
SELECT id, decided_at, decided_by, CASE WHEN status = 'refused' THEN 'refused' ELSE 'approved' END,
       CASE WHEN decision_note IS NOT NULL THEN jsonb_build_object('note', decision_note) END
  FROM card_reservations
 WHERE decided_at IS NOT NULL;

INSERT INTO card_reservation_events (reservation_id, at, actor_id, action, details)
SELECT id, returned_at, NULL, 'returned', NULL
  FROM card_reservations
 WHERE returned_at IS NOT NULL;
