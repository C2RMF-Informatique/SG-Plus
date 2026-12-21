// Réservation des cartes ICOM / ICOMOS.
//
//  Tout compte connecté peut consulter le tableau et réserver, une seule carte à
//  la fois : ICOM ou ICOMOS, jamais les deux sur la même période.
//  Les rôles RH, SG et superAdmin gèrent les cartes (/manage/...).
//  Les demandes exceptionnelles (réservation de plus d'une semaine, statut
//  « pending », ou prolongation d'un emprunt en cours, ext_status « pending ») sont
//  acceptées ou refusées uniquement par les rôles de CARDS_APPROVER_ROLES
//  (« rh » et « sg » par défaut ; en DEV : « rh,superAdmin » pour les tests).
//
//  PROLONGATION : elle porte sur la réservation en cours (même carte). Tant
//  qu'elle attend une décision, la carte reste bloquée jusqu'à la date demandée.
//  Une carte retirée et pas encore restituée reste bloquée même après la date
//  de restitution prévue (« en retard »), jusqu'à ce que la restitution soit enregistrée.
//  Chaque étape est tracée dans card_reservation_events (historique RH).
//
//  ANONYMAT : pour un agent, le tableau (GET /board) ne contient JAMAIS l'identité de
//  l'emprunteur, ni son identifiant : une réservation d'un autre agent apparaît
//  seulement comme « indisponible ». Seules les réservations de l'utilisateur
//  connecté sont marquées « mine ». Les gestionnaires (RH, SG, superAdmin) voient en
//  plus le nom de l'emprunteur, dans le tableau et dans l'écran de gestion, pour le suivi.

const express = require('express');
const { pool } = require('../db/pool');
const { requireAuth } = require('../middleware/requireAuth');
const { requireRole } = require('../middleware/requireRole');
const { KINDS, SITES, COMMENT_MAX_LENGTH, rules, validatePeriod, reminderDateFor, parseSite, labelWithSite } = require('../lib/cards');
const { notifyExtensionRequest, notifyExtensionDecision, notifyReservation } = require('../lib/cardExtensionMail');
const { diffDays } = require('../lib/workdays');
const { runReminders } = require('../lib/cardReminders');
const { parseDate, addDays, closedReason, mondayOf, todayParis, previousWorkingDay } = require('../lib/workdays');

const router = express.Router();
router.use(requireAuth);

const MANAGER_ROLES = ['rh', 'sg', 'superAdmin'];
const requireManager = requireRole(...MANAGER_ROLES);
const isManager = (req) => MANAGER_ROLES.includes(req.session.userRole);
// Validation des demandes exceptionnelles de prolongation : RH uniquement par défaut
const { APPROVER_ROLES } = require('../lib/cardExtensionMail');
const requireApprover = requireRole(...APPROVER_ROLES);
const isApprover = (req) => APPROVER_ROLES.includes(req.session.userRole);

// Statuts qui occupent la carte : réservation en cours, ou demande en attente des RH
const HOLDING = "('active', 'pending')";
// Aujourd'hui à Paris (même référence que todayParis())
const TODAY_SQL = "(NOW() AT TIME ZONE 'Europe/Paris')::date";
// Date « sans fin » : une carte non restituée reste occupée tant que personne n'a cliqué sur « Restituée »
const OPEN_END = '9999-12-31';
// Dernier jour où la carte est réellement occupée par une réservation :
//  - la restitution prévue ;
//  - la date demandée si une prolongation attend une décision ;
//  - sans limite si la date de restitution est passée et que la carte n'a pas été restituée :
//    elle n'est plus réservable par personne jusqu'au clic sur « Restituée ».
const holdEnd = (r = 'r') => `GREATEST(${r}.end_date,
  CASE WHEN ${r}.ext_status = 'pending' THEN ${r}.ext_end_date END,
  CASE WHEN ${r}.status = 'active' AND ${r}.start_date <= ${TODAY_SQL} AND ${r}.end_date < ${TODAY_SQL} THEN DATE '${OPEN_END}' END)`;

// Une réservation dont la carte est encore entre les mains d'un emprunteur en retard
// (emprunt antérieur, même carte, non restitué) : nom de cet emprunteur et date prévue.
const WAITING_RETURN = (r = 'r') => `(SELECT json_build_object('firstName', ou.first_name, 'lastName', ou.last_name,
      'email', ou.email, 'plannedEnd', to_char(o.end_date, 'YYYY-MM-DD'))
    FROM card_reservations o JOIN users ou ON ou.id = o.user_id
   WHERE o.card_id = ${r}.card_id AND o.id <> ${r}.id AND o.status = 'active'
     AND o.start_date < ${r}.start_date AND o.end_date < ${TODAY_SQL}
   ORDER BY o.start_date LIMIT 1)`;

// Journal de la réservation (historique RH). Ne bloque jamais l'action en cas d'échec.
async function logEvent(db, reservationId, actorId, action, details = null) {
  try {
    await db.query(
      'INSERT INTO card_reservation_events (reservation_id, actor_id, action, details) VALUES ($1, $2, $3, $4)',
      [reservationId, actorId || null, action, details ? JSON.stringify(details) : null]
    );
  } catch (err) {
    console.error(`[cartes] Journal (${action}, réservation ${reservationId}) :`, err.message);
  }
}
const frShortDate = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

const FAIL = { error: 'Une erreur est survenue, veuillez réessayer.' };
const D = (col) => `to_char(${col}, 'YYYY-MM-DD')`;

