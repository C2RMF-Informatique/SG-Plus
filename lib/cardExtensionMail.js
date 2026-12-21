// E-mails des demandes exceptionnelles de prolongation des cartes ICOM / ICOMOS.
//
//  - notifyExtensionRequest : prévient les RH qu'une demande attend leur décision.
//    Destinataire : la boîte MAIL_RH UNIQUEMENT (jamais les comptes individuels) ;
//    pour une carte de Versailles, MAIL_CARTES_VERSAILLES seul s'il est renseigné.
//  - notifyExtensionDecision : informe l'emprunteur de l'acceptation ou du refus.
//  - notifyReservation : informe la boîte MAIL_RH (ou MAIL_CARTES_VERSAILLES pour
//    une carte de Versailles) de chaque réservation confirmée
//    (durée habituelle, sans validation). Simple information, aucune action attendue.
//
// Un échec d'envoi n'empêche jamais l'enregistrement : la demande reste visible
// dans l'écran « Gestion RH / SG » de l'onglet Cartes ICOM.

const { sendEmail, escapeHtml } = require('../utils/mailer');
const { layout, paragraph, panel, keyValues, button, pill, COLORS } = require('../utils/mailLayout');
const { cardRecipients } = require('../config/mail-routing');
const { longDateFr } = require('./workdays');

// Rôles autorisés à accepter / refuser une demande (CARDS_APPROVER_ROLES, séparés par
// des virgules). Par défaut : « rh » et « sg ». En DEV : « rh,superAdmin » pour les tests.
const KNOWN_ROLES = ['agent', 'validator', 'admin', 'superAdmin', 'rh', 'sg'];
const APPROVER_ROLES = (() => {
  const wanted = String(process.env.CARDS_APPROVER_ROLES || 'rh,sg').split(/[;,]/).map((x) => x.trim()).filter(Boolean);
  const known = wanted.filter((role) => KNOWN_ROLES.includes(role));
  if (known.length !== wanted.length) console.warn(`[cartes] CARDS_APPROVER_ROLES : rôle(s) inconnu(s) ignoré(s) : ${wanted.filter((r) => !known.includes(r)).join(', ')}`);
  return known.length ? known : ['rh', 'sg'];
})();

const portalUrl = () => (process.env.PUBLIC_BASE_URL ? `${process.env.PUBLIC_BASE_URL}/` : '');

function portalLine() {
  const portal = portalUrl();
  return {
    blocks: portal ? [panel(`<div style="margin:0 0 12px;line-height:21px;">Tout se passe dans l'onglet « Cartes ICOM » de SG+.</div>` + button(portal, 'Ouvrir SG+'))] : [],
    text: portal ? `\n\nPortail SG+ : ${portal} (onglet « Cartes ICOM »)` : '',
  };
}

function commentHtml(comment) {
  return `<div style="margin:6px 0 0;padding:10px 14px;border-left:3px solid #C9C3B9;background:#FAF9F7;white-space:pre-line;font-style:italic;font-weight:400;color:#4F4944;">${escapeHtml(comment)}</div>`;
}

