// Routage des e-mails : à qui est envoyée chaque demande.
//
// Les adresses se règlent dans .env (une ou plusieurs, séparées par des
// virgules ou points-virgules). Tant qu'une adresse n'est pas renseignée, les
// demandes concernées sont ENREGISTRÉES normalement mais marquées
// "not_configured" (aucun e-mail ne part) : rien n'est perdu, et on peut
// renvoyer la notification depuis l'administration une fois l'adresse connue.
//
//   MAIL_TECHNIQUE    maintenance, ménage, livraison, manutention, accès véhicule
//                     (défaut : c2rmf.technique@culture.gouv.fr)
//   MAIL_VEHICULE     réservation de véhicule : SEUL destinataire s'il est renseigné
//                     (sinon MAIL_TECHNIQUE)
//   MAIL_CARTES_VERSAILLES  cartes ICOM / ICOMOS de Versailles (réservations et
//                     demandes de prolongation) : SEUL destinataire s'il est
//                     renseigné (sinon MAIL_RH, comme pour Paris)
//   MAIL_RH           Arrivée/Départ (formulaire complet), demandes de badge
//                     (défaut : c2rmf.rh@culture.gouv.fr)
//   MAIL_INFORMATIQUE Arrivée/Départ, partie informatique seulement ;
//                     prêt de PC portable pour salle de réunion
//                     (défaut : c2rmf.informatique@culture.gouv.fr)
//   MAIL_SITES        « Accès aux sites » : badge (+ MAIL_RH), accès valise, clés
//                     (si vide : badge → RH (+ accueil si perte), valise/clés → MAIL_ACCES)
//   MAIL_ACCUEIL      perte de badge (en plus de MAIL_RH), si MAIL_SITES est vide
//   MAIL_EQUIPEMENTS  équipements de bureau
//   MAIL_QUAI         livraison / enlèvement au quai
//   MAIL_ACCES        accès externes, clés
//   MAIL_OEUVRES      dépôt d'œuvres et objets d'art (régie)
//   MAIL_CAFE         événementiel : accueil café, croissants
//   MAIL_EVENEMENTIEL événementiel : matériel d'événementiel et de réunion
//   MAIL_MENAGE       ménage : en copie, en plus de MAIL_TECHNIQUE (prestataire)
//   MAIL_ELECTRICITE  intervention technique, domaine « Électricité » :
//                     en plus de MAIL_TECHNIQUE
//   MAIL_DEFAUT       toute demande sans destinataire dédié
//   MAIL_TEST         formulaire « Test d'envoi de mail » (défaut : adresse-test@example.org)
//
// Objet de chaque e-mail : "<Catégorie> - <Formulaire>"
//   ex. "Intervention technique - Ascenseur / Monte charges"
// (pour permettre à la réception de créer des règles de tri).