function parseId(value) {
  const id = Number.parseInt(value, 10);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function present(row) {
  return {
    id: row.id,
    kind: row.kind,
    site: row.site || 'paris',
    cardLabel: row.label,
    startDate: row.start_date,
    endDate: row.end_date,
    extended: row.extended,
    reason: row.reason,
    status: row.status,
    reminderDate: row.reminder_date,
    comment: row.comment || null,
    needsApproval: !!row.needs_approval,
    decisionNote: row.decision_note || null,
    initialEndDate: row.initial_end_date || null,
    overdue: row.status === 'active' && !!row.today && row.end_date < row.today,
    extension: row.ext_status ? {
      status: row.ext_status,
      endDate: row.ext_end_date,
      comment: row.ext_comment || null,
      decisionNote: row.ext_decision_note || null,
    } : null,
  };
}

// Colonnes communes pour present()
const RES_COLS = (r = 'r') => `${r}.id, ${D(`${r}.start_date`)} AS start_date, ${D(`${r}.end_date`)} AS end_date,
  ${r}.extended, ${r}.reason, ${r}.status, ${D(`${r}.reminder_date`)} AS reminder_date,
  ${r}.comment, ${r}.needs_approval, ${r}.decision_note, ${D(`${r}.initial_end_date`)} AS initial_end_date,
  ${r}.ext_status, ${D(`${r}.ext_end_date`)} AS ext_end_date, ${r}.ext_comment, ${r}.ext_decision_note,
  ${D(TODAY_SQL)} AS today`;

// ---------------------------------------------------------------
// GET /api/cards/board?from=AAAA-MM-JJ&weeks=4 — tableau de disponibilité (anonyme)
// ---------------------------------------------------------------
router.get('/board', async (req, res) => {
  try {
    const today = todayParis();
    const r = rules();

    // Fenêtre : semaines entières (du lundi), de la semaine précédente à 6 mois.
    // Les gestionnaires (RH, SG, superAdmin) remontent aussi loin qu'ils le souhaitent.
    const manager = isManager(req);
    const earliest = manager ? '2000-01-03' : mondayOf(addDays(today, -7));
    const latest = mondayOf(addDays(today, r.maxAheadDays));
    let from = parseDate(req.query.from) ? mondayOf(req.query.from) : mondayOf(today);
    if (from < earliest) from = earliest;
    if (from > latest) from = latest;
    const weeks = Math.min(8, Math.max(1, Number.parseInt(req.query.weeks, 10) || 4));
    const to = addDays(from, weeks * 7 - 1);

    const days = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const closed = closedReason(d);
      days.push({ date: d, working: closed === null, closedReason: closed });
    }

    const site = parseSite(req.query.site);
    const cards = (await pool.query(
      `SELECT id, kind, label, active FROM cards WHERE site = $1 ${manager ? '' : 'AND active'} ORDER BY kind, id`,
      [site]
    )).rows;

    // user_id sert UNIQUEMENT à calculer « mine » : il n'est jamais renvoyé.
    // Le nom de l'emprunteur n'est lu et renvoyé que pour un gestionnaire (RH, SG, superAdmin).
    // Les gestionnaires voient aussi les emprunts passés (restitués) : du retrait au
    // jour réel de la restitution.
    const occupiedEnd = `CASE WHEN r.status = 'returned'
      THEN GREATEST(r.end_date, (r.returned_at AT TIME ZONE 'Europe/Paris')::date) ELSE ${holdEnd()} END`;
    const busy = (await pool.query(
      `SELECT r.id, r.card_id, r.user_id, r.status, ${D('r.start_date')} AS start_date, ${D(occupiedEnd)} AS hold_end,
              ${D('r.end_date')} AS end_date, r.ext_status, ${D('r.ext_end_date')} AS ext_end_date,
              u.first_name, u.last_name, u.email
         FROM card_reservations r JOIN users u ON u.id = r.user_id JOIN cards c ON c.id = r.card_id
        WHERE c.site = $3 AND r.status IN ${manager ? "('active', 'pending', 'returned')" : HOLDING}
          AND r.start_date <= $2::date AND ${occupiedEnd} >= $1::date
        ORDER BY r.start_date`,
      [from, to, site]
    )).rows;

    const byCard = new Map();
    for (const b of busy) {
      const mine = b.user_id === req.session.userId;
      const entry = { start: b.start_date, end: b.hold_end, mine };
      if (mine) entry.reservationId = b.id;
      // « en attente » / « en retard » ne sont révélés qu'à l'emprunteur et aux gestionnaires
      if ((mine || manager) && b.status === 'pending') entry.pending = true;
      if (mine || manager) {
        entry.plannedEnd = b.end_date;
        if (b.ext_status === 'pending') entry.extensionPending = b.ext_end_date;
        if (b.status === 'returned') entry.returned = true;
        if (b.status === 'active' && b.end_date < today) entry.overdue = true;
      }
      if (manager) entry.borrower = { firstName: b.first_name, lastName: b.last_name, email: b.email };
      entry._late = b.status === 'active' && b.start_date <= today && b.end_date < today;
      if (!byCard.has(b.card_id)) byCard.set(b.card_id, []);
      byCard.get(b.card_id).push(entry);
    }
    // Carte non restituée : occupée sans limite, sauf si une autre réservation était déjà
    // prévue ensuite. On l'arrête alors la veille, et cette réservation est signalée.
    for (const list of byCard.values()) {
      list.forEach((entry, i) => {
        if (!entry._late) return;
        const next = list.slice(i + 1).find((x) => x.start > entry.start && !x.returned);
        if (next) {
          const dayBefore = new Date(Date.parse(next.start + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
          entry.end = dayBefore < entry.start ? entry.start : dayBefore;
          if (next.mine || manager) next.waitingReturn = true;
        }
      });
      list.forEach((entry) => { delete entry._late; });
    }

    return res.json({
      today,
      site,
      sites: SITES,
      from,
      to,
      days,
      rules: { maxDays: r.maxDays, maxDaysExceptional: r.maxDaysExceptional, maxAheadDays: r.maxAheadDays, commentMaxLength: COMMENT_MAX_LENGTH },
      kinds: KINDS,
      canManage: manager,
      canApprove: isApprover(req),
      cards: cards.map((c) => ({ id: c.id, kind: c.kind, label: c.label, active: c.active, busy: byCard.get(c.id) || [] })),
    });
  } catch (err) {
    console.error('[cartes/board] Erreur :', err);
    return res.status(500).json(FAIL);
  }
});

// ---------------------------------------------------------------
// GET /api/cards/mine — mes réservations
// ---------------------------------------------------------------
router.get('/mine', async (req, res) => {
  try {
    const today = todayParis();
    const { rows } = await pool.query(
      `SELECT ${RES_COLS()}, c.kind, c.label, c.site,
              CASE WHEN r.status IN ${HOLDING} THEN ${WAITING_RETURN()} END AS waiting_return
         FROM card_reservations r JOIN cards c ON c.id = r.card_id
        WHERE r.user_id = $1
        ORDER BY (r.status IN ${HOLDING}) DESC, r.start_date DESC, r.id DESC
        LIMIT 30`,
      [req.session.userId]
    );
    return res.json({
      reservations: rows.map((row) => ({
        ...present(row),
        // l'emprunteur sait seulement que la carte n'est pas revenue (pas qui l'a)
        waitingReturn: row.waiting_return ? { plannedEnd: row.waiting_return.plannedEnd } : null,
        canCancel: (row.status === 'active' && row.start_date > today) || row.status === 'pending',
        canReturn: row.status === 'active' && row.start_date <= today,
        canExtend: row.status === 'active' && row.ext_status !== 'pending',
      })),
    });
  } catch (err) {
    console.error('[cartes/mine] Erreur :', err);
    return res.status(500).json(FAIL);
  }
});

// ---------------------------------------------------------------
// POST /api/cards/reservations — réserver une carte (la première disponible du type)
// ---------------------------------------------------------------
router.post('/reservations', async (req, res) => {
  const body = req.body || {};
  const kind = String(body.kind || '').toUpperCase();
  const site = parseSite(body.site);
  const startDate = String(body.startDate || '');
  const endDate = String(body.endDate || '');
  const comment = typeof body.comment === 'string' ? body.comment.replace(/\r\n/g, '\n').trim() : '';

  if (!KINDS.includes(kind)) return res.status(400).json({ error: 'Type de carte invalide (ICOM ou ICOMOS).' });
  if (comment.length > COMMENT_MAX_LENGTH) return res.status(400).json({ error: `Le commentaire ne peut pas dépasser ${COMMENT_MAX_LENGTH} caractères.` });

  const check = validatePeriod({ startDate, endDate, comment }, todayParis());
  if (check.error) return res.status(400).json({ error: check.error });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Verrouille les cartes du type : deux réservations simultanées ne peuvent pas
    // obtenir la même carte (la seconde attend, puis voit la première).
    const cards = (await client.query(
      'SELECT id, label FROM cards WHERE kind = $1 AND site = $2 AND active ORDER BY id FOR UPDATE',
      [kind, site]
    )).rows;
    if (cards.length === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Aucune carte ${kind} n'est disponible à la réservation pour le moment à ${SITES[site]}.` });
    }

    // Une seule carte à la fois : ICOM OU ICOMOS, jamais les deux sur des périodes qui se
    // chevauchent (réservations confirmées ou demandes en attente des RH). Le verrou sur
    // le compte empêche deux réservations simultanées (une de chaque type) de passer.
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [req.session.userId]);
    const mineOverlap = await client.query(
      `SELECT c.kind, r.status, ${D('r.start_date')} AS start_date, ${D('r.end_date')} AS end_date
         FROM card_reservations r JOIN cards c ON c.id = r.card_id
        WHERE r.user_id = $1 AND c.site = $4 AND r.status IN ${HOLDING}
          AND r.start_date <= $3::date AND ${holdEnd()} >= $2::date
        ORDER BY r.start_date LIMIT 1`,
      [req.session.userId, startDate, endDate, site]
    );
    if (mineOverlap.rows.length > 0) {
      await client.query('ROLLBACK');
      const o = mineOverlap.rows[0];
      const what = o.status === 'pending' ? `une demande de carte ${o.kind} en attente des RH` : `une réservation de carte ${o.kind}`;
      const fr = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
      return res.status(409).json({
        error: o.kind === kind
          ? `Vous avez déjà ${what} qui chevauche cette période (du ${fr(o.start_date)} au ${fr(o.end_date)}).`
          : `Vous avez déjà ${what} du ${fr(o.start_date)} au ${fr(o.end_date)} : on ne peut pas emprunter une carte ICOM et une carte ICOMOS en même temps, c'est l'une ou l'autre.`,
      });
    }

    let chosen = null;
    for (const card of cards) {
      const taken = await client.query(
        `SELECT 1 FROM card_reservations r
          WHERE r.card_id = $1 AND r.status IN ${HOLDING} AND r.start_date <= $3::date AND ${holdEnd()} >= $2::date LIMIT 1`,
        [card.id, startDate, endDate]
      );
      if (taken.rows.length === 0) { chosen = card; break; }
    }
    if (!chosen) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Aucune carte ${kind} n'est disponible sur cette période à ${SITES[site]}.` });
    }

    const status = check.needsApproval ? 'pending' : 'active';
    const inserted = await client.query(
      `INSERT INTO card_reservations (card_id, user_id, start_date, end_date, extended, reason, reminder_date, status, comment, needs_approval)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, ${D('start_date')} AS start_date, ${D('end_date')} AS end_date, extended, reason, status, ${D('reminder_date')} AS reminder_date,
                 comment, needs_approval, decision_note`,
      [chosen.id, req.session.userId, startDate, endDate, check.extended, null, reminderDateFor(startDate, endDate), status, comment || null, check.needsApproval]
    );
    await logEvent(client, inserted.rows[0].id, req.session.userId, check.needsApproval ? 'requested' : 'reserved', { start: startDate, end: endDate });
    await client.query('COMMIT');

    const reservation = present({ ...inserted.rows[0], kind, site, label: chosen.label });
    // Les RH sont prévenus de chaque réservation : demande de validation au-delà de la
    // durée habituelle, simple information sinon. Sans attendre l'envoi : la réservation
    // est enregistrée quoi qu'il arrive.
    const u = (await pool.query('SELECT first_name, last_name, email FROM users WHERE id = $1', [req.session.userId])).rows[0] || {};
    const borrower = { firstName: u.first_name, lastName: u.last_name, email: u.email || req.session.userEmail };
    const label = labelWithSite(chosen.label, site);
    if (check.needsApproval) {
      notifyExtensionRequest({
        reservationId: reservation.id, kind, site, label, startDate, endDate, days: check.days, comment, borrower,
      }).catch((err) => console.error('[cartes/extension] E-mail RH impossible :', err.message));
    } else {
      notifyReservation({
        reservationId: reservation.id, kind, site, label, startDate, endDate, comment, borrower,
      }).catch((err) => console.error('[cartes/reserve] E-mail RH impossible :', err.message));
    }
    return res.status(201).json({ reservation });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[cartes/reserve] Erreur :', err);
    return res.status(500).json(FAIL);
  } finally {
    client.release();
  }
});

