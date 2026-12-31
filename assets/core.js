// MKM FINANCE — fonctions partagées par toutes les pages

// Bibliothèque Supabase indisponible (pas d'internet, CDN bloqué) : message clair au lieu d'une page vide
if (typeof window.supabase === 'undefined' || typeof MKM_CONFIG === 'undefined') {
  document.body.insertAdjacentHTML('afterbegin',
    '<div style="max-width:640px;margin:40px auto;padding:16px 18px;border:1px solid #f25f5c;border-radius:12px;background:rgba(242,95,92,.08);color:#f4f4f5;font-family:system-ui,sans-serif">' +
    '<b>Connexion au service impossible.</b><br>Vérifiez votre connexion internet puis rechargez la page.</div>');
  throw new Error('MKM : supabase-js ou config.js non chargé');
}
const sb = supabase.createClient(MKM_CONFIG.url, MKM_CONFIG.anonKey);

const OPS = { deposit: 'Dépôt', recharge: 'Recharge', transfer: 'Transfert', withdrawal: 'Retrait', conversion: 'Conversion' };
const STATUS = {
  PENDING: 'En attente', UNDER_REVIEW: 'En vérification', PROCESSING: 'En traitement', COMPLETED: 'Terminée',
  REJECTED: 'Refusée', FAILED: 'Échouée', CANCELLED: 'Annulée', EXPIRED: 'Expirée',
};
const OPEN_STATUSES = ['PENDING', 'UNDER_REVIEW', 'PROCESSING'];
const CATEGORIES = { wallet: 'Portefeuille', broker: 'Broker', bank: 'Banque', crypto: 'Crypto', other: 'Autre' };
const MODES = { api: 'API', manual: 'Manuel', hybrid: 'Hybride' };
const ROLES = { super_admin: 'Super Admin', admin: 'Admin', client: 'Client' };

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const param = name => new URLSearchParams(location.search).get(name);
const never = () => new Promise(() => {});   // stoppe l'exécution d'une page redirigée

function decimals(cur) { return ['HTG', 'USD', 'EUR'].includes(cur) ? 2 : 8; }
function fmt(n, cur) {
  if (n === null || n === undefined || n === '') return '—';
  const d = decimals(cur);
  return Number(n).toLocaleString('fr-FR', { minimumFractionDigits: Math.min(d, 2), maximumFractionDigits: d }) + (cur ? ' ' + cur : '');
}
function fdate(d) { return d ? new Date(d).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '—'; }
function statusBadge(s) { return `<span class="badge s-${esc(s)}">${esc(STATUS[s] || s)}</span>`; }

function duration(ms) {
  const m = Math.round(Math.abs(ms) / 60000);
  const h = Math.floor(m / 60);
  return h ? `${h} h ${String(m % 60).padStart(2, '0')}` : `${m} min`;
}
// Temps restant avant l'échéance de 12 h (alerte uniquement, jamais un changement de statut)
function deadlineInfo(t, alertMinutes = 120) {
  if (!OPEN_STATUSES.includes(t.status)) return { cls: '', text: '', late: false };
  const left = new Date(t.deadline_at) - Date.now();
  if (left < 0) return { cls: 'late', text: `Délai dépassé de ${duration(left)}`, late: true };
  return { cls: left < alertMinutes * 60000 ? 'soon' : '', text: `${duration(left)} restantes`, late: false };
}
function deadlineHtml(t) {
  const d = deadlineInfo(t);
  return d.text ? `<div class="deadline ${d.cls}">${esc(d.text)}</div>` : '';
}