// `extension` ({ previousEnd }) : prolongation d'un emprunt EN COURS (même carte),
// au lieu d'une nouvelle réservation de plus d'une semaine.
async function notifyExtensionRequest({ reservationId, kind, site, label, startDate, endDate, days, comment, borrower, extension = null }) {
  const to = cardRecipients(site);
  const who = `${borrower.firstName || ''} ${borrower.lastName || ''}`.trim() || borrower.email;
  const p = portalLine();
  const subject = extension
    ? `Cartes ICOM - Prolongation d'un emprunt en cours (${kind}) - ${who}`
    : `Cartes ICOM - Demande de prolongation exceptionnelle (${kind})`;
  const rows = [
    ['Carte', label],
    ...(extension ? [
      ['Emprunt en cours', `du ${longDateFr(startDate)} au ${longDateFr(extension.previousEnd)}`],
      ['Restitution demandée', longDateFr(endDate)],
      ['Durée totale', `${days} jours`],
    ] : [
      ['Période', `du ${longDateFr(startDate)} au ${longDateFr(endDate)}`],
      ['Durée', `${days} jours`],
    ]),
    ['Demandeur', `${who} · ${borrower.email}`],
    ['Commentaire', commentHtml(comment), { html: true }],
  ];
  const html = layout({
    preheader: extension
      ? `${who} demande à garder la ${label} jusqu'au ${longDateFr(endDate)} : décision attendue.`
      : `${who} demande la ${label} pendant ${days} jours : décision attendue.`,
    eyebrow: 'Cartes ICOM · Décision attendue',
    title: extension ? 'Prolongation d\'un emprunt en cours' : 'Demande de prolongation exceptionnelle',
    badges: pill('En attente de validation', { color: '#8A5700', bg: '#FBF0DB' }),
    blocks: [
      paragraph(extension
        ? `<strong>${escapeHtml(who)}</strong> a déjà la carte et demande à la garder plus longtemps, au-delà de la durée habituelle.`
        : `<strong>${escapeHtml(who)}</strong> demande à emprunter une carte au-delà de la durée habituelle.`),
      `<tr><td style="padding:14px 32px 0;">${keyValues(rows)}</td></tr>`,
      paragraph(extension
        ? `La carte reste bloquée pour ${escapeHtml(who)} jusqu'à la date demandée en attendant votre décision. Acceptez ou refusez la prolongation dans <strong>Cartes ICOM › Gestion RH / SG</strong>.`
        : `La carte est bloquée sur cette période en attendant votre décision. Acceptez ou refusez la demande dans <strong>Cartes ICOM › Gestion RH / SG</strong>.`),
      ...p.blocks,
    ],
    footer: `Pour poser une question à ${escapeHtml(who)}, répondez simplement à cet e-mail.`,
  });
  const text =
    (extension
      ? `${who} (${borrower.email}) a la ${label} depuis le ${longDateFr(startDate)} (restitution prévue le ${longDateFr(extension.previousEnd)}) et demande à la garder jusqu'au ${longDateFr(endDate)} (${days} jours au total), au-delà de la durée habituelle.\n\n`
      : `${who} (${borrower.email}) demande à emprunter la ${label} du ${longDateFr(startDate)} au ${longDateFr(endDate)} (${days} jours), au-delà de la durée habituelle.\n\n`) +
    `Commentaire :\n${comment}\n\n` +
    `La carte est bloquée sur cette période en attendant votre décision. Acceptez ou refusez la demande dans l'onglet « Cartes ICOM », section « Gestion RH / SG ».` + p.text;
  const result = await sendEmail({ to, subject, html, text, replyTo: borrower.email, headers: { 'X-SG-Card-Extension': `demande-${reservationId}` } });
  if (!result.ok) console.warn(`[cartes] Demande de prolongation ${reservationId} : e-mail RH non envoyé (${result.status}).`);
  return result;
}

async function notifyExtensionDecision({ reservationId, approved, kind, label, startDate, endDate, note, borrower, extension = null }) {
  const p = portalLine();
  const period = `du ${longDateFr(startDate)} au ${longDateFr(endDate)}`;
  const subject = `Cartes ICOM - Prolongation ${approved ? 'acceptée' : 'refusée'} (${kind})`;
  const body = extension
    ? (approved
      ? `Votre demande de prolongation de la <strong>${escapeHtml(label)}</strong> a été <strong>acceptée</strong> : vous pouvez la garder jusqu'au <strong>${escapeHtml(longDateFr(endDate))}</strong>. ` +
        `Un rappel vous sera envoyé 1 jour ouvré avant la restitution.`
      : `Votre demande de prolongation de la <strong>${escapeHtml(label)}</strong> a été <strong>refusée</strong>. ` +
        `Merci de la restituer comme prévu le <strong>${escapeHtml(longDateFr(extension.previousEnd))}</strong>.`)
    : approved
    ? `Votre demande d'emprunt de la <strong>${escapeHtml(label)}</strong> ${escapeHtml(period)} a été <strong>acceptée</strong>. ` +
      `Un rappel vous sera envoyé 1 jour ouvré avant la restitution.`
    : `Votre demande d'emprunt de la <strong>${escapeHtml(label)}</strong> ${escapeHtml(period)} a été <strong>refusée</strong>. ` +
      `La carte n'est pas réservée : vous pouvez faire une nouvelle réservation dans la durée habituelle.`;
  const html = layout({
    preheader: `Votre demande de prolongation pour la ${label} a été ${approved ? 'acceptée' : 'refusée'}.`,
    eyebrow: 'Cartes ICOM · Décision',
    title: `Prolongation ${approved ? 'acceptée' : 'refusée'}`,
    badges: approved ? pill('Acceptée', { color: COLORS.ok, bg: COLORS.okBg }) : pill('Refusée', { color: '#B3261E', bg: '#FBE9E7' }),
    blocks: [
      paragraph(`Bonjour ${escapeHtml(borrower.firstName || '')},<br><br>${body}`),
      ...(note ? [`<tr><td style="padding:14px 32px 0;">${keyValues([['Commentaire du valideur', commentHtml(note), { html: true }]])}</td></tr>`] : []),
      ...p.blocks,
    ],
    footer: 'Cet e-mail est envoyé automatiquement, merci de ne pas y répondre.',
  });
  const text =
    `Bonjour ${borrower.firstName || ''},\n\n` +
    (extension
      ? (approved
        ? `Votre demande de prolongation de la ${label} a été acceptée : vous pouvez la garder jusqu'au ${longDateFr(endDate)}. Un rappel vous sera envoyé 1 jour ouvré avant la restitution.`
        : `Votre demande de prolongation de la ${label} a été refusée. Merci de la restituer comme prévu le ${longDateFr(extension.previousEnd)}.`)
      : approved
      ? `Votre demande d'emprunt de la ${label} ${period} a été acceptée. Un rappel vous sera envoyé 1 jour ouvré avant la restitution.`
      : `Votre demande d'emprunt de la ${label} ${period} a été refusée. La carte n'est pas réservée : vous pouvez faire une nouvelle réservation dans la durée habituelle.`) +
    (note ? `\n\nCommentaire du valideur :\n${note}` : '') + p.text;
  const result = await sendEmail({ to: borrower.email, subject, html, text, headers: { 'X-SG-Card-Extension': `decision-${reservationId}` } });
  if (!result.ok) console.warn(`[cartes] Décision de prolongation ${reservationId} : e-mail non envoyé à l'emprunteur (${result.status}).`);
  return result;
}