// Récupère une réservation que l'utilisateur a le droit de clôturer (la sienne, ou n'importe laquelle pour un gestionnaire)
async function loadClosable(req, res) {
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: 'Réservation invalide.' }); return null; }
  const { rows } = await pool.query(
    `SELECT id, user_id, card_id, status, ${D('start_date')} AS start_date, ${D('end_date')} AS end_date,
            ext_status, ${D('ext_end_date')} AS ext_end_date FROM card_reservations WHERE id = $1`,
    [id]
  );
  const row = rows[0];
  // Même réponse pour « inexistante » et « celle de quelqu'un d'autre » : pas d'indication sur les autres
  if (!row || (row.user_id !== req.session.userId && !isManager(req))) {
    res.status(404).json({ error: 'Réservation introuvable.' });
    return null;
  }
  if (row.status !== 'active' && row.status !== 'pending') {
    res.status(409).json({ error: 'Cette réservation est déjà clôturée.' });
    return null;
  }
  return row;
}

// POST /api/cards/reservations/:id/cancel — annuler (avant le retrait)
router.post('/reservations/:id/cancel', async (req, res) => {
  try {
    const row = await loadClosable(req, res);
    if (!row) return;
    if (row.status === 'active' && row.start_date <= todayParis() && !isManager(req)) {
      return res.status(409).json({ error: 'La période a commencé : utilisez « Restituer la carte ».' });
    }
    await pool.query(
      `UPDATE card_reservations SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = $2,
              ext_status = CASE WHEN ext_status = 'pending' THEN 'cancelled' ELSE ext_status END
        WHERE id = $1`,
      [row.id, req.session.userId]
    );
    await logEvent(pool, row.id, req.session.userId, 'cancelled');
    if (row.user_id !== req.session.userId) console.log(`[cartes] ${req.session.userEmail} a annulé la réservation ${row.id}.`);
    return res.json({ message: 'Réservation annulée.' });
  } catch (err) {
    console.error('[cartes/cancel] Erreur :', err);
    return res.status(500).json(FAIL);
  }
});