function toast(msg, isError = false) {
  let el = $('#toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
  el.textContent = msg;
  el.className = 'show' + (isError ? ' error' : '');
  clearTimeout(el._t);
  el._t = setTimeout(() => (el.className = ''), 4500);
}

async function rpc(fn, args = {}) {
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data;
}
async function query(promise) {
  const { data, error } = await promise;
  if (error) throw new Error(error.message);
  return data;
}

// Paramètres non secrets : { min_amount_usd, deadline_hours, exchange_rates, ... }
async function loadSettings() {
  const rows = await query(sb.from('admin_settings').select('setting_key, setting_value, updated_at'));
  const s = {};
  rows.forEach(r => { s[r.setting_key] = r.setting_value; s[r.setting_key + '_at'] = r.updated_at; });
  return s;
}
function toHtg(amount, cur, rates) {
  const r = cur === 'HTG' ? 1 : Number(rates?.[cur]);
  return r ? Number(amount) * r : null;
}

function safeFileName(name) { return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80); }

// Envoie un fichier dans le bucket privé puis l'enregistre comme preuve
async function uploadProof(userId, transactionId, file, kind = 'payment') {
  if (file.size > 10 * 1024 * 1024) throw new Error('Fichier trop volumineux (10 Mo maximum)');
  const path = `${userId}/${transactionId}/${Date.now()}-${safeFileName(file.name)}`;
  const { error } = await sb.storage.from('proofs').upload(path, file, { contentType: file.type });
  if (error) throw new Error(error.message);
  await rpc('add_transaction_proof', { p_transaction_id: transactionId, p_storage_path: path, p_file_type: file.type, p_kind: kind });
}
// Lance l'exécution automatique d'une opération (Edge Function execute-transaction).
// Ne lève jamais d'erreur. En cas d'échec, le serveur passe l'opération en ÉCHEC (aucun traitement manuel) :
// le client voit le motif et recommence l'opération.
async function executeTransaction(id) {
  try {
    const { data, error } = await sb.functions.invoke('execute-transaction', { body: { transaction_id: id } });
    if (error) throw error;
    return data;
  } catch (e) {
    console.warn('Exécution automatique indisponible :', e?.message || e);
    return null;
  }
}
// Services réellement exécutables automatiquement : { service_id: [opérations] }. Les autres sont masqués.
async function getCapabilities() {
  const { data, error } = await sb.functions.invoke('execute-transaction', { body: { action: 'capabilities' } });
  if (error || !Array.isArray(data?.services)) throw new Error('Impossible de charger les services disponibles. Vérifiez votre connexion et rechargez la page.');
  return Object.fromEntries(data.services.map(s => [s.id, s.operations]));
}
const AUTO_STATUS = {
  processing: 'Exécution en cours…', submitted: 'Exécutée automatiquement', not_configured: 'Service indisponible : opération annulée',
  skipped: 'Service indisponible : opération annulée', error: 'Échec du lancement : opération annulée',
};
const FAILED_STATUSES = ['FAILED', 'REJECTED', 'CANCELLED', 'EXPIRED'];
// Lien « Recommencer » : même type et même service, formulaire à remplir de nouveau
const redoUrl = tx => `new.html?type=${encodeURIComponent(tx.transaction_type || '')}&service=${encodeURIComponent(tx.service_id || '')}`;