// `extension` ({ previousEnd }) : prolongation dans la durée habituelle d'un emprunt en cours.
async function notifyReservation({ reservationId, kind, site, label, startDate, endDate, comment, borrower, extension = null }) {
  const to = cardRecipients(site);
  const who = `${borrower.firstName || ''} ${borrower.lastName || ''}`.trim() || borrower.email;
  const period = `du ${longDateFr(startDate)} au ${longDateFr(endDate)}`;
  const p = portalLine();
  const subject = extension
    ? `Cartes ICOM - Emprunt prolongé (${kind}) - ${who}`
    : `Cartes ICOM - Nouvelle réservation (${kind}) - ${who}`;
  const rows = [
    ['Carte', label],
    ['Période', period],
    ...(extension ? [['Restitution initiale', longDateFr(extension.previousEnd)]] : []),
    ['Emprunteur', `${who} · ${borrower.email}`],
  ];
  if (comment) rows.push(['Commentaire', commentHtml(comment), { html: true }]);
  const html = layout({
    preheader: extension ? `${who} a prolongé l'emprunt de la ${label} jusqu'au ${longDateFr(endDate)}.` : `${who} a réservé la ${label} ${period}.`,
    eyebrow: 'Cartes ICOM · Information',
    title: extension ? 'Emprunt prolongé' : 'Nouvelle réservation',
    badges: pill('Confirmée', { color: COLORS.ok, bg: COLORS.okBg }),
    blocks: [
      paragraph(extension
        ? `<strong>${escapeHtml(who)}</strong> a prolongé son emprunt, dans la durée habituelle. Aucune action n'est attendue de votre part.`
        : `<strong>${escapeHtml(who)}</strong> a réservé une carte. La réservation est confirmée : aucune action n'est attendue de votre part.`),
      `<tr><td style="padding:14px 32px 0;">${keyValues(rows)}</td></tr>`,
      ...p.blocks,
    ],
    footer: `Pour poser une question à ${escapeHtml(who)}, répondez simplement à cet e-mail.`,
  });
  const text =
    (extension
      ? `${who} (${borrower.email}) a prolongé l'emprunt de la ${label} : ${period} (restitution initiale le ${longDateFr(extension.previousEnd)}). Aucune action n'est attendue de votre part.`
      : `${who} (${borrower.email}) a réservé la ${label} ${period}. La réservation est confirmée : aucune action n'est attendue de votre part.`) +
    (comment ? `\n\nCommentaire :\n${comment}` : '') + p.text;
  const result = await sendEmail({ to, subject, html, text, replyTo: borrower.email, headers: { 'X-SG-Card-Reservation': `reservation-${reservationId}` } });
  if (!result.ok) console.warn(`[cartes] Réservation ${reservationId} : e-mail d'information RH non envoyé (${result.status}).`);
  return result;
}

module.exports = { APPROVER_ROLES, notifyExtensionRequest, notifyExtensionDecision, notifyReservation };