// POST /api/cards/reservations/:id/return — restituer la carte (libère la carte dès aujourd'hui)
router.post('/reservations/:id/return', async (req, res) => {
  try {
    const row = await loadClosable(req, res);
    if (!row) return;
    const today = todayParis();
    if (row.status === 'pending') {
      return res.status(409).json({ error: 'Cette demande attend encore la validation des RH : annulez-la si besoin.' });
    }
    if (row.start_date > today) {
      return res.status(409).json({ error: "La carte n'a pas encore été retirée : annulez la réservation." });
    }
    // La restitution prévue est conservée (initial_end_date) si la carte revient plus tôt
    await pool.query(
      `UPDATE card_reservations
          SET status = 'returned', returned_at = NOW(), returned_by = $3,
              initial_end_date = CASE WHEN end_date > $2::date THEN COALESCE(initial_end_date, end_date) ELSE initial_end_date END,
              end_date = LEAST(end_date, $2::date),
              ext_status = CASE WHEN ext_status = 'pending' THEN 'cancelled' ELSE ext_status END
        WHERE id = $1`,
      [row.id, today, req.session.userId]
    );
    await logEvent(pool, row.id, req.session.userId, 'returned', {
      planned: row.end_date,
      lateDays: row.end_date < today ? diffDays(row.end_date, today) : 0,
    });
    if (row.user_id !== req.session.userId) console.log(`[cartes] ${req.session.userEmail} a enregistré la restitution de la réservation ${row.id}.`);
    return res.json({ message: 'Restitution enregistrée.' });
  } catch (err) {
    console.error('[cartes/return] Erreur :', err);
    return res.status(500).json(FAIL);
  }
});