function list(value) {
  return String(value || '')
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function addresses() {
  return {
    technique: list(process.env.MAIL_TECHNIQUE || 'c2rmf.technique@culture.gouv.fr'),
    rh: list(process.env.MAIL_RH || 'c2rmf.rh@culture.gouv.fr'),
    informatique: list(process.env.MAIL_INFORMATIQUE || 'c2rmf.informatique@culture.gouv.fr'),
    accueil: list(process.env.MAIL_ACCUEIL),
    equipements: list(process.env.MAIL_EQUIPEMENTS),
    quai: list(process.env.MAIL_QUAI),
    acces: list(process.env.MAIL_ACCES),
    sites: list(process.env.MAIL_SITES),
    oeuvres: list(process.env.MAIL_OEUVRES),
    cafe: list(process.env.MAIL_CAFE),
    evenementiel: list(process.env.MAIL_EVENEMENTIEL),
    menage: list(process.env.MAIL_MENAGE),
    electricite: list(process.env.MAIL_ELECTRICITE),
    vehicule: list(process.env.MAIL_VEHICULE),
    cartesVersailles: list(process.env.MAIL_CARTES_VERSAILLES),
    defaut: list(process.env.MAIL_DEFAUT),
    test: list(process.env.MAIL_TEST || 'adresse-test@example.org'),
  };
}

// Destinataires par formulaire ("catégorie/formulaire"). Une fonction reçoit
// les adresses et les données validées (pour router selon un choix).
const ROUTES = {
  'oeuvres-art/depot_oeuvres': (a) => (a.oeuvres.length ? a.oeuvres : a.defaut),
  'evenementiel/accueil_cafe': (a) => (a.cafe.length ? a.cafe : a.defaut),
  'evenementiel/materiel_evenementiel': (a) => (a.evenementiel.length ? a.evenementiel : a.defaut),
  'test/test_mail': (a) => a.test,
  'arrivee-depart/arrivee': (a) => a.rh,
  'arrivee-depart/depart': (a) => a.rh,
  'intervention-technique/ascenseur': (a) => a.technique,
  // Domaine « Électricité » (étape 2) : MAIL_ELECTRICITE en plus de la boîte technique
  'intervention-technique/intervention': (a, data) =>
    data['2-radio'] === 'Électricité' ? [...a.technique, ...a.electricite] : a.technique,
  'livraison-envoi/livraison': (a) => a.technique,
  'livraison-envoi/manutention': (a) => a.technique,
  'livraison-envoi/livraison_quai': (a) => (a.quai.length ? a.quai : a.defaut),
  'menage/menage_general': (a) => [...a.technique, ...a.menage],
  'menage/menage_non_fait': (a) => [...a.technique, ...a.menage],
  'vehicule/reservation': (a) => (a.vehicule.length ? a.vehicule : a.technique),
  'materiel-pret/pc_portable_reunion': (a) => a.informatique,
  'vehicule/acces_vehicule': (a) => (a.acces.length ? a.acces : a.technique),
  'equipements-bureau/mobilier_standard': (a) => (a.equipements.length ? a.equipements : a.defaut),
  'equipements-bureau/equip_specifiques': (a) => (a.equipements.length ? a.equipements : a.defaut),
  'acces-sites/acces_valise': (a) => (a.sites.length ? a.sites : a.acces.length ? a.acces : a.defaut),
  'acces-sites/cle_bureau': (a) => (a.sites.length ? a.sites : a.acces.length ? a.acces : a.defaut),
  // Formulaire "Badge" : MAIL_SITES + RH s'il est renseigné ; sinon selon le type de demande (étape 1)
  'acces-sites/badge': (a, data) => {
    if (a.sites.length) return [...a.sites, ...a.rh];
    const type = data['1-radio'];
    if (type === 'Perte de badge') return [...new Set([...a.rh, ...a.accueil])];
    return a.rh; // demande de badge, modification de badge
  },
};

function recipientsFor(categoryKey, formKey, data) {
  const a = addresses();
  const route = ROUTES[`${categoryKey}/${formKey}`];
  const to = route ? route(a, data || {}) : a.defaut;
  return [...new Set(to)];
}

// E-mails découpés : un formulaire listé ici part en plusieurs e-mails.
// - sans `part` : le formulaire complet (pièces jointes et documents compris) ;
// - avec `part` : seulement les étapes marquées `mailParts: ['<part>']` dans
//   forms-data.js, sans document généré ; `label` est ajouté à l'objet.
const SPLITS = {
  'arrivee-depart/arrivee': (a) => [
    { to: a.rh },
    { to: a.informatique, part: 'informatique', label: 'Partie informatique' },
  ],
  'arrivee-depart/depart': (a) => [
    { to: a.rh },
    { to: a.informatique, part: 'informatique', label: 'Partie informatique' },
  ],
};

// Liste des e-mails à envoyer pour une demande : [{ to, part?, label? }].
function deliveriesFor(categoryKey, formKey, data) {
  const split = SPLITS[`${categoryKey}/${formKey}`];
  if (!split) return [{ to: recipientsFor(categoryKey, formKey, data) }];
  return split(addresses(), data || {}).map((d) => ({ ...d, to: [...new Set(d.to)] }));
}

// Formulaires adressés au service RH (voir ROUTES ci-dessus) : ils sont
// listés aux comptes de rôle « rh » dans « Suivre mes demandes ».
const RH_FORMS = ['arrivee-depart/arrivee', 'arrivee-depart/depart', 'acces-sites/badge'];

// Destinataires des e-mails de cartes ICOM / ICOMOS selon le site de la carte.
function cardRecipients(site) {
  const a = addresses();
  if (site === 'versailles' && a.cartesVersailles.length) return a.cartesVersailles;
  return a.rh;
}

module.exports = { addresses, cardRecipients, recipientsFor, deliveriesFor, ROUTES, SPLITS, RH_FORMS };