// Pages de retour de paiement (paiement-reussi.html / paiement-annule.html).
// Les paramètres de l'URL (status=success|failed) sont envoyés par le navigateur : ils ne prouvent rien.
// L'état affiché vient UNIQUEMENT de la base MKM, mise à jour par le webhook signé ou la vérification API.
async function initPaymentReturn(page) {
  const q = new URLSearchParams(location.search);
  const reference = q.get('reference') || '';
  // Tranzak n'a qu'une URL de retour : status=failed (abandon OU paiement pas encore confirmé) → page « annulé »
  if (page === 'success' && q.get('status') === 'failed') { location.replace('paiement-annule.html' + location.search); return; }

  const session = await initPublicPage();
  const box = $('#pay-state');
  const show = (cls, title, text, actions = '') => {
    box.className = 'card pay-state ' + cls;
    box.innerHTML = `<h1>${esc(title)}</h1><p class="muted">${text}</p>${reference ? `<p class="mono">${esc(reference)}</p>` : ''}<div class="actions">${actions}</div>`;
  };
  if (!session) {
    return show('wait', 'Connectez-vous pour suivre votre paiement',
      'Le statut de votre dépôt est enregistré dans votre espace MKM FINANCE.',
      `<a class="btn" href="login.html">Se connecter</a>`);
  }
  if (!/^MKM-[0-9]{6}-[A-Z0-9]{6}$/.test(reference)) {
    return show('wait', 'Opération introuvable', 'Retrouvez vos dépôts dans votre historique.', `<a class="btn" href="history.html">Mon historique</a>`);
  }

  let verified = false;
  async function refresh() {
    const { data: tx } = await sb.from('transactions').select('id, status, amount, currency, rejection_reason, transaction_type, service_id').eq('reference', reference).maybeSingle();
    if (!tx) return show('wait', 'Opération introuvable', 'Cette opération n\'appartient pas à votre compte.', `<a class="btn" href="history.html">Mon historique</a>`);
    const detail = `<a class="btn" href="transaction.html?id=${tx.id}">Voir l'opération</a><a class="btn ghost" href="dashboard.html">Tableau de bord</a>`;
    if (tx.status === 'COMPLETED') return show('ok', 'Paiement confirmé', `Votre dépôt de ${fmt(tx.amount, tx.currency)} est confirmé par le fournisseur.`, detail);
    if (FAILED_STATUSES.includes(tx.status)) {
      return show('bad', 'Le paiement a échoué',
        esc(tx.rejection_reason || 'Aucun montant n\'a été débité. Veuillez recommencer l\'opération.'),
        `<a class="btn" href="${redoUrl(tx)}">Recommencer le dépôt</a>${detail}`);
    }
    show('wait', page === 'success' ? 'Vérification de votre paiement…' : 'Paiement non finalisé',
      page === 'success'
        ? (q.get('mode') === 'test'
            ? 'Mode test : MonCash Sandbox n\'a pas de page de paiement. Le paiement simulé est vérifié auprès de Tranzak ; cette page se met à jour automatiquement.'
            : 'Nous attendons la confirmation du fournisseur. Cette page se met à jour automatiquement.')
        : 'Le paiement a été abandonné ou n\'est pas encore confirmé. S\'il n\'est pas effectué dans les 30 minutes, l\'opération sera annulée et vous devrez la recommencer. Aucun montant n\'est débité sans paiement.',
      detail);
    // Une seule vérification serveur auprès du fournisseur (utile si aucun webhook n'arrive)
    if (!verified) { verified = true; setTimeout(() => executeVerify(tx.id).then(refresh), 4000); }
  }
  async function executeVerify(id) {
    try { await sb.functions.invoke('execute-transaction', { body: { transaction_id: id, action: 'verify' } }); } catch (e) { /* le webhook reste la référence */ }
  }
  await refresh();
  watchTransactions(() => refresh());
}

// Lien temporaire (2 minutes) vers un fichier privé
async function openProof(path) {
  const { data, error } = await sb.storage.from('proofs').createSignedUrl(path, 120);
  if (error) return toast(error.message, true);
  window.open(data.signedUrl, '_blank', 'noopener');
}

async function logout() { await sb.auth.signOut(); location.replace('login.html'); }