// ---------------------------------------------------------------
// POST /api/cards/reservations/:id/extend { endDate, comment } — prolonger l'emprunt
// en cours, SUR LA MÊME CARTE. Durée totale ≤ 1 semaine : appliquée tout de suite ;
// au-delà : demande soumise aux RH / SG, la carte reste bloquée en attendant.
// ---------------------------------------------------------------
router.post('/reservations/:id/extend', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Réservation invalide.' });
  const body = req.body || {};
  const newEnd = String(body.endDate || '');
  const comment = typeof body.comment === 'string' ? body.comment.replace(/\r\n/g, '\n').trim() : '';
  if (comment.length > COMMENT_MAX_LENGTH) return res.status(400).json({ error: `Le commentaire ne peut pas dépasser ${COMMENT_MAX_LENGTH} caractères.` });
  if (!parseDate(newEnd)) return res.status(400).json({ error: 'Choisissez la nouvelle date de restitution.' });

  const today = todayParis();
  const r = rules();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = (await client.query(
      `SELECT r.id, r.user_id, r.card_id, r.status, r.ext_status, ${D('r.start_date')} AS start_date, ${D('r.end_date')} AS end_date,
              c.kind, c.label, c.site
         FROM card_reservations r JOIN cards c ON c.id = r.card_id
        WHERE r.id = $1 FOR UPDATE OF r`,
      [id]
    )).rows[0];
    if (!found || (found.user_id !== req.session.userId && !isManager(req))) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Réservation introuvable.' });
    }
    const fail = async (code, error) => { await client.query('ROLLBACK'); return res.status(code).json({ error }); };
    if (found.status !== 'active') return fail(409, 'Seule une réservation confirmée et non restituée peut être prolongée.');
    if (found.ext_status === 'pending') return fail(409, 'Une demande de prolongation attend déjà une décision.');
    if (newEnd <= found.end_date) return fail(400, `La nouvelle date doit être après la restitution prévue (${frShortDate(found.end_date)}).`);
    if (newEnd < today) return fail(400, 'La nouvelle date de restitution ne peut pas être dans le passé.');
    const closed = closedReason(newEnd);
    if (closed) return fail(400, `La restitution doit avoir lieu un jour ouvré : ce jour est fermé (${closed.toLowerCase()}).`);
    if (diffDays(today, newEnd) > r.maxAheadDays) return fail(400, 'La restitution ne peut pas dépasser 6 mois à l\'avance.');
    const days = diffDays(found.start_date, newEnd);
    if (days > r.maxDaysExceptional) return fail(400, `Même à titre exceptionnel, l'emprunt ne peut pas dépasser ${r.maxDaysExceptional / 7} semaines au total.`);
    const needsApproval = days > r.maxDays;
    if (needsApproval && !comment) {
      return fail(400, 'Au-delà d\'une semaine d\'emprunt au total, la prolongation est exceptionnelle : justifiez-la dans le commentaire. Elle sera soumise à la validation des RH ou du SG.');
    }

    // La carte doit être libre après la restitution prévue (autres réservations de la même carte)
    await client.query('SELECT 1 FROM cards WHERE id = $1 FOR UPDATE', [found.card_id]);
    const next = (await client.query(
      `SELECT ${D('r.start_date')} AS start_date FROM card_reservations r
        WHERE r.card_id = $1 AND r.id <> $2 AND r.status IN ${HOLDING}
          AND r.start_date <= $4::date AND ${holdEnd()} > $3::date
        ORDER BY r.start_date LIMIT 1`,
      [found.card_id, id, found.end_date, newEnd]
    )).rows[0];
    if (next) {
      const lastFree = previousWorkingDay(next.start_date);
      return fail(409, lastFree > found.end_date
        ? `La ${found.label} est réservée par une autre personne à partir du ${frShortDate(next.start_date)} : prolongation possible au plus tard jusqu'au ${frShortDate(lastFree)}.`
        : `La ${found.label} est réservée par une autre personne dès le ${frShortDate(next.start_date)} : elle ne peut pas être prolongée. Contactez les RH ou le SG.`);
    }
    // Une seule carte à la fois : pas d'autre réservation de l'emprunteur sur la période ajoutée
    const mineOverlap = (await client.query(
      `SELECT c.label, ${D('r.start_date')} AS start_date FROM card_reservations r JOIN cards c ON c.id = r.card_id
        WHERE r.user_id = $1 AND r.id <> $2 AND c.site = $5 AND r.status IN ${HOLDING}
          AND r.start_date <= $4::date AND ${holdEnd()} > $3::date
        ORDER BY r.start_date LIMIT 1`,
      [found.user_id, id, found.end_date, newEnd, found.site]
    )).rows[0];
    if (mineOverlap) {
      return fail(409, `Une autre réservation (${mineOverlap.label}, à partir du ${frShortDate(mineOverlap.start_date)}) chevauche cette prolongation : annulez-la d'abord, une seule carte à la fois.`);
    }

    if (needsApproval) {
      await client.query(
        `UPDATE card_reservations
            SET ext_status = 'pending', ext_end_date = $2, ext_comment = $3, ext_requested_at = NOW(),
                ext_decided_by = NULL, ext_decided_at = NULL, ext_decision_note = NULL
          WHERE id = $1`,
        [id, newEnd, comment]
      );
      await logEvent(client, id, req.session.userId, 'extension_requested', { from: found.end_date, to: newEnd, comment });
    } else {
      await client.query(
        `UPDATE card_reservations
            SET initial_end_date = COALESCE(initial_end_date, end_date), end_date = $2, reminder_date = $3,
                reminder_sent_at = NULL, reminder_status = NULL, reminder_error = NULL
          WHERE id = $1`,
        [id, newEnd, reminderDateFor(found.start_date, newEnd)]
      );
      await logEvent(client, id, req.session.userId, 'extended', { from: found.end_date, to: newEnd, comment: comment || undefined });
    }
    await client.query('COMMIT');

    const u = (await pool.query('SELECT first_name, last_name, email FROM users WHERE id = $1', [found.user_id])).rows[0] || {};
    const borrower = { firstName: u.first_name, lastName: u.last_name, email: u.email };
    const label = labelWithSite(found.label, found.site);
    const extension = { previousEnd: found.end_date };
    if (needsApproval) {
      notifyExtensionRequest({
        reservationId: id, kind: found.kind, site: found.site, label, startDate: found.start_date, endDate: newEnd, days, comment, borrower, extension,
      }).catch((err) => console.error('[cartes/extend] E-mail RH impossible :', err.message));
    } else {
      notifyReservation({
        reservationId: id, kind: found.kind, site: found.site, label, startDate: found.start_date, endDate: newEnd, comment, borrower, extension,
      }).catch((err) => console.error('[cartes/extend] E-mail RH impossible :', err.message));
    }
    return res.json({
      pending: needsApproval,
      message: needsApproval
        ? `Demande envoyée : la ${found.label} reste bloquée pour vous jusqu'au ${frShortDate(newEnd)} en attendant la décision des RH ou du SG.`
        : `Emprunt prolongé : la ${found.label} est à restituer le ${frShortDate(newEnd)}.`,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[cartes/extend] Erreur :', err);
    return res.status(500).json(FAIL);
  } finally {
    client.release();
  }
});

