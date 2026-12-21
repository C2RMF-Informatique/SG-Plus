// Onglet « Cartes ICOM » : tableau de disponibilité (anonyme), réservation,
// « mes réservations » et, pour les RH / SG / superAdmin, la gestion des cartes.
//
// Chargé après app.js : il en réutilise escapeHtml, readApiJson et describeApiError.
// L'API ne renvoie jamais l'identité des autres emprunteurs (voir routes/cards.js).

(function () {
  const DAY_LETTERS = ['D', 'L', 'M', 'M', 'J', 'V', 'S'];
  const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

  const CARD_COL = 190; // largeur de la colonne des noms de cartes (px)
  // Site affiché (Paris / Versailles) : cartes, tableau, réservations et gestion séparés.
  // Le dernier site choisi est retenu sur ce navigateur.
  const SITE_NAMES = { paris: 'Paris', versailles: 'Versailles' };
  const SITE_KEY = 'sgplus.cartes.site';
  function savedSite() {
    try { const v = localStorage.getItem(SITE_KEY); return SITE_NAMES[v] ? v : 'paris'; } catch (e) { return 'paris'; }
  }
  const state = { from: null, board: null, mine: [], manage: null, loaded: false, weeks: 0, site: savedSite() };
  const siteQuery = () => `site=${encodeURIComponent(state.site)}`;

  // Sélecteur Paris / Versailles en haut de l'onglet
  // Sélecteur Paris / Versailles : une pastille rouge glisse sous le site choisi.
  // Tant qu'elle n'a pas pu être mesurée (onglet masqué), le bouton actif garde son propre fond.
  function placeSiteThumb(animate) {
    const sw = document.getElementById('cartes-site-switch');
    const thumb = sw && sw.querySelector('.cartes-site-thumb');
    const active = sw && sw.querySelector('[data-site].active');
    if (!thumb || !active || active.offsetWidth === 0) return;
    if (!animate || !sw.classList.contains('has-thumb')) thumb.style.transition = 'none';
    thumb.style.width = active.offsetWidth + 'px';
    thumb.style.transform = `translateX(${active.offsetLeft}px)`;
    sw.classList.add('has-thumb');
    if (thumb.style.transition === 'none') { void thumb.offsetWidth; thumb.style.transition = ''; }
  }
  function renderSiteSwitch(animate) {
    document.querySelectorAll('#cartes-site-switch [data-site]').forEach((btn) => {
      const on = btn.dataset.site === state.site;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('.cartes-site-name').forEach((el) => { el.textContent = SITE_NAMES[state.site]; });
    placeSiteThumb(animate);
  }
  window.addEventListener('resize', () => placeSiteThumb(false));
  async function setSite(site) {
    if (!SITE_NAMES[site] || site === state.site) return;
    state.site = site;
    try { localStorage.setItem(SITE_KEY, site); } catch (e) { /* navigation privée : sans mémorisation */ }
    // Nouvelle vue : on repart d'aujourd'hui, sans sélection ni message de l'autre site
    state.from = null; state.board = null; state.manage = null; state.renaming = null; state.extending = null; state.history = null; state.pages = { res: 1, hist: 1 }; state.pickedCard = '';
    ['cartes-start', 'cartes-end', 'cartes-comment'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
    say('cartes-msg', ''); say('cartes-manage-msg', '');
    renderSiteSwitch(true);
    // Le contenu s'estompe pendant le chargement de l'autre site, puis réapparaît en fondu
    const blocks = ['cartes-layout-main', 'cartes-manage'].map((id) => document.getElementById(id)).filter(Boolean);
    blocks.forEach((el) => el.classList.add('is-switching'));
    try {
      await refresh();
    } finally {
      blocks.forEach((el) => el.classList.remove('is-switching'));
    }
  }

  // ------------------------------------------------------------ dates (AAAA-MM-JJ, sans fuseau)
  const toDate = (s) => new Date(s + 'T12:00:00Z');
  const fmtDate = (d) => d.toISOString().slice(0, 10);
  const addDays = (s, n) => fmtDate(new Date(toDate(s).getTime() + n * 86400000));
  const diffDays = (a, b) => Math.round((toDate(b).getTime() - toDate(a).getTime()) / 86400000);
  const dayNum = (s) => Number(s.slice(8, 10));
  const frShort = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}`;
  const frLong = (s) => new Intl.DateTimeFormat('fr-FR', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(toDate(s));
  const frMid = (s) => new Intl.DateTimeFormat('fr-FR', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(toDate(s));
  const esc = (v) => (typeof escapeHtml === 'function' ? escapeHtml(v) : String(v));

  async function api(path, options) {
    const response = await fetch('/api/cards' + path, options);
    const data = await readApiJson(response);
    return { ok: response.ok, status: response.status, data };
  }
  const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

  function say(id, message, isError) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = message || '';
    el.classList.toggle('is-error', !!isError);
    el.classList.toggle('is-ok', !isError && !!message);
    // relance le fondu d'apparition même si le même message revient
    if (message) { el.style.animation = 'none'; void el.offsetWidth; el.style.animation = ''; }
  }

  // ------------------------------------------------------------ tableau
  function cellState(card, day, today) {
    if (!day.working) return { cls: 'is-closed', label: 'fermé' + (day.closedReason ? ` (${day.closedReason.toLowerCase()})` : '') };
    const busy = (card.busy || []).find((b) => b.start <= day.date && b.end >= day.date);
    if (busy && busy.pending) return { cls: 'is-pending', label: busy.mine ? 'ma demande, en attente de validation RH' : 'en attente de validation RH' };
    if (busy && busy.mine && busy.extensionPending && day.date > busy.plannedEnd) return { cls: 'is-pending', label: 'ma prolongation, en attente de validation' };
    if (busy && busy.mine && busy.overdue && day.date > busy.plannedEnd) return { cls: 'is-mine is-late', label: 'ma réservation, restitution en retard' };
    if (busy && busy.mine && busy.waitingReturn) return { cls: 'is-mine is-late', label: "ma réservation — la carte n'a pas encore été restituée par la personne précédente" };
    if (busy) return busy.mine ? { cls: 'is-mine', label: 'ma réservation' } : { cls: 'is-busy', label: 'indisponible' };
    if (day.date < today) return { cls: 'is-past', label: 'passé' };
    return { cls: 'is-free', label: 'disponible' };
  }

  function renderBoard() {
    const host = document.getElementById('cartes-board');
    const b = state.board;
    if (!host || !b) return;

    if (b.cards.length === 0) {
      host.innerHTML = `<div class="admin-empty-state">Aucune carte n'est encore configurée pour le site de ${esc(SITE_NAMES[state.site])}.${b.canManage ? ' Ajoutez-les dans « Gestion RH / SG » ci-dessous.' : ' Les RH ou le SG peuvent les ajouter.'}</div>`;
      return;
    }

    // en-têtes : une ligne par semaine, puis une ligne de jours
    const weeks = [];
    for (let i = 0; i < b.days.length; i += 7) weeks.push(b.days.slice(i, i + 7));
    const head1 = weeks.map((w) => `<th colspan="${w.length}" class="cb-week" scope="colgroup">Semaine du ${esc(frShort(w[0].date))}</th>`).join('');
    const head2 = b.days.map((d) => {
      const isToday = d.date === b.today;
      return `<th scope="col" class="cb-day${d.working ? '' : ' is-closed'}${isToday ? ' is-today' : ''}" title="${esc(frLong(d.date))}${d.closedReason ? ' — ' + esc(d.closedReason) : ''}"><span class="cb-dow">${DAY_LETTERS[toDate(d.date).getUTCDay()]}</span><span class="cb-dom">${dayNum(d.date)}</span></th>`;
    }).join('');

    const rows = b.cards.map((card) => {
      const cellList = [];
      for (let i = 0; i < b.days.length; i++) {
        const d = b.days[i];

        // Gestionnaire (RH / SG) : une réservation est un seul bloc, au nom de l'emprunteur
        // (week-ends compris : la carte reste empruntée). L'API ne renvoie ce nom qu'à eux.
        const held = b.canManage ? (card.busy || []).find((x) => x.start <= d.date && x.end >= d.date) : null;
        if (held && held.borrower) {
          let j = i;
          while (j + 1 < b.days.length && b.days[j + 1].date <= held.end) j++;
          const who = `${held.borrower.firstName} ${held.borrower.lastName}`.trim();
          const notes = [];
          if (held.pending) notes.push('en attente de validation RH');
          if (held.extensionPending) notes.push(`prolongation demandée jusqu'au ${frShort(held.extensionPending)}, en attente de validation`);
          if (held.overdue) notes.push(`restitution prévue le ${frShort(held.plannedEnd)} : en retard`);
          if (held.waitingReturn) notes.push("la carte n'a pas encore été restituée par l'emprunteur précédent");
          if (held.returned) notes.push(`restituée le ${frShort(held.end)}${held.end > held.plannedEnd ? ` (prévue le ${frShort(held.plannedEnd)})` : ''}`);
          const title = `${card.label} : ${who} (${held.borrower.email}), du ${frShort(held.start)} au ${frShort(held.returned ? held.end : held.plannedEnd || held.end)}${notes.length ? ' — ' + notes.join(' — ') : ''}`;
          const cls = held.returned ? 'is-returned' : held.pending || held.extensionPending ? 'is-pending' : held.overdue || held.waitingReturn ? 'is-late' : held.mine ? 'is-mine' : 'is-busy';
          cellList.push(`<td class="cb-cell cb-span ${cls}" colspan="${j - i + 1}" title="${esc(title)}" aria-label="${esc(title)}"><span class="cb-name">${esc(who)}${held.overdue ? ' · en retard' : held.waitingReturn ? ' · carte non revenue' : held.extensionPending ? ' · prolongation ?' : ''}</span></td>`);
          i = j;
          continue;
        }

        const st = cellState(card, d, b.today);
        const isToday = d.date === b.today ? ' is-today' : '';
        const title = `${card.label}, ${frLong(d.date)} : ${st.label}`;
        if (st.cls === 'is-free') {
          cellList.push(`<td class="cb-cell is-free${isToday}" data-date="${esc(d.date)}"><button type="button" class="cb-btn" title="${esc(title)}" aria-label="${esc(title)}" data-onclick="cartesPick('${esc(card.kind)}', '${esc(d.date)}', this)"></button></td>`);
        } else {
          cellList.push(`<td class="cb-cell ${st.cls}${isToday}" title="${esc(title)}" aria-label="${esc(title)}"></td>`);
        }
      }
      const cells = cellList.join('');
      const off = card.active ? '' : ' <span class="cb-off">(désactivée)</span>';
      return `<tr data-kind="${esc(card.kind)}" data-card="${esc(card.label)}"><th scope="row" class="cb-card"><span class="cb-kind">${esc(card.kind)}</span> ${esc(card.label)}${off}</th>${cells}</tr>`;
    }).join('');

    const slide = state.boardSlide;
    state.boardSlide = null;
    host.innerHTML = `<table class="cartes-board${slide ? ' is-slide-' + slide : ''}" style="min-width:${CARD_COL + b.days.length * 26}px">
      <thead><tr><th class="cb-corner" rowspan="2" scope="col">Carte</th>${head1}</tr><tr>${head2}</tr></thead>
      <tbody>${rows}</tbody></table>`;
    applySelection();
  }

  // Met en évidence sur le tableau le jour de retrait, le jour de restitution et la période entre les deux
  function applySelection() {
    const host = document.getElementById('cartes-board');
    const kindSel = document.getElementById('cartes-kind');
    if (!host || !kindSel) return;
    const start = document.getElementById('cartes-start').value;
    const end = document.getElementById('cartes-end').value;
    host.querySelectorAll('.is-sel-start, .is-sel-end, .is-sel-range').forEach((el) => el.classList.remove('is-sel-start', 'is-sel-end', 'is-sel-range'));
    if (!start) return;
    host.querySelectorAll('tr[data-kind]').forEach((tr) => {
      if (tr.dataset.kind !== kindSel.value) return;
      // la carte précise cliquée si on la connaît, sinon toutes les cartes du type choisi
      if (state.pickedCard && state.pickedKind === kindSel.value && tr.dataset.card !== state.pickedCard) return;
      tr.querySelectorAll('td[data-date]').forEach((td) => {
        const d = td.dataset.date;
        if (d === start) td.classList.add('is-sel-start');
        else if (end && d === end) td.classList.add('is-sel-end');
        else if (end && d > start && d < end) td.classList.add('is-sel-range');
      });
    });
  }

  // Nombre de semaines affichées : autant que la largeur le permet (colonnes d'au moins ~34 px), de 4 à 8.
  function autoWeeks() {
    const host = document.getElementById('cartes-board');
    const width = host ? host.clientWidth : 0;
    if (!width) return 4;
    return Math.max(4, Math.min(8, Math.floor((width - CARD_COL) / 34 / 7)));
  }

  async function loadBoard() {
    const weeks = autoWeeks();
    const { ok, data } = await api('/board' + (state.from ? `?from=${state.from}&weeks=${weeks}&` : `?weeks=${weeks}&`) + siteQuery());
    if (!ok) {
      const host = document.getElementById('cartes-board');
      if (host) host.innerHTML = '<div class="admin-empty-state">Impossible de charger le tableau.</div>';
      return;
    }
    state.board = data;
    state.from = data.from;
    state.weeks = data.days.length / 7;

    const rules = document.getElementById('cartes-rules');
    if (rules) {
      rules.textContent = `Une carte se réserve pour ${data.rules.maxDays === 7 ? 'une semaine' : data.rules.maxDays + ' jours'} au plus. Exceptionnellement, une durée plus longue (${data.rules.maxDaysExceptional / 7} semaines maximum) peut être demandée en la justifiant dans le commentaire, sous réserve de validation par les RH ou le SG. Une seule carte à la fois : ICOM ou ICOMOS, pas les deux en même temps. Retrait et restitution un jour ouvré ; un rappel vous est envoyé 1 jour ouvré avant la restitution.`;
    }

    // types de carte proposés (liste fournie par le serveur)
    const kindSel = document.getElementById('cartes-kind');
    if (kindSel && kindSel.options.length === 0) {
      kindSel.innerHTML = data.kinds.map((k) => `<option value="${esc(k)}">${esc(k)}</option>`).join('');
    }
    // Légende et note : un gestionnaire voit les noms, les autres seulement « indisponible »
    const legendBusy = document.getElementById('cartes-legend-busy');
    const note = document.getElementById('cartes-board-note');
    if (legendBusy) legendBusy.textContent = data.canManage ? 'Réservée (nom de l\'emprunteur)' : 'Indisponible';
    if (note) {
      note.textContent = data.canManage
        ? 'En tant que RH / SG, vous voyez qui a emprunté chaque carte (survolez un bloc pour l\'e-mail et les dates). Les autres agents voient seulement « indisponible ». Cliquez sur un jour disponible pour choisir des dates.'
        : 'Le tableau est anonyme : une carte réservée apparaît simplement comme indisponible. Cliquez sur un jour disponible pour choisir vos dates.';
    }
    renderBoard();
    const manage = document.getElementById('cartes-manage');
    if (manage) manage.style.display = data.canManage ? 'block' : 'none';
    const goto = document.getElementById('cartes-goto');
    if (goto) {
      goto.style.display = data.canManage ? '' : 'none';
      const input = goto.querySelector('input');
      if (input && document.activeElement !== input) input.value = data.from;
    }
    const legendReturned = document.getElementById('cartes-legend-returned');
    if (legendReturned) legendReturned.style.display = data.canManage ? '' : 'none';
  }

  // ------------------------------------------------------------ mes réservations
  const REASON_TEXT = { vacances: 'départ en vacances', deplacement: 'déplacement' };
  const STATUS_TEXT = { active: 'En cours', pending: 'En attente RH', returned: 'Restituée', cancelled: 'Annulée', refused: 'Refusée' };
  const STATUS_BADGE = { active: 'status-active', pending: 'status-pending', refused: 'status-expired' };
  const isHolding = (status) => status === 'active' || status === 'pending';
  const commentBlock = (label, text) => (text ? `<div class="cartes-res-comment"><span class="cartes-res-comment-label">${esc(label)} :</span> ${esc(text)}</div>` : '');
  const period = (r) => {
    const days = diffDays(r.startDate, r.endDate);
    return `Du ${frMid(r.startDate)} au ${frMid(r.endDate)} (${days} jour${days > 1 ? 's' : ''})`;
  };

  // Une réservation de « Mes réservations » (en cours ou historique)
  const extPending = (r) => !!(r.extension && r.extension.status === 'pending');
  const statusBadge = (r) => (r.overdue
    ? '<span class="admin-badge status-expired">En retard</span>'
    : `<span class="admin-badge ${STATUS_BADGE[r.status] || 'status-disabled'}">${esc(STATUS_TEXT[r.status] || r.status)}</span>`)
    + (extPending(r) ? ' <span class="admin-badge status-pending">Prolongation en attente</span>' : '');

  function mineItem(r) {
    const buttons = [];
    if (r.canCancel) buttons.push(`<button type="button" class="admin-delete-btn" data-onclick="cartesCancel(${Number(r.id)})">${r.status === 'pending' ? 'Annuler la demande' : 'Annuler'}</button>`);
    else if (r.canReturn) buttons.push(`<button type="button" class="admin-save-btn" data-onclick="cartesReturn(${Number(r.id)})">Restituer la carte</button>`);
    if (r.canExtend && state.extending !== r.id) buttons.push(`<button type="button" class="admin-save-btn" data-onclick="cartesExtendOpen(${Number(r.id)})">Prolonger</button>`);
    if (extPending(r)) buttons.push(`<button type="button" class="admin-delete-btn" data-onclick="cartesExtendWithdraw(${Number(r.id)})">Retirer la prolongation</button>`);
    const actions = buttons.join('');
    const extra = r.needsApproval ? 'Prolongation exceptionnelle' : r.extended ? (REASON_TEXT[r.reason] || 'Durée prolongée') : '';
    const notes = [];
    if (r.initialEndDate && r.initialEndDate !== r.endDate) notes.push(`Restitution initialement prévue le ${frMid(r.initialEndDate)}`);
    if (r.overdue) notes.push(`Restitution prévue le ${frMid(r.endDate)} : merci de restituer la carte ou de demander une prolongation`);
    else if (r.status === 'active' && !extPending(r)) notes.push(`Rappel le ${frMid(r.reminderDate)}`);
    if (extPending(r)) notes.push(`Prolongation demandée jusqu'au ${frMid(r.extension.endDate)} : la carte reste bloquée pour vous en attendant la décision des RH ou du SG`);
    if (r.status === 'pending') notes.push('Carte bloquée pour vous en attendant la décision des RH ou du SG');
    if (r.waitingReturn) notes.push(`Attention : la ${r.cardLabel} n'a pas encore été restituée par la personne précédente (prévue le ${frMid(r.waitingReturn.plannedEnd)}). Les RH ou le SG vous recontacteront si elle n'est pas revenue à temps.`);
    const ext = r.extension;
    return `<article class="cartes-res${isHolding(r.status) ? '' : ' is-closed'}${r.overdue ? ' is-late' : ''}">
      <div class="cartes-res-main">
        <div class="cartes-res-title">${esc(r.cardLabel)} ${statusBadge(r)}</div>
        <div class="cartes-res-meta">${esc(period(r))}</div>
        ${extra || notes.length ? `<div class="cartes-res-meta">${esc([extra, ...notes].filter(Boolean).join(' · '))}</div>` : ''}
        ${commentBlock('Votre commentaire', r.comment)}
        ${commentBlock('Réponse du valideur', r.decisionNote)}
        ${ext && ext.status !== 'cancelled' ? commentBlock('Votre demande de prolongation', ext.comment) : ''}
        ${ext && ext.status === 'refused' ? commentBlock('Prolongation refusée', ext.decisionNote || 'sans commentaire') : ''}
        ${ext && ext.status === 'approved' ? commentBlock('Prolongation acceptée', ext.decisionNote) : ''}
        ${state.extending === r.id ? extendForm(r) : ''}
      </div>
      ${actions ? `<div class="cartes-res-actions">${actions}</div>` : ''}
    </article>`;
  }

  // Formulaire intégré « Prolonger » : nouvelle date de restitution (+ justification au-delà d'une semaine)
  function extendForm(r) {
    const minDate = addDays(r.endDate > (state.board ? state.board.today : r.endDate) ? r.endDate : state.board.today, 1);
    return `<form class="cartes-extend" data-res-id="${Number(r.id)}">
      <div class="cartes-extend-row">
        <label class="wz-field-label" for="cartes-extend-end">Nouvelle date de restitution</label>
        <input type="date" id="cartes-extend-end" class="wz-input" min="${esc(minDate)}" required />
      </div>
      <p class="cartes-hint" id="cartes-extend-hint" role="status"></p>
      <div class="cartes-extend-row" id="cartes-extend-comment-row" style="display:none;">
        <label class="wz-field-label" for="cartes-extend-comment">Justification <span class="req">*</span></label>
        <textarea id="cartes-extend-comment" class="wz-input cartes-comment" rows="3" maxlength="1000" placeholder="Pourquoi garder la carte plus longtemps ?"></textarea>
      </div>
      <div class="cartes-extend-actions">
        <button type="submit" class="admin-submit-btn" id="cartes-extend-submit">Prolonger</button>
        <button type="button" class="admin-save-btn" data-onclick="cartesExtendClose()">Annuler</button>
      </div>
      <div class="cartes-rename-error" id="cartes-extend-error" role="alert"></div>
    </form>`;
  }

  // En cours / à venir en premier ; le reste (annulées, restituées, refusées) dans l'historique replié
  function renderMine() {
    const host = document.getElementById('cartes-mine');
    if (!host) return;
    const ofSite = state.mine.filter((r) => (r.site || 'paris') === state.site);
    const current = ofSite.filter((r) => isHolding(r.status));
    const past = ofSite.filter((r) => !isHolding(r.status));
    host.innerHTML = current.length
      ? `<div class="cartes-res-list">${current.map(mineItem).join('')}</div>`
      : `<div class="cartes-empty">Aucune réservation en cours à ${esc(SITE_NAMES[state.site])}.</div>`;
    const history = document.getElementById('cartes-history');
    const list = document.getElementById('cartes-history-list');
    const count = document.getElementById('cartes-history-count');
    if (history && list) {
      history.style.display = past.length ? 'block' : 'none';
      list.innerHTML = `<div class="cartes-res-list">${past.map(mineItem).join('')}</div>`;
      if (count) count.textContent = past.length;
    }
    bindExtendForm(host);
  }

  function extendOpen(id) { state.extending = Number(id); renderMine(); }
  function extendClose() { state.extending = null; renderMine(); }

  function bindExtendForm(host) {
    const form = host.querySelector('.cartes-extend');
    if (!form) return;
    const r = state.mine.find((x) => x.id === Number(form.dataset.resId));
    const end = form.querySelector('#cartes-extend-end');
    const comment = form.querySelector('#cartes-extend-comment');
    const hint = form.querySelector('#cartes-extend-hint');
    const row = form.querySelector('#cartes-extend-comment-row');
    const submit = form.querySelector('#cartes-extend-submit');
    const rules = state.board && state.board.rules;
    const update = () => {
      hint.textContent = '';
      hint.classList.remove('is-error');
      row.style.display = 'none';
      submit.textContent = 'Prolonger';
      if (!end.value || !r || !rules) return;
      const days = diffDays(r.startDate, end.value);
      if (end.value <= r.endDate) { hint.textContent = `Choisissez une date après le ${frShort(r.endDate)}.`; hint.classList.add('is-error'); return; }
      if (days > rules.maxDaysExceptional) { hint.textContent = `Même à titre exceptionnel, l'emprunt ne peut pas dépasser ${rules.maxDaysExceptional / 7} semaines au total.`; hint.classList.add('is-error'); return; }
      if (days > rules.maxDays) {
        hint.textContent = `${days} jours d'emprunt au total : au-delà d'une semaine, la prolongation est soumise à la validation des RH ou du SG. La carte reste bloquée pour vous en attendant.`;
        row.style.display = '';
        submit.textContent = 'Envoyer la demande';
      } else {
        hint.textContent = `${days} jour${days > 1 ? 's' : ''} d'emprunt au total : prolongation immédiate.`;
      }
    };
    end.addEventListener('change', update);
    end.addEventListener('input', update);
    form.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); extendClose(); } });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const error = form.querySelector('#cartes-extend-error');
      error.textContent = '';
      form.querySelectorAll('button, input, textarea').forEach((el) => { el.disabled = true; });
      const { ok, data } = await post(`/reservations/${Number(form.dataset.resId)}/extend`, { endDate: end.value, comment: comment.value.trim() });
      form.querySelectorAll('button, input, textarea').forEach((el) => { el.disabled = false; });
      if (!ok) { error.textContent = data.error || 'Prolongation impossible.'; return; }
      state.extending = null;
      say('cartes-msg', data.message);
      await refresh();
    });
    end.focus();
  }

  async function extendWithdraw(id) {
    const { ok, data } = await post(`/reservations/${Number(id)}/extend/cancel`);
    if (!ok) { say('cartes-msg', data.error || 'Action impossible.', true); return; }
    say('cartes-msg', data.message);
    await refresh();
  }

  async function loadMine() {
    const { ok, data } = await api('/mine');
    state.mine = ok && Array.isArray(data.reservations) ? data.reservations : [];
    renderMine();
  }

  // ------------------------------------------------------------ formulaire de réservation
  function formValues() {
    return {
      kind: document.getElementById('cartes-kind').value,
      startDate: document.getElementById('cartes-start').value,
      endDate: document.getElementById('cartes-end').value,
      comment: document.getElementById('cartes-comment').value.trim(),
    };
  }

  // Aide à la saisie : au-delà d'une semaine, demande exceptionnelle (commentaire
  // obligatoire, validation RH). Le serveur contrôle tout.
  function updateForm() {
    applySelection();
    const rules = state.board && state.board.rules;
    const { startDate, endDate, comment } = formValues();
    const hint = document.getElementById('cartes-duration');
    const commentReq = document.getElementById('cartes-comment-req');
    const submit = document.getElementById('cartes-submit');
    if (!rules || !hint) return;
    hint.textContent = '';
    hint.classList.remove('is-error');
    let exceptional = false;
    if (startDate && endDate) {
      const days = diffDays(startDate, endDate);
      const span = `${days} jour${days > 1 ? 's' : ''} entre le retrait et la restitution`;
      if (days < 0) { hint.textContent = 'La restitution doit être après le retrait.'; hint.classList.add('is-error'); }
      else if (days > rules.maxDaysExceptional) {
        hint.textContent = `Même à titre exceptionnel, la durée ne peut pas dépasser ${rules.maxDaysExceptional / 7} semaines.`;
        hint.classList.add('is-error');
      } else if (days > rules.maxDays) {
        exceptional = true;
        hint.textContent = `${span} : durée exceptionnelle. Justifiez la demande dans le commentaire ; elle sera soumise à la validation des RH ou du SG.`;
        if (!comment) hint.classList.add('is-error');
      } else {
        hint.textContent = span + '.';
      }
    }
    if (commentReq) commentReq.style.display = exceptional ? 'inline' : 'none';
    if (submit) submit.textContent = exceptional ? 'Envoyer la demande aux RH' : 'Réserver';
  }

  // Clic sur un jour libre du tableau : 1er clic = retrait, 2e clic = restitution
  function pick(kind, date, srcEl) {
    const tr = srcEl && srcEl.closest ? srcEl.closest('tr') : null;
    state.pickedCard = tr ? tr.dataset.card : '';
    state.pickedKind = kind;
    const kindSel = document.getElementById('cartes-kind');
    const start = document.getElementById('cartes-start');
    const end = document.getElementById('cartes-end');
    if (kindSel.value !== kind) { kindSel.value = kind; start.value = ''; end.value = ''; }
    if (!start.value || (start.value && end.value) || date < start.value) { start.value = date; end.value = ''; }
    else end.value = date;
    say('cartes-msg', '');
    updateForm();
    (end.value ? document.getElementById('cartes-submit') : end).focus({ preventScroll: true });
  }

  async function reserve() {
    const v = formValues();
    if (!v.startDate || !v.endDate) { say('cartes-msg', 'Choisissez la date de retrait et la date de restitution.', true); return; }
    const btn = document.getElementById('cartes-submit');
    btn.disabled = true;
    say('cartes-msg', 'Réservation en cours…');
    try {
      const { ok, data } = await post('/reservations', { site: state.site, kind: v.kind, startDate: v.startDate, endDate: v.endDate, comment: v.comment || null });
      if (!ok) { say('cartes-msg', data.error || 'Réservation impossible.', true); return; }
      const r = data.reservation;
      say('cartes-msg', r.status === 'pending'
        ? `Demande envoyée aux RH : ${r.cardLabel}, du ${frShort(r.startDate)} au ${frShort(r.endDate)}. La carte vous est réservée en attendant leur décision, qui vous sera envoyée par e-mail.`
        : `Réservé : ${r.cardLabel}, du ${frShort(r.startDate)} au ${frShort(r.endDate)}. Un rappel vous sera envoyé le ${frShort(r.reminderDate)}.`);
      document.getElementById('cartes-start').value = '';
      document.getElementById('cartes-end').value = '';
      document.getElementById('cartes-comment').value = '';
      updateForm();
      await refresh();
    } catch (err) {
      say('cartes-msg', describeApiError(err, 'Réservation impossible.'), true);
    } finally {
      btn.disabled = false;
    }
  }

  async function closeReservation(kind, id) {
    const r = state.mine.find((x) => x.id === Number(id));
    const question = kind === 'cancel'
      ? (r && r.status === 'pending' ? 'Annuler cette demande de prolongation ?' : 'Annuler cette réservation ?')
      : 'Confirmer la restitution de la carte ?';
    if (!window.confirm(question)) return;
    const { ok, data } = await post(`/reservations/${Number(id)}/${kind}`);
    if (!ok) { window.alert(data.error || 'Action impossible.'); return; }
    await refresh();
  }

  // ------------------------------------------------------------ gestion RH / SG
  function renderManage() {
    const m = state.manage;
    const cardsHost = document.getElementById('cartes-manage-cards');
    const resHost = document.getElementById('cartes-manage-reservations');
    if (!m || !cardsHost || !resHost) return;

    const newKind = document.getElementById('cartes-new-kind');
    if (newKind && newKind.options.length === 0 && state.board) newKind.innerHTML = state.board.kinds.map((k) => `<option value="${esc(k)}">${esc(k)}</option>`).join('');

    cardsHost.innerHTML = m.cards.length === 0
      ? '<div class="cartes-empty">Aucune carte. Ajoutez la première ci-dessous.</div>'
      : `<div class="cartes-mcard-list">${m.cards.map((c) => (state.renaming === c.id ? `<div class="cartes-mcard is-editing">
          <form class="cartes-rename" data-card-id="${Number(c.id)}">
            ${c.reservationCount === 0
              ? `<select class="wz-input cartes-rename-kind" aria-label="Type de la carte">${(state.board ? state.board.kinds : ['ICOM', 'ICOMOS']).map((k) => `<option value="${esc(k)}"${k === c.kind ? ' selected' : ''}>${esc(k)}</option>`).join('')}</select>`
              : `<span class="cartes-kind-tag" title="Carte déjà réservée : le type ne peut plus être changé">${esc(c.kind)}</span>`}
            <input type="text" id="cartes-rename-input" class="wz-input" maxlength="60" value="${esc(c.label)}" aria-label="Nouveau nom de la carte ${esc(c.kind)} ${esc(c.label)}" />
            <button type="submit" class="admin-submit-btn">Enregistrer</button>
            <button type="button" class="admin-save-btn" data-onclick="cartesRenameCancel()">Annuler</button>
            <div class="cartes-rename-error" id="cartes-rename-error" role="alert"></div>
          </form>
        </div>` : `<div class="cartes-mcard${c.active ? '' : ' is-off'}">
          <div class="cartes-mcard-name"><span class="cartes-kind-tag">${esc(c.kind)}</span>${esc(c.label)} <span class="admin-badge ${c.active ? 'status-active' : 'status-disabled'}">${c.active ? 'Active' : 'Désactivée'}</span></div>
          <div class="cartes-mcard-actions">
            <button type="button" class="admin-save-btn" data-onclick="cartesRenameCard(${Number(c.id)})">Renommer</button>
            <button type="button" class="admin-save-btn" data-onclick="cartesToggleCard(${Number(c.id)}, ${c.active ? 'false' : 'true'})">${c.active ? 'Désactiver' : 'Réactiver'}</button>
            ${c.reservationCount === 0 ? `<button type="button" class="admin-delete-btn" data-onclick="cartesDeleteCard(${Number(c.id)})">Supprimer</button>` : ''}
          </div>
        </div>`)).join('')}</div>
        <p class="wz-hint cartes-cards-hint">« Supprimer » n'apparaît que sur une carte jamais réservée. Une carte déjà réservée se désactive (perdue, en réparation…) : son historique est conservé. Le type (ICOM / ICOMOS) se modifie dans « Renommer » tant que la carte n'a jamais été réservée.</p>`;
    bindRenameForm(cardsHost);

    // À valider : nouvelles demandes de plus d'une semaine ET prolongations d'emprunts en cours
    const pending = m.reservations.filter((r) => r.status === 'pending' || extPending(r));
    const confirmed = m.reservations.filter((r) => r.status !== 'pending');
    const pendingHost = document.getElementById('cartes-manage-pending');
    const setCount = (id, n) => { const el = document.getElementById(id); if (el) el.textContent = n ? String(n) : ''; };
    setCount('cartes-manage-pending-count', pending.length);
    setCount('cartes-manage-res-count', confirmed.length);
    const pendingBlock = document.getElementById('cartes-manage-pending-block');
    if (pendingBlock) pendingBlock.classList.toggle('has-items', pending.length > 0);
    if (pendingHost) {
      pendingHost.innerHTML = pending.length === 0
        ? '<div class="cartes-empty">Aucune demande en attente.</div>'
        : `<div class="cartes-res-list">${pending.map((r) => {
          const who = `${r.borrower.firstName} ${r.borrower.lastName}`.trim();
          const isExt = r.status !== 'pending';
          const total = isExt ? diffDays(r.startDate, r.extension.endDate) : diffDays(r.startDate, r.endDate);
          const actions = m.canApprove
            ? `<div class="cartes-decide" data-res-id="${Number(r.id)}" data-type="${isExt ? 'extension' : 'reservation'}">
                <textarea class="wz-input cartes-decide-note" rows="2" maxlength="1000" placeholder="Commentaire pour l'agent (facultatif)" aria-label="Commentaire pour ${esc(who)}"></textarea>
                <div class="cartes-decide-actions">
                  <button type="button" class="admin-submit-btn" data-onclick="cartesDecideInline(this, true)">Accepter</button>
                  <button type="button" class="admin-delete-btn" data-onclick="cartesDecideInline(this, false)">Refuser</button>
                </div>
              </div>`
            : '<span class="cartes-res-meta">Décision réservée aux RH et au SG</span>';
          const what = isExt
            ? `<div class="cartes-res-meta"><strong>Prolongation d'un emprunt en cours</strong> · ${esc(r.cardLabel)}</div>
               <div class="cartes-res-meta">Emprunt du ${esc(frMid(r.startDate))} au ${esc(frMid(r.endDate))}${r.overdue ? ' (en retard)' : ''} → restitution demandée le <strong>${esc(frMid(r.extension.endDate))}</strong> · ${total} jours au total</div>`
            : `<div class="cartes-res-meta"><strong>Nouvelle réservation de plus d'une semaine</strong> · ${esc(r.cardLabel)}</div>
               <div class="cartes-res-meta">${esc(period(r))}</div>`;
          return `<article class="cartes-res cartes-res-decide">
            <div class="cartes-res-main">
              <div class="cartes-res-title">${esc(who)} <span class="admin-badge status-pending">En attente</span></div>
              <div class="cartes-res-meta">${esc(r.borrower.email)}</div>
              ${what}
              ${commentBlock('Justification', isExt ? r.extension.comment : r.comment)}
              ${actions}
            </div>
          </article>`;
        }).join('')}</div>`;
    }

    const resPage = paginate('res', confirmed, RES_PAGE_SIZE);
    const resAnimate = state.resAnimate;
    state.resAnimate = false;
    resHost.innerHTML = confirmed.length === 0
      ? '<div class="cartes-empty">Aucune réservation en cours.</div>'
      : `<div class="cartes-res-list${resAnimate ? ' is-entering' : ''}">${resPage.items.map((r) => {
          const who = `${r.borrower.firstName} ${r.borrower.lastName}`.trim();
          const rem = r.overdue ? '' : extPending(r) ? 'Rappel suspendu (prolongation en attente)' : r.reminderSentAt ? 'Rappel envoyé' : `Rappel prévu le ${frShort(r.reminderDate)}${r.reminderStatus && r.reminderStatus !== 'sent' ? ` (${r.reminderStatus === 'smtp_disabled' ? 'messagerie non configurée' : r.reminderStatus})` : ''}`;
          const extra = [];
          if (r.needsApproval) extra.push('Durée exceptionnelle validée');
          if (r.initialEndDate && r.initialEndDate !== r.endDate) extra.push(`Prolongé (restitution initiale le ${frShort(r.initialEndDate)})`);
          if (r.overdue) extra.push(`Restitution prévue le ${frShort(r.endDate)} : ${diffDays(r.endDate, state.board.today)} jour(s) de retard`);
          const w = r.waitingReturn;
          const waiting = w ? `<div class="cartes-res-warn">La ${esc(r.cardLabel)} n'a pas encore été restituée par ${esc(`${w.firstName || ''} ${w.lastName || ''}`.trim() || w.email)} (prévue le ${esc(frShort(w.plannedEnd))}). Relancez cette personne, ou annulez cette réservation pour que l'emprunteur réserve une autre carte.</div>` : '';
          return `<article class="cartes-res${r.overdue || w ? ' is-late' : ''}">
            <div class="cartes-res-main">
              <div class="cartes-res-title">${esc(who)} ${r.overdue ? '<span class="admin-badge status-expired">En retard</span>' : ''}${w ? '<span class="admin-badge status-expired">Carte non revenue</span>' : ''}${extPending(r) ? '<span class="admin-badge status-pending">Prolongation en attente</span>' : ''}</div>
              <div class="cartes-res-meta">${esc(r.borrower.email)}</div>
              <div class="cartes-res-meta">${esc(r.cardLabel)} · ${esc(period(r))}</div>
              <div class="cartes-res-meta">${esc([...extra, rem].filter(Boolean).join(' · '))}</div>
              ${waiting}
              ${commentBlock('Commentaire', r.comment)}
            </div>
            <div class="cartes-res-actions">
              ${state.board && r.startDate <= state.board.today ? `<button type="button" class="admin-save-btn" data-onclick="cartesManagerClose('return', ${Number(r.id)})">Restituée</button>` : ''}
              <button type="button" class="admin-delete-btn" data-onclick="cartesManagerClose('cancel', ${Number(r.id)})">Annuler</button>
            </div>
          </article>`;
        }).join('')}</div>${pagerHtml('res', resPage, 'réservations')}`;
  }

  async function loadManage() {
    if (!state.board || !state.board.canManage) return;
    const { ok, data } = await api('/manage?' + siteQuery());
    if (ok) { state.manage = data; renderManage(); await loadHistory(); }
  }

  async function managerClose(kind, id) {
    const question = kind === 'cancel' ? 'Annuler cette réservation ?' : 'Enregistrer la restitution de la carte ?';
    if (!window.confirm(question)) return;
    const { ok, data } = await post(`/reservations/${Number(id)}/${kind}`);
    if (!ok) { say('cartes-manage-msg', data.error || 'Action impossible.', true); return; }
    say('cartes-manage-msg', '');
    await refresh();
  }

  // Décision intégrée à la carte de la demande (commentaire facultatif, sans boîte de dialogue)
  async function decideInline(btn, approve) {
    const box = btn.closest('.cartes-decide');
    if (!box) return;
    const id = Number(box.dataset.resId);
    const base = box.dataset.type === 'extension' ? `/manage/reservations/${id}/extension` : `/manage/reservations/${id}`;
    const note = box.querySelector('textarea').value.trim();
    box.querySelectorAll('button, textarea').forEach((el) => { el.disabled = true; });
    const { ok, data } = await post(`${base}/${approve ? 'approve' : 'refuse'}`, { note });
    box.querySelectorAll('button, textarea').forEach((el) => { el.disabled = false; });
    if (!ok) { say('cartes-manage-msg', data.error || 'Action impossible.', true); return; }
    const mailInfo = data.mailStatus === 'sent' ? ' L\'agent a été prévenu par e-mail.' : ' (E-mail à l\'agent non envoyé : prévenez-le directement.)';
    say('cartes-manage-msg', data.message + mailInfo, data.mailStatus !== 'sent');
    await refresh();
  }

  async function addCard() {
    const kind = document.getElementById('cartes-new-kind').value;
    const input = document.getElementById('cartes-new-label');
    const { ok, data } = await post('/manage/cards', { site: state.site, kind, label: input.value });
    if (!ok) { say('cartes-manage-msg', data.error || 'Ajout impossible.', true); return; }
    input.value = '';
    say('cartes-manage-msg', `Carte « ${data.card.label} » ajoutée à ${SITE_NAMES[state.site]}.`);
    await refresh();
  }

  async function toggleCard(id, active) {
    const response = await fetch(`/api/cards/manage/cards/${Number(id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: !!active }) });
    const data = await readApiJson(response);
    if (!response.ok) { say('cartes-manage-msg', data.error || 'Modification impossible.', true); return; }
    say('cartes-manage-msg', '');
    await refresh();
  }

  // Renommage dans la liste : le nom devient un champ éditable (Entrée = enregistrer, Échap = annuler)
  function renameCard(id) {
    state.renaming = Number(id);
    say('cartes-manage-msg', '');
    renderManage();
  }

  function renameCancel() {
    state.renaming = null;
    renderManage();
  }

  function bindRenameForm(host) {
    const form = host.querySelector('.cartes-rename');
    if (!form) return;
    const input = form.querySelector('input');
    input.focus();
    input.select();
    input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); renameCancel(); } });
    form.addEventListener('submit', (e) => { e.preventDefault(); saveRename(Number(form.dataset.cardId), input, form); });
  }

  async function saveRename(id, input, form) {
    const card = ((state.manage && state.manage.cards) || []).find((c) => c.id === id);
    const label = input.value.replace(/\s+/g, ' ').trim();
    const error = document.getElementById('cartes-rename-error');
    if (!label) { error.textContent = 'Le nom de la carte est requis.'; input.focus(); return; }
    const kindSel = form.querySelector('.cartes-rename-kind');
    const kind = kindSel ? kindSel.value : (card && card.kind);
    if (card && label === card.label && kind === card.kind) { renameCancel(); return; }
    const body = { label };
    if (card && kind !== card.kind) body.kind = kind;
    form.querySelectorAll('button, input, select').forEach((el) => { el.disabled = true; });
    const response = await fetch(`/api/cards/manage/cards/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await readApiJson(response);
    form.querySelectorAll('button, input, select').forEach((el) => { el.disabled = false; });
    if (!response.ok) { error.textContent = data.error || 'Modification impossible.'; input.focus(); return; }
    state.renaming = null;
    say('cartes-manage-msg', `Carte enregistrée : ${data.card.kind} « ${data.card.label} ».`);
    await refresh();
  }

  async function deleteCard(id) {
    if (!window.confirm('Supprimer définitivement cette carte ?')) return;
    const response = await fetch(`/api/cards/manage/cards/${Number(id)}`, { method: 'DELETE' });
    const data = await readApiJson(response);
    if (!response.ok) { say('cartes-manage-msg', data.error || 'Suppression impossible.', true); return; }
    say('cartes-manage-msg', '');
    await refresh();
  }

  async function runReminders() {
    const { ok, data } = await post('/manage/reminders/run');
    if (!ok) { say('cartes-manage-msg', data.error || 'Envoi impossible.', true); return; }
    const s = data.summary;
    say('cartes-manage-msg', s.sent || s.failed || s.notConfigured
      ? `Rappels : ${s.sent} envoyé(s)${s.failed ? `, ${s.failed} en échec` : ''}${s.notConfigured ? `, ${s.notConfigured} en attente (messagerie non configurée)` : ''}.`
      : 'Aucun rappel à envoyer pour le moment.');
    await loadManage();
  }

  // ------------------------------------------------------------ pagination (gestion RH / SG)
  // state.pages[key] = page affichée (1..n). Les pages se recalent si la liste rétrécit.
  state.pages = { res: 1, hist: 1 };
  const RES_PAGE_SIZE = 5;
  const HIST_SIZES = [10, 50, 100];
  const HIST_SIZE_KEY = 'sgplus.cartes.histSize';
  state.histSize = (() => {
    try { const v = Number(localStorage.getItem(HIST_SIZE_KEY)); return HIST_SIZES.includes(v) ? v : 10; } catch (e) { return 10; }
  })();

  // Découpe `list` pour la page courante de `key` : { items, page, pages, from, to }
  function paginate(key, list, size) {
    const pages = Math.max(1, Math.ceil(list.length / size));
    const page = Math.min(Math.max(1, state.pages[key] || 1), pages);
    state.pages[key] = page;
    const start = (page - 1) * size;
    return { items: list.slice(start, start + size), page, pages, from: list.length ? start + 1 : 0, to: Math.min(start + size, list.length), total: list.length };
  }

  // Barre de pages : « 11–20 sur 57 », ‹ 1 … 4 5 6 … 9 ›
  const chevron = (d) => `<span class="svg-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg></span>`;
  const PAGER_PREV = chevron('M15 6l-6 6 6 6');
  const PAGER_NEXT = chevron('M9 6l6 6-6 6');

  // Rejoue un rendu en animant la hauteur du bloc : la liste et sa pagination
  // glissent vers leur nouvelle place au lieu de sauter.
  function withHeightAnimation(el, render) {
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!el || reduce) { render(); return; }
    const from = el.getBoundingClientRect().height;
    el.classList.remove('is-height-animating');
    el.style.height = '';
    render();
    const to = el.getBoundingClientRect().height;
    if (Math.abs(to - from) < 2) return;
    el.style.height = from + 'px';
    void el.offsetHeight;
    el.classList.add('is-height-animating');
    el.style.height = to + 'px';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      el.classList.remove('is-height-animating');
      el.style.height = '';
    };
    el.addEventListener('transitionend', function onEnd(e) { if (e.target === el) { el.removeEventListener('transitionend', onEnd); finish(); } });
    setTimeout(finish, 400);
  }

  function pagerHtml(key, p, label) {
    if (p.pages <= 1) return p.total ? `<div class="cartes-pager"><span class="cartes-pager-info">${p.total} ${esc(label)}</span></div>` : '';
    const nums = [];
    for (let n = 1; n <= p.pages; n++) {
      if (n === 1 || n === p.pages || Math.abs(n - p.page) <= 1) nums.push(n);
      else if (nums[nums.length - 1] !== '…') nums.push('…');
    }
    const btn = (n, text, aria, disabled) => `<button type="button" class="cartes-pager-btn${n === p.page && !aria ? ' is-current' : ''}"${disabled ? ' disabled' : ''}${n === p.page && !aria ? ' aria-current="page"' : ''} aria-label="${esc(aria || `Page ${n}`)}" data-onclick="cartesGoPage('${key}', ${n})">${text}</button>`;
    return `<nav class="cartes-pager" aria-label="Pages">
      <span class="cartes-pager-info">${p.from}–${p.to} sur ${p.total} ${esc(label)}</span>
      <div class="cartes-pager-btns">
        ${btn(p.page - 1, PAGER_PREV, 'Page précédente', p.page === 1)}
        ${nums.map((n) => (n === '…' ? '<span class="cartes-pager-gap">…</span>' : btn(n, String(n)))).join('')}
        ${btn(p.page + 1, PAGER_NEXT, 'Page suivante', p.page === p.pages)}
      </div>
    </nav>`;
  }

  function goPage(key, n) {
    state.pages[key] = n;
    if (key === 'hist') {
      state.histAnimate = true;
      withHeightAnimation(document.getElementById('cartes-hist-table'), renderHistory);
      keepInView('cartes-hist');
    } else {
      state.resAnimate = true;
      withHeightAnimation(document.getElementById('cartes-manage-reservations'), renderManage);
      keepInView('cartes-manage-reservations');
    }
  }

  function setHistSize(select) {
    const v = Number(select && select.value);
    if (!HIST_SIZES.includes(v)) return;
    state.histSize = v;
    state.pages.hist = 1;
    state.histAnimate = true;
    try { localStorage.setItem(HIST_SIZE_KEY, String(v)); } catch (e) { /* navigation privée */ }
    withHeightAnimation(document.getElementById('cartes-hist-table'), renderHistory);
  }

  // Filtres : retour page 1 ; animation pour les listes déroulantes, pas pendant la saisie d'un nom
  function historyFilter(el) {
    state.pages.hist = 1;
    state.histAnimate = !(el && el.tagName === 'INPUT');
    renderHistory();
  }

  // ------------------------------------------------------------ historique RH / SG
  const frDateTime = (iso) => new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  const parisDay = (iso) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
  const frYear = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;

  // Statut lisible d'une réservation de l'historique : { key, label, badge, lateDays }
  function histStatus(r, today) {
    if (r.status === 'returned') {
      const back = r.returnedAt ? parisDay(r.returnedAt) : r.endDate;
      const late = back > r.endDate ? diffDays(r.endDate, back) : 0;
      return late
        ? { key: 'returned_late', label: `Restituée avec ${late} j de retard`, badge: 'status-pending', lateDays: late, back }
        : { key: 'returned', label: 'Restituée', badge: 'status-disabled', lateDays: 0, back };
    }
    if (r.status === 'cancelled') return { key: 'cancelled', label: 'Annulée', badge: 'status-disabled' };
    if (r.status === 'refused') return { key: 'refused', label: 'Refusée', badge: 'status-expired' };
    if (r.status === 'pending') return { key: 'waiting', label: 'En attente de décision', badge: 'status-pending' };
    if (r.overdue) return { key: 'late', label: `En retard de ${diffDays(r.endDate, today)} j`, badge: 'status-expired', lateDays: diffDays(r.endDate, today) };
    if (r.startDate > today) return { key: 'upcoming', label: 'À venir', badge: 'status-active' };
    return { key: 'ongoing', label: 'En cours', badge: 'status-active' };
  }

  const EVENT_TEXT = {
    reserved: () => 'Réservation',
    requested: () => 'Demande de plus d\'une semaine',
    approved: () => 'Demande acceptée',
    refused: () => 'Demande refusée',
    extended: (d) => `Emprunt prolongé${d.from && d.to ? ` : restitution du ${frShort(d.from)} reportée au ${frShort(d.to)}` : ''}`,
    extension_requested: (d) => `Prolongation demandée${d.to ? ` jusqu'au ${frShort(d.to)}` : ''}`,
    extension_approved: (d) => `Prolongation acceptée${d.to ? ` : restitution le ${frShort(d.to)}` : ''}`,
    extension_refused: () => 'Prolongation refusée',
    extension_cancelled: () => 'Demande de prolongation retirée',
    returned: (d) => `Restitution enregistrée${d.lateDays ? ` (${d.lateDays} j de retard)` : ''}`,
    cancelled: () => 'Réservation annulée',
  };

  function histFiltered() {
    const h = state.history;
    if (!h) return [];
    const card = document.getElementById('cartes-hist-card').value;
    const status = document.getElementById('cartes-hist-status').value;
    const q = document.getElementById('cartes-hist-q').value.trim().toLowerCase();
    return h.reservations.filter((r) => {
      if (card && String(r.cardId) !== card) return false;
      const st = histStatus(r, h.today);
      if (status === 'extended' ? !(r.initialEndDate && r.initialEndDate < r.endDate) : status && st.key !== status) return false;
      if (q) {
        const hay = `${r.borrower.firstName} ${r.borrower.lastName} ${r.borrower.lastName} ${r.borrower.firstName} ${r.borrower.email}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderHistory() {
    const h = state.history;
    const host = document.getElementById('cartes-hist-table');
    if (!h || !host) return;
    const cardSel = document.getElementById('cartes-hist-card');
    const wanted = cardSel.value;
    const cards = (state.manage && state.manage.cards) || [];
    cardSel.innerHTML = '<option value="">Toutes</option>' + cards.map((c) => `<option value="${Number(c.id)}"${String(c.id) === wanted ? ' selected' : ''}>${esc(c.kind)} · ${esc(c.label)}</option>`).join('');

    const rows = histFiltered();
    const count = document.getElementById('cartes-hist-count');
    if (count) count.textContent = rows.length ? String(rows.length) : '';

    // Synthèse de la sélection
    const loans = rows.filter((r) => r.status === 'active' || r.status === 'returned');
    const statuses = rows.map((r) => histStatus(r, h.today));
    const nLate = statuses.filter((st) => st.key === 'late').length;
    const nBackLate = statuses.filter((st) => st.key === 'returned_late').length;
    const nExt = rows.filter((r) => r.initialEndDate && r.initialEndDate < r.endDate).length;
    const avg = loans.length ? Math.round(loans.reduce((n, r) => n + diffDays(r.startDate, r.endDate), 0) / loans.length * 10) / 10 : 0;
    const stats = document.getElementById('cartes-hist-stats');
    if (stats) {
      stats.innerHTML = [
        [loans.length, 'emprunt(s)'],
        [nLate, 'en retard', nLate ? 'is-bad' : ''],
        [nBackLate, 'restitué(s) en retard', nBackLate ? 'is-warn' : ''],
        [nExt, 'prolongé(s)'],
        [loans.length ? `${String(avg).replace('.', ',')} j` : '—', 'durée moyenne'],
      ].map(([v, l, cls]) => `<div class="cartes-hist-stat ${cls || ''}"><span class="cartes-hist-stat-v">${esc(v)}</span><span class="cartes-hist-stat-l">${esc(l)}</span></div>`).join('');
    }

    if (rows.length === 0) {
      host.innerHTML = `<div class="cartes-empty">Aucun emprunt sur cette période${h.reservations.length ? ' avec ces filtres' : ''}.</div>`;
      return;
    }
    state.histOpen = state.histOpen || new Set();
    const histPage = paginate('hist', rows, state.histSize);
    const sizeSel = document.getElementById('cartes-hist-size');
    if (sizeSel) sizeSel.value = String(state.histSize);
    // Largeurs fixes (colgroup + table-layout: fixed) : les colonnes ne bougent pas
    // quand on change de page ou de nombre de lignes.
    const animate = state.histAnimate;
    state.histAnimate = false;
    host.innerHTML = `<table class="cartes-hist-table${animate ? ' is-entering' : ''}">
      <colgroup><col class="c-who"><col class="c-card"><col class="c-start"><col class="c-end"><col class="c-back"><col class="c-days"><col class="c-status"><col class="c-chev"></colgroup>
      <thead><tr><th scope="col">Emprunteur</th><th scope="col">Carte</th><th scope="col">Retrait</th><th scope="col">Restitution prévue</th><th scope="col">Restituée le</th><th scope="col">Durée</th><th scope="col">Statut</th><th scope="col"><span class="sr-only">Détail</span></th></tr></thead>
      <tbody>${histPage.items.map((r) => {
        const st = histStatus(r, h.today);
        const who = `${r.borrower.lastName || ''} ${r.borrower.firstName || ''}`.trim() || r.borrower.email;
        const open = state.histOpen.has(r.id);
        const planned = r.initialEndDate && r.initialEndDate !== r.endDate
          ? `${esc(frShort(r.endDate))} <span class="cartes-hist-sub">initialement ${esc(frShort(r.initialEndDate))}</span>`
          : esc(frShort(r.endDate));
        const days = r.status === 'cancelled' || r.status === 'refused' ? '—' : `${diffDays(r.startDate, st.back || r.endDate)} j`;
        const ext = extPending(r) ? ' <span class="admin-badge status-pending">Prolongation en attente</span>' : '';
        const detail = open ? detailRowHtml(r, false) : '';
        return `<tr class="cartes-hist-row${open ? ' is-open' : ''}${st.key === 'late' ? ' is-late' : ''}" data-res-id="${Number(r.id)}" data-onclick="cartesHistoryToggle(${Number(r.id)})" tabindex="0" aria-expanded="${open}">
          <td><span class="cartes-hist-who" title="${esc(who)}">${esc(who)}</span><span class="cartes-hist-sub cartes-ellipsis" title="${esc(r.borrower.email)}">${esc(r.borrower.email)}</span></td>
          <td><span class="cartes-kind-tag">${esc(r.kind)}</span>${esc(r.cardLabel)}</td>
          <td>${esc(frYear(r.startDate))}</td>
          <td>${planned}</td>
          <td>${st.back ? esc(frShort(st.back)) : '—'}</td>
          <td>${days}</td>
          <td><span class="admin-badge ${st.badge}">${esc(st.label)}</span>${ext}</td>
          <td class="cartes-hist-chevron" aria-hidden="true"><span>▸</span></td>
        </tr>${detail}`;
      }).join('')}</tbody></table>${pagerHtml('hist', histPage, 'emprunts')}${h.truncated ? '<p class="wz-hint">Seuls les 1000 emprunts les plus récents sont affichés : réduisez la période.</p>' : ''}`;
  }

  // Détail d'une ligne : journal daté (qui a fait quoi) et commentaires
  function histDetail(r) {
    const items = (r.events || []).map((e) => {
      const text = (EVENT_TEXT[e.action] || (() => e.action))(e.details || {});
      const note = e.details && (e.details.note || e.details.comment);
      return `<li><span class="cartes-tl-at">${esc(frDateTime(e.at))}</span><span class="cartes-tl-what">${esc(text)}${e.actor ? ` <span class="cartes-tl-by">par ${esc(e.actor)}</span>` : ''}</span>${note ? `<span class="cartes-tl-note">« ${esc(note)} »</span>` : ''}</li>`;
    });
    if (!items.length) items.push('<li><span class="cartes-tl-what">Aucun événement enregistré.</span></li>');
    return `<div class="cartes-hist-detail-body">
      <ol class="cartes-tl">${items.join('')}</ol>
      ${commentBlock('Commentaire de l\'emprunteur', r.comment)}
      ${commentBlock('Réponse du valideur', r.decisionNote)}
    </div>`;
  }

  async function loadHistory() {
    if (!state.board || !state.board.canManage) return;
    const from = document.getElementById('cartes-hist-from');
    const to = document.getElementById('cartes-hist-to');
    const params = new URLSearchParams({ site: state.site });
    if (from && from.value) params.set('from', from.value);
    if (to && to.value) params.set('to', to.value);
    const { ok, data } = await api('/manage/history?' + params.toString());
    if (!ok) {
      const host = document.getElementById('cartes-hist-table');
      if (host) host.innerHTML = `<div class="cartes-empty">${esc(data.error || 'Historique indisponible.')}</div>`;
      return;
    }
    state.history = data;
    state.pages.hist = 1;
    state.histAnimate = true;
    if (from && !from.value) from.value = data.from;
    if (to && !to.value) to.value = data.to;
    renderHistory();
  }

  const detailRowHtml = (r, entering) => `<tr class="cartes-hist-detail" data-detail-for="${Number(r.id)}"><td colspan="8"><div class="cartes-hist-detail-anim${entering ? ' is-opening' : ' is-open'}"><div class="cartes-hist-detail-inner">${histDetail(r)}</div></div></td></tr>`;

  // Ouvre / ferme le détail d'une ligne sur place (sans redessiner le tableau) : animation fluide
  function historyToggle(id) {
    state.histOpen = state.histOpen || new Set();
    const host = document.getElementById('cartes-hist-table');
    const row = host && host.querySelector(`tr.cartes-hist-row[data-res-id="${Number(id)}"]`);
    const r = state.history && state.history.reservations.find((x) => x.id === Number(id));
    if (!row || !r) { renderHistory(); return; }
    if (state.histOpen.has(id)) {
      state.histOpen.delete(id);
      row.classList.remove('is-open');
      row.setAttribute('aria-expanded', 'false');
      const detail = host.querySelector(`tr[data-detail-for="${Number(id)}"]`);
      const anim = detail && detail.querySelector('.cartes-hist-detail-anim');
      if (!anim) { if (detail) detail.remove(); return; }
      anim.classList.remove('is-open');
      anim.classList.add('is-closing');
      let done = false;
      const finish = () => { if (!done) { done = true; detail.remove(); } };
      anim.addEventListener('transitionend', finish, { once: true });
      setTimeout(finish, 320); // filet de sécurité (mouvements réduits, onglet en arrière-plan)
    } else {
      state.histOpen.add(id);
      row.classList.add('is-open');
      row.setAttribute('aria-expanded', 'true');
      row.insertAdjacentHTML('afterend', detailRowHtml(r, true));
      const anim = row.nextElementSibling.querySelector('.cartes-hist-detail-anim');
      requestAnimationFrame(() => requestAnimationFrame(() => { anim.classList.remove('is-opening'); anim.classList.add('is-open'); }));
    }
  }

  // Après un changement de page, ramène le haut du tableau à l'écran s'il en est sorti
  function keepInView(id) {
    const el = document.getElementById(id);
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    if (top < 0) el.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  }

  // Export de la sélection affichée (point-virgule + BOM : s'ouvre directement dans Excel)
  // Export Excel (.xlsx) : colonnes à la bonne largeur, en-tête figé avec filtres,
  // une ligne par emprunt (les retours à la ligne des commentaires sont aplatis).
  function historyExport() {
    const h = state.history;
    if (!h || !window.XlsxLite) return;
    const flat = (v) => String(v == null ? '' : v).replace(/\s*[\r\n]+\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
    const columns = [
      { header: 'Emprunteur', width: 26 },
      { header: 'E-mail', width: 34 },
      { header: 'Carte', width: 12 },
      { header: 'Type', width: 9 },
      { header: 'Site', width: 11 },
      { header: 'Retrait', width: 12, type: 'date' },
      { header: 'Restitution prévue', width: 18, type: 'date' },
      { header: 'Restitution initiale', width: 18, type: 'date' },
      { header: 'Restituée le', width: 13, type: 'date' },
      { header: 'Retard (j)', width: 10 },
      { header: 'Statut', width: 16 },
      { header: 'Commentaire', width: 60, long: true },
      { header: 'Réponse du valideur', width: 40, long: true },
    ];
    const rows = histFiltered().map((r) => {
      const st = histStatus(r, h.today);
      const who = `${r.borrower.lastName || ''} ${r.borrower.firstName || ''}`.trim();
      return [who, r.borrower.email, r.cardLabel, r.kind, SITE_NAMES[r.site] || r.site,
        r.startDate, r.endDate, r.initialEndDate && r.initialEndDate !== r.endDate ? r.initialEndDate : '',
        st.back || '', st.lateDays || '', st.label, flat(r.comment), flat(r.decisionNote)];
    });
    window.XlsxLite.download(`historique-cartes-${state.site}-${h.from}-${h.to}.xlsx`, { sheetName: 'Historique', columns, rows });
  }

  // ------------------------------------------------------------ cycle de vie de l'onglet
  async function refresh() {
    await loadBoard();
    await Promise.all([loadMine(), loadManage()]);
    updateForm();
  }

  // Largeur de la barre de défilement de la page : le tableau pleine largeur en tient compte
  function measureScrollbar() {
    document.documentElement.style.setProperty('--sbw', (window.innerWidth - document.documentElement.clientWidth) + 'px');
  }
  window.addEventListener('resize', measureScrollbar);

  async function open() {
    measureScrollbar();
    renderSiteSwitch(); requestAnimationFrame(() => placeSiteThumb(false));
    try {
      await refresh();
      state.loaded = true;
    } catch (err) {
      const host = document.getElementById('cartes-board');
      if (host) host.innerHTML = `<div class="admin-empty-state">${esc(describeApiError(err, 'Impossible de charger les cartes.'))}</div>`;
    }
  }

  function shiftWeeks(n) {
    if (!state.from) return;
    state.from = addDays(state.from, 7 * n);
    state.boardSlide = n > 0 ? 'next' : 'prev';
    loadBoard();
  }
  function goToday() {
    state.boardSlide = state.from && state.board && state.from > state.board.today ? 'prev' : 'next';
    state.from = null;
    loadBoard();
  }
  // Gestionnaires : aller directement à la semaine d'une date (passée ou à venir)
  function goToDate(input) {
    const value = input && input.value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return;
    state.boardSlide = state.from && value < state.from ? 'prev' : 'next';
    state.from = value;
    loadBoard();
  }

  // Déconnexion : plus aucune donnée de l'utilisateur précédent
  function reset() {
    state.from = null; state.board = null; state.mine = []; state.manage = null; state.renaming = null; state.extending = null; state.history = null; state.loaded = false;
    ['cartes-hist-from', 'cartes-hist-to', 'cartes-hist-q'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
    ['cartes-board', 'cartes-mine', 'cartes-history-list', 'cartes-manage-cards', 'cartes-manage-reservations', 'cartes-manage-pending', 'cartes-hist-table', 'cartes-hist-stats'].forEach((id) => { const el = document.getElementById(id); if (el) el.innerHTML = ''; });
    ['cartes-start', 'cartes-end', 'cartes-comment'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
    say('cartes-msg', ''); say('cartes-manage-msg', '');
    const m = document.getElementById('cartes-manage'); if (m) m.style.display = 'none';
  }

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const panel = document.getElementById('cartes-panel');
      if (state.board && panel && panel.style.display !== 'none' && autoWeeks() !== state.weeks) loadBoard();
    }, 250);
  });

  Object.assign(window, {
    openCartesTab: open,
    resetCartesTab: reset,
    cartesShiftWeeks: shiftWeeks,
    cartesSetSite: setSite,
    cartesGoToday: goToday,
    cartesGoToDate: goToDate,
    cartesPick: pick,
    cartesFormChanged: () => { state.pickedCard = ''; updateForm(); },
    cartesReserve: reserve,
    cartesCancel: (id) => closeReservation('cancel', id),
    cartesReturn: (id) => closeReservation('return', id),
    cartesManagerClose: managerClose,
    cartesDecideInline: decideInline,
    cartesHistoryLoad: loadHistory,
    cartesHistoryRender: renderHistory,
    cartesHistoryFilter: historyFilter,
    cartesHistorySize: setHistSize,
    cartesGoPage: goPage,
    cartesHistoryToggle: historyToggle,
    cartesHistoryExport: historyExport,
    cartesExtendOpen: extendOpen,
    cartesExtendClose: extendClose,
    cartesExtendWithdraw: extendWithdraw,
    cartesAddCard: addCard,
    cartesToggleCard: toggleCard,
    cartesRenameCard: renameCard,
    cartesRenameCancel: renameCancel,
    cartesDeleteCard: deleteCard,
    cartesRunReminders: runReminders,
  });
})();