// Vérifie la session, charge le profil, affiche la navigation.
// Le rôle vient de la base (jamais du navigateur) ; la sécurité réelle est assurée par RLS.
async function initPage({ staffOnly = false } = {}) {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) { location.replace('login.html'); return never(); }
  const { data: profile } = await sb.from('profiles').select('*').eq('id', session.user.id).single();
  if (!profile) { await sb.auth.signOut(); location.replace('login.html'); return never(); }

  const isStaff = ['super_admin', 'admin'].includes(profile.role);
  const isSuper = profile.role === 'super_admin';
  if (profile.account_status !== 'active') {
    document.body.innerHTML = `<main class="auth"><div class="card"><h2>Compte suspendu</h2>
      <p class="muted">Votre compte est suspendu. Contactez MKM FINANCE.</p>
      <button onclick="logout()">Se déconnecter</button></div></main>`;
    return never();
  }
  if (staffOnly && !isStaff) { location.replace('dashboard.html'); return never(); }

  renderAppNav(profile, isStaff);
  renderFooter(true, isStaff);
  // Session expirée ou déconnexion depuis un autre onglet : retour à la connexion
  sb.auth.onAuthStateChange(event => { if (event === 'SIGNED_OUT') location.replace('login.html'); });
  return { profile, isStaff, isSuper };
}

// ---------- Navigation (toutes les pages) ----------
const ICON_PATHS = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/>',
  plus: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  login: '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/>',
  menu: '<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>',
  home: '<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>',
  chevron: '<polyline points="6 9 12 15 18 9"/>',
  layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  down: '<circle cx="12" cy="12" r="10"/><polyline points="8 12 12 16 16 12"/><line x1="12" y1="8" x2="12" y2="16"/>',
  up: '<circle cx="12" cy="12" r="10"/><polyline points="16 12 12 8 8 12"/><line x1="12" y1="16" x2="12" y2="8"/>',
  refresh: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
  repeat: '<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
  hex: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  eye: '<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
  zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  arrow: '<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>',
};
// Effet de survol : halo circulaire doré qui suit la souris + coins qui s'arrondissent (voir .spot dans style.css)
function enableSpotlight(selector) {
  $$(selector).forEach(el => {
    el.classList.add('spot');
    el.addEventListener('pointermove', e => {
      const r = el.getBoundingClientRect();
      el.style.setProperty('--mx', `${e.clientX - r.left}px`);
      el.style.setProperty('--my', `${e.clientY - r.top}px`);
    });
  });
}
// Remplit les éléments <span data-icon="nom"> des pages statiques
function fillIcons(root = document, size = 22) {
  $$('[data-icon]', root).forEach(el => { el.innerHTML = icon(el.dataset.icon, Number(el.dataset.size) || size); });
}
function icon(name, size = 18) {
  return `<svg class="ico" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ''}</svg>`;
}
function currentPage() { return location.pathname.split('/').pop() || 'index.html'; }

function buildHeader({ logoHref, links, right }) {
  const page = currentPage();
  const header = document.createElement('header');
  header.className = 'topbar';
  header.innerHTML = `<div class="inner">
    <a class="logo" href="${logoHref}"><span class="mark">MKM</span><span class="logo-text">MKM <span>FINANCE</span></span></a>
    <nav class="nav" id="main-nav" aria-label="Navigation principale">
      ${links.map(l => {
        const on = page === l.href;
        return `<a href="${l.href}" class="${on ? 'active' : ''}" ${on ? 'aria-current="page"' : ''}>${icon(l.icon)}<span>${l.label}</span></a>`;
      }).join('')}
    </nav>
    <div class="topbar-right"><div class="right-slot">${right}</div>
      <button class="icon-btn menu-btn" type="button" aria-label="Ouvrir le menu" aria-expanded="false" aria-controls="main-nav">${icon('menu', 22)}</button>
    </div></div>`;
  document.body.prepend(header);
  const menuBtn = $('.menu-btn', header), nav = $('#main-nav', header);
  menuBtn.onclick = () => {
    const open = nav.classList.toggle('open');
    menuBtn.setAttribute('aria-expanded', String(open));
    menuBtn.setAttribute('aria-label', open ? 'Fermer le menu' : 'Ouvrir le menu');
  };
  return header;
}