// POST /api/cards/reservations/:id/extend/cancel — retirer une demande de prolongation
router.post('/reservations/:id/extend/cancel', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Réservation invalide.' });
  try {
    const { rows } = await pool.query(
      `UPDATE card_reservations SET ext_status = 'cancelled'
        WHERE id = $1 AND ext_status = 'pending' AND (user_id = $2 OR $3::boolean)
        RETURNING id`,
      [id, req.session.userId, isManager(req)]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Aucune demande de prolongation en attente.' });
    await logEvent(pool, id, req.session.userId, 'extension_cancelled');
    return res.json({ message: 'Demande de prolongation retirée.' });
  } catch (err) {
    console.error('[cartes/extend-cancel] Erreur :', err);
    return res.status(500).json(FAIL);
  }
});

// ===============================================================
// Gestion RH / SG
// ===============================================================

// GET /api/cards/manage — cartes et réservations en cours AVEC l'identité des emprunteurs
router.get('/manage', requireManager, async (req, res) => {
  try {
    const site = parseSite(req.query.site);
    const cards = (await pool.query(
      `SELECT c.id, c.kind, c.label, c.active,
              (SELECT COUNT(*)::int FROM card_reservations r WHERE r.card_id = c.id) AS reservation_count
         FROM cards c WHERE c.site = $1 ORDER BY c.kind, c.id`,
      [site]
    )).rows;
    const reservations = (await pool.query(
      `SELECT ${RES_COLS()}, c.id AS card_id, c.kind, c.label, c.site, r.reminder_sent_at, r.reminder_status,
              r.created_at, r.ext_requested_at, u.first_name, u.last_name, u.email,
              ${WAITING_RETURN()} AS waiting_return
         FROM card_reservations r
         JOIN cards c ON c.id = r.card_id
         JOIN users u ON u.id = r.user_id
        WHERE c.site = $1 AND r.status IN ${HOLDING}
        ORDER BY r.start_date, r.id`,
      [site]
    )).rows;
    return res.json({
      site,
      canApprove: isApprover(req),
      cards: cards.map((c) => ({ id: c.id, kind: c.kind, label: c.label, active: c.active, reservationCount: c.reservation_count })),
      reservations: reservations.map((r) => ({
        ...present(r),
        cardId: r.card_id,
        requestedAt: r.created_at,
        extensionRequestedAt: r.ext_requested_at,
        reminderSentAt: r.reminder_sent_at,
        reminderStatus: r.reminder_status,
        waitingReturn: r.waiting_return || null,
        borrower: { firstName: r.first_name, lastName: r.last_name, email: r.email },
      })),
    });
  } catch (err) {
    console.error('[cartes/manage] Erreur :', err);
    return res.status(500).json(FAIL);
  }
});

// POST /api/cards/manage/cards — ajouter une carte { kind, label }
router.post('/manage/cards', requireManager, async (req, res) => {
  const kind = String((req.body && req.body.kind) || '').toUpperCase();
  const label = String((req.body && req.body.label) || '').replace(/\s+/g, ' ').trim();
  const site = parseSite(req.body && req.body.site);
  if (!KINDS.includes(kind)) return res.status(400).json({ error: 'Type de carte invalide (ICOM ou ICOMOS).' });
  if (!label || label.length > 60) return res.status(400).json({ error: 'Le nom de la carte est requis (60 caractères maximum).' });
  try {
    const { rows } = await pool.query(
      'INSERT INTO cards (kind, label, site) VALUES ($1, $2, $3) RETURNING id, kind, label, site, active',
      [kind, label, site]
    );
    console.log(`[cartes] ${req.session.userEmail} a ajouté la carte ${kind} « ${label} » (${SITES[site]}).`);
    return res.status(201).json({ card: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Une carte porte déjà ce nom pour ce type sur ce site.' });
    console.error('[cartes/add] Erreur :', err);
    return res.status(500).json(FAIL);
  }
});

// PATCH /api/cards/manage/cards/:id — renommer, désactiver (perdue, en réparation…) ou réactiver
router.patch('/manage/cards/:id', requireManager, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Carte invalide.' });
  const sets = [];
  const params = [];
  if (typeof req.body.active === 'boolean') { params.push(req.body.active); sets.push(`active = $${params.length}`); }
  if (typeof req.body.kind === 'string') {
    const kind = req.body.kind.toUpperCase();
    if (!KINDS.includes(kind)) return res.status(400).json({ error: 'Type de carte invalide (ICOM ou ICOMOS).' });
    try {
      const current = (await pool.query(
        'SELECT kind, EXISTS (SELECT 1 FROM card_reservations WHERE card_id = $1) AS used FROM cards WHERE id = $1', [id]
      )).rows[0];
      if (current && current.kind !== kind && current.used) {
        return res.status(409).json({ error: 'Le type ne peut plus être changé : cette carte a déjà été réservée (l\'historique serait faussé).' });
      }
    } catch (err) {
      console.error('[cartes/update] Erreur :', err);
      return res.status(500).json(FAIL);
    }
    params.push(kind); sets.push(`kind = $${params.length}`);
  }
  if (typeof req.body.label === 'string') {
    const label = req.body.label.replace(/\s+/g, ' ').trim();
    if (!label || label.length > 60) return res.status(400).json({ error: 'Le nom de la carte est requis (60 caractères maximum).' });
    params.push(label); sets.push(`label = $${params.length}`);
  }
  if (sets.length === 0) return res.status(400).json({ error: 'Rien à modifier.' });
  params.push(id);
  try {
    const { rows } = await pool.query(
      `UPDATE cards SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id, kind, label, active`,
      params
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Carte introuvable.' });
    return res.json({ card: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Une carte porte déjà ce nom pour ce type sur ce site.' });
    console.error('[cartes/update] Erreur :', err);
    return res.status(500).json(FAIL);
  }
});

// DELETE /api/cards/manage/cards/:id — supprimer une carte jamais réservée (sinon : la désactiver)
router.delete('/manage/cards/:id', requireManager, async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Carte invalide.' });
  try {
    const used = await pool.query('SELECT 1 FROM card_reservations WHERE card_id = $1 LIMIT 1', [id]);
    if (used.rows.length > 0) {
      return res.status(409).json({ error: 'Cette carte a des réservations : désactivez-la plutôt que de la supprimer.' });
    }
    const { rowCount } = await pool.query('DELETE FROM cards WHERE id = $1', [id]);
    if (rowCount === 0) return res.status(404).json({ error: 'Carte introuvable.' });
    return res.json({ message: 'Carte supprimée.' });
  } catch (err) {
    console.error('[cartes/delete] Erreur :', err);
    return res.status(500).json(FAIL);
  }
});

// ---------------------------------------------------------------
// POST /api/cards/manage/reservations/:id/approve | /refuse { note? }
// Décision des RH sur une demande exceptionnelle de prolongation
// ---------------------------------------------------------------
async function decide(req, res, approved) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Réservation invalide.' });
  const note = typeof (req.body && req.body.note) === 'string' ? req.body.note.replace(/\r\n/g, '\n').trim() : '';
  if (note.length > COMMENT_MAX_LENGTH) return res.status(400).json({ error: `Le commentaire ne peut pas dépasser ${COMMENT_MAX_LENGTH} caractères.` });
  try {
    const { rows } = await pool.query(
      `UPDATE card_reservations
          SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4
        WHERE id = $1 AND status = 'pending'
        RETURNING id, ${D('start_date')} AS start_date, ${D('end_date')} AS end_date, card_id, user_id`,
      [id, approved ? 'active' : 'refused', req.session.userId, note || null]
    );
    if (rows.length === 0) return res.status(409).json({ error: 'Cette demande a déjà été traitée ou n\'existe plus.' });
    const r = rows[0];
    const info = (await pool.query(
      `SELECT c.kind, c.label, c.site, u.first_name, u.last_name, u.email
         FROM cards c, users u WHERE c.id = $1 AND u.id = $2`,
      [r.card_id, r.user_id]
    )).rows[0] || {};
    console.log(`[cartes] ${req.session.userEmail} a ${approved ? 'accepté' : 'refusé'} la demande de prolongation ${r.id}.`);
    await logEvent(pool, r.id, req.session.userId, approved ? 'approved' : 'refused', note ? { note } : null);
    const mail = await notifyExtensionDecision({
      reservationId: r.id, approved, kind: info.kind, label: labelWithSite(info.label, info.site), startDate: r.start_date, endDate: r.end_date, note,
      borrower: { firstName: info.first_name, lastName: info.last_name, email: info.email },
    }).catch((err) => ({ ok: false, status: 'failed', error: err.message }));
    return res.json({
      message: approved ? 'Demande acceptée : la réservation est confirmée.' : 'Demande refusée : la carte est libérée.',
      mailStatus: mail.status,
    });
  } catch (err) {
    console.error('[cartes/decide] Erreur :', err);
    return res.status(500).json(FAIL);
  }
}
router.post('/manage/reservations/:id/approve', requireApprover, (req, res) => decide(req, res, true));
router.post('/manage/reservations/:id/refuse', requireApprover, (req, res) => decide(req, res, false));

// ---------------------------------------------------------------
// POST /api/cards/manage/reservations/:id/extension/approve | /refuse { note? }
// Décision sur la prolongation d'un emprunt en cours
// ---------------------------------------------------------------
async function decideExtension(req, res, approved) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Réservation invalide.' });
  const note = typeof (req.body && req.body.note) === 'string' ? req.body.note.replace(/\r\n/g, '\n').trim() : '';
  if (note.length > COMMENT_MAX_LENGTH) return res.status(400).json({ error: `Le commentaire ne peut pas dépasser ${COMMENT_MAX_LENGTH} caractères.` });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = (await client.query(
      `SELECT r.id, r.user_id, ${D('r.start_date')} AS start_date, ${D('r.end_date')} AS end_date, ${D('r.ext_end_date')} AS ext_end_date,
              c.kind, c.label, c.site, u.first_name, u.last_name, u.email
         FROM card_reservations r JOIN cards c ON c.id = r.card_id JOIN users u ON u.id = r.user_id
        WHERE r.id = $1 AND r.status = 'active' AND r.ext_status = 'pending' FOR UPDATE OF r`,
      [id]
    )).rows[0];
    if (!found) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Cette demande a déjà été traitée ou n\'existe plus.' });
    }
    if (approved) {
      await client.query(
        `UPDATE card_reservations
            SET initial_end_date = COALESCE(initial_end_date, end_date), end_date = ext_end_date, reminder_date = $2,
                reminder_sent_at = NULL, reminder_status = NULL, reminder_error = NULL,
                ext_status = 'approved', ext_decided_by = $3, ext_decided_at = NOW(), ext_decision_note = $4
          WHERE id = $1`,
        [id, reminderDateFor(found.start_date, found.ext_end_date), req.session.userId, note || null]
      );
    } else {
      await client.query(
        `UPDATE card_reservations
            SET ext_status = 'refused', ext_decided_by = $2, ext_decided_at = NOW(), ext_decision_note = $3
          WHERE id = $1`,
        [id, req.session.userId, note || null]
      );
    }
    await logEvent(client, id, req.session.userId, approved ? 'extension_approved' : 'extension_refused',
      { from: found.end_date, to: found.ext_end_date, note: note || undefined });
    await client.query('COMMIT');
    console.log(`[cartes] ${req.session.userEmail} a ${approved ? 'accepté' : 'refusé'} la prolongation de la réservation ${id}.`);
    const mail = await notifyExtensionDecision({
      reservationId: id, approved, kind: found.kind, label: labelWithSite(found.label, found.site),
      startDate: found.start_date, endDate: found.ext_end_date, note,
      borrower: { firstName: found.first_name, lastName: found.last_name, email: found.email },
      extension: { previousEnd: found.end_date },
    }).catch((err) => ({ ok: false, status: 'failed', error: err.message }));
    return res.json({
      message: approved
        ? `Prolongation acceptée : restitution le ${frShortDate(found.ext_end_date)}.`
        : `Prolongation refusée : la carte reste à restituer le ${frShortDate(found.end_date)}.`,
      mailStatus: mail.status,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[cartes/decide-extension] Erreur :', err);
    return res.status(500).json(FAIL);
  } finally {
    client.release();
  }
}
router.post('/manage/reservations/:id/extension/approve', requireApprover, (req, res) => decideExtension(req, res, true));
router.post('/manage/reservations/:id/extension/refuse', requireApprover, (req, res) => decideExtension(req, res, false));