// Barre de l'espace connecté : pages + bouton compte (icône personne) avec menu
function renderAppNav(profile, isStaff) {
  const links = [
    { href: 'dashboard.html', icon: 'grid', label: 'Tableau de bord' },
    { href: 'new.html', icon: 'plus', label: 'Nouvelle opération' },
    { href: 'history.html', icon: 'clock', label: 'Historique' },
  ];
  if (isStaff) links.push({ href: 'admin.html', icon: 'shield', label: 'Administration' });
  const name = profile.full_name || profile.email;
  const header = buildHeader({
    logoHref: isStaff ? 'admin.html' : 'dashboard.html',
    links,
    right: `<div class="account">
      <button class="account-btn ${currentPage() === 'account.html' ? 'active' : ''}" type="button" aria-haspopup="menu" aria-expanded="false" aria-label="Mon compte">
        <span class="avatar">${icon('user', 18)}</span>
        <span class="account-name">${esc(name)}</span>${icon('chevron', 16)}
      </button>
      <div class="account-menu" role="menu" hidden>
        <div class="account-head"><span class="avatar lg">${icon('user', 22)}</span>
          <div><b>${esc(name)}</b><div class="muted">${esc(profile.email)}</div><span class="badge">${esc(ROLES[profile.role])}</span></div></div>
        <a href="account.html" role="menuitem">${icon('user')} Mon compte</a>
        <a href="dashboard.html" role="menuitem">${icon('grid')} Tableau de bord</a>
        ${isStaff ? `<a href="admin.html" role="menuitem">${icon('shield')} Administration</a>` : ''}
        <button type="button" role="menuitem" class="logout-item">${icon('logout')} Déconnexion</button>
      </div></div>`,
  });
  const btn = $('.account-btn', header), menu = $('.account-menu', header);
  const close = () => { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.onclick = e => {
    e.stopPropagation();
    menu.hidden = !menu.hidden;
    btn.setAttribute('aria-expanded', String(!menu.hidden));
  };
  document.addEventListener('click', e => { if (!e.target.closest('.account')) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  $('.logout-item', header).onclick = logout;
}

// Barre des pages publiques (accueil, connexion) : s'adapte si l'utilisateur est déjà connecté
async function initPublicPage() {
  const links = [
    { href: 'index.html', icon: 'home', label: 'Accueil' },
    { href: 'index.html#services', icon: 'layers', label: 'Services' },
    { href: 'index.html#fonctionnement', icon: 'clock', label: 'Fonctionnement' },
  ];
  // Affichage immédiat en mode visiteur (pas de saut de page), puis adaptation si connecté
  const header = buildHeader({ logoHref: 'index.html', links, right:
    `<a class="btn ghost sm" href="login.html">${icon('login', 16)} Connexion</a>
     <a class="btn sm signup-btn" href="login.html#signup">Créer un compte</a>` });
  let footer = renderFooter(false, false);
  let session = null;
  try { session = (await sb.auth.getSession()).data.session; } catch (e) { /* hors ligne : reste en mode visiteur */ }
  if (session) {
    $('.right-slot', header).innerHTML =
      `<a class="btn sm" href="dashboard.html">${icon('grid', 16)} Mon espace</a>
       <a class="account-btn icon-only" href="account.html" aria-label="Mon compte" title="Mon compte"><span class="avatar">${icon('user', 18)}</span></a>`;
    footer.remove();
    footer = renderFooter(true, false);
  }
  return session;
}

// Pied de page avec liens vers toutes les pages
function renderFooter(isAuth, isStaff) {
  const columns = isAuth
    ? [
        ['Mon espace', [['dashboard.html', 'Tableau de bord'], ['new.html', 'Nouvelle opération'], ['history.html', 'Historique'],
                        ...(isStaff ? [['admin.html', 'Administration']] : [])]],
        ['Compte', [['account.html', 'Mon compte'], ['index.html', 'Accueil'], ['index.html#faq', 'Questions fréquentes']]],
      ]
    : [
        ['Découvrir', [['index.html', 'Accueil'], ['index.html#services', 'Services'], ['index.html#fonctionnement', 'Fonctionnement'],
                       ['index.html#faq', 'Questions fréquentes']]],
        ['Compte', [['login.html', 'Connexion'], ['login.html#signup', 'Créer un compte']]],
      ];
  columns.push(['Légal', [['conditions.html', 'Conditions d\'utilisation'], ['confidentialite.html', 'Confidentialité']]]);

  const footer = document.createElement('footer');
  footer.className = 'site-footer';
  footer.innerHTML = `
    <div class="footer-top">
      <div class="footer-brand">
        <a class="logo" href="index.html"><span class="mark">MKM</span><span class="logo-text">MKM <span>FINANCE</span></span></a>
        <p>Dépôts, recharges, transferts et retraits — Wise, Meru, brokers, banques et cryptomonnaies — suivis de bout en bout.</p>
        <div class="footer-badges">
          <span>${icon('lock', 14)} Données protégées</span>
          <span>${icon('clock', 14)} Délai cible 12 h</span>
          <span>${icon('shield', 14)} Aucun mot de passe tiers</span>
        </div>
      </div>
      ${columns.map(([title, links]) => `
        <nav class="footer-col" aria-label="${esc(title)}">
          <h4>${esc(title)}</h4>
          ${links.map(([h, l]) => `<a href="${h}">${l}</a>`).join('')}
        </nav>`).join('')}
    </div>
    <div class="footer-bottom">
      <span>© ${new Date().getFullYear()} MKM FINANCE. Tous droits réservés. · MVP 1.0</span>
      <button type="button" class="to-top" aria-label="Revenir en haut de la page">Haut de page ${icon('up', 16)}</button>
    </div>`;
  document.body.appendChild(footer);
  $('.to-top', footer).onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });
  return footer;
}

// Rafraîchit la page en direct quand une transaction visible change (Realtime + RLS)
function watchTransactions(onChange, filter) {
  const opts = { event: '*', schema: 'public', table: 'transactions' };
  if (filter) opts.filter = filter;
  sb.channel('tx-' + Math.random().toString(36).slice(2)).on('postgres_changes', opts, onChange).subscribe();
}

// Bouton « œil » pour afficher / masquer chaque champ mot de passe de la page
const EYE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 19c-7 0-11-7-11-7a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 7 11 7a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
function addPasswordToggles(root = document) {
  $$('input[type=password]', root).forEach(input => {
    if (input.closest('.pw-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'pw-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pw-toggle';
    const set = shown => {
      input.type = shown ? 'text' : 'password';
      btn.innerHTML = shown ? EYE_OFF_ICON : EYE_ICON;
      btn.setAttribute('aria-label', shown ? 'Masquer le mot de passe' : 'Afficher le mot de passe');
      btn.setAttribute('aria-pressed', String(shown));
    };
    set(false);
    btn.onclick = () => { set(input.type === 'password'); input.focus(); };
    wrap.appendChild(btn);
  });
}
addPasswordToggles();

// Mobile : chaque cellule de tableau reçoit l'intitulé de sa colonne (data-label),
// pour que le CSS affiche les lignes sous forme de cartes sur petit écran.
function labelTables(root = document) {
  $$('table', root).forEach(table => {
    const heads = $$('thead th', table).map(th => th.textContent.trim());
    if (!heads.length) return;
    $$('tbody tr', table).forEach(tr => {
      [...tr.children].forEach((td, i) => {
        if (td.colSpan > 1) { td.classList.add('full'); return; }
        if (heads[i] && td.dataset.label !== heads[i]) td.dataset.label = heads[i];
      });
    });
  });
}
labelTables();
new MutationObserver(muts => {
  if (muts.some(m => m.target.closest && m.target.closest('tbody'))) labelTables();
}).observe(document.body, { childList: true, subtree: true });