// ---------------------------------------------------------------
// GET /api/cards/manage/history?site=&from=&to= — historique complet (RH / SG)
// Toutes les réservations dont la période touche [from, to] (12 derniers mois et
// réservations à venir par défaut), avec le journal de chaque réservation.
// Les filtres (carte, personne, statut) sont appliqués dans le navigateur.
// ---------------------------------------------------------------
router.get('/manage/history', requireManager, async (req, res) => {
  try {
    const site = parseSite(req.query.site);
    const today = todayParis();
    const from = parseDate(req.query.from) ? req.query.from : addDays(today, -365);
    const to = parseDate(req.query.to) ? req.query.to : addDays(today, rules().maxAheadDays);
    const rows = (await pool.query(
      `SELECT ${RES_COLS()}, c.id AS card_id, c.kind, c.label, c.site, r.created_at, r.returned_at, r.cancelled_at,
              u.first_name, u.last_name, u.email
         FROM card_reservations r JOIN cards c ON c.id = r.card_id JOIN users u ON u.id = r.user_id
        WHERE c.site = $1 AND r.start_date <= $3::date AND GREATEST(r.end_date, COALESCE(r.initial_end_date, r.end_date)) >= $2::date
        ORDER BY r.start_date DESC, r.id DESC
        LIMIT 1000`,
      [site, from, to]
    )).rows;
    const ids = rows.map((r) => r.id);
    const events = ids.length ? (await pool.query(
      `SELECT e.reservation_id, e.at, e.action, e.details, u.first_name, u.last_name
         FROM card_reservation_events e LEFT JOIN users u ON u.id = e.actor_id
        WHERE e.reservation_id = ANY($1::int[])
        ORDER BY e.at, e.id`,
      [ids]
    )).rows : [];
    const byRes = new Map();
    for (const e of events) {
      if (!byRes.has(e.reservation_id)) byRes.set(e.reservation_id, []);
      byRes.get(e.reservation_id).push({
        at: e.at, action: e.action, details: e.details || {},
        actor: e.first_name || e.last_name ? `${e.first_name || ''} ${e.last_name || ''}`.trim() : null,
      });
    }
    return res.json({
      site, from, to, today,
      truncated: rows.length === 1000,
      reservations: rows.map((r) => ({
        ...present(r),
        cardId: r.card_id,
        createdAt: r.created_at,
        returnedAt: r.returned_at,
        cancelledAt: r.cancelled_at,
        borrower: { firstName: r.first_name, lastName: r.last_name, email: r.email },
        events: byRes.get(r.id) || [],
      })),
    });
  } catch (err) {
    console.error('[cartes/history] Erreur :', err);
    return res.status(500).json(FAIL);
  }
});

// POST /api/cards/manage/reminders/run — lance l'envoi des rappels dus maintenant
router.post('/manage/reminders/run', requireManager, async (req, res) => {
  try {
    return res.json({ summary: await runReminders() });
  } catch (err) {
    console.error('[cartes/reminders] Erreur :', err);
    return res.status(500).json(FAIL);
  }
});

module.exports = router;
