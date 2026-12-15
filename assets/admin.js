// MKM FINANCE — panneau d'administration
// Les droits réels sont vérifiés par la base (RLS + fonctions). Ici : affichage et formulaires.
let ctx;
const D = { profiles: [], txs: [], services: [], methods: [], networks: [], fees: [], settings: {}, logs: [] };
const byId = (list, id) => list.find(x => x.id === id);
const userLabel = id => { const p = byId(D.profiles, id); return p ? `${esc(p.full_name || '—')}<div class="muted">${esc(p.email)}</div>` : '—'; };
const serviceName = id => byId(D.services, id)?.name || '—';
const onOff = v => v ? '<span class="badge on">Actif</span>' : '<span class="badge off">Inactif</span>';

// ---------- Onglets ----------
function showTab(name) {
  if (!$('#tab-' + name)) name = 'dashboard';
  $$('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach(s => s.classList.toggle('hidden', s.id !== 'tab-' + name));
  history.replaceState(null, '', '#' + name);
}
$$('#tabs button').forEach(b => b.onclick = () => showTab(b.dataset.tab));

// ---------- Chargement ----------
async function load() {
  const [profiles, txs, services, methods, networks, fees, settings, logs] = await Promise.all([
    query(sb.from('profiles').select('*').order('created_at', { ascending: false })),
    query(sb.from('transactions').select('*').order('created_at', { ascending: false }).limit(2000)),
    query(sb.from('services').select('*').order('name')),
    query(sb.from('payment_methods').select('*').order('created_at')),
    query(sb.from('crypto_networks').select('*').order('asset_code')),
    query(sb.from('fee_settings').select('*').order('created_at')),
    loadSettings(),
    query(sb.from('transaction_logs').select('*').is('transaction_id', null).order('created_at', { ascending: false }).limit(150)),
  ]);
  Object.assign(D, { profiles, txs, services, methods, networks, fees, settings, logs });
  renderAll();
  $('#updated').textContent = 'Mis à jour à ' + new Date().toLocaleTimeString('fr-FR');
}
function renderAll() {
  renderDashboard(); fillFilters(); renderTransactions(); renderUsers();
  renderServices(); renderFees(); renderSettings();
  $$('.super').forEach(b => b.classList.toggle('hidden', !ctx.isSuper));
}

// ---------- Tableau de bord ----------
function renderDashboard() {
  const t = D.txs, today = new Date(); today.setHours(0, 0, 0, 0);
  const open = t.filter(x => OPEN_STATUSES.includes(x.status));
  const late = open.filter(x => deadlineInfo(x).late);
  const done = t.filter(x => x.status === 'COMPLETED');
  const count = (...s) => t.filter(x => s.includes(x.status)).length;
  const kpi = (label, value, cls = '') => `<div class="stat ${cls}"><div class="label">${label}</div><div class="value">${value}</div></div>`;
  const htgTotal = done.reduce((a, x) => a + Number(x.amount) * Number(x.exchange_rate || 0), 0);

  $('#kpis').innerHTML = [
    kpi('Volume terminé (≈ HTG)', fmt(htgTotal, 'HTG'), 'gold'),
    kpi('Clients', D.profiles.filter(p => p.role === 'client').length),
    kpi('Demandes du jour', t.filter(x => new Date(x.created_at) >= today).length),
    kpi('En attente', count('PENDING', 'UNDER_REVIEW')),
    kpi('En traitement', count('PROCESSING')),
    kpi('Terminées', done.length),
    kpi('Échouées / refusées', count('FAILED', 'REJECTED')),
    kpi('Délai dépassé', late.length, late.length ? 'alert' : ''),
  ].join('');

  const soon = open.filter(x => deadlineInfo(x).cls).sort((a, b) => new Date(a.deadline_at) - new Date(b.deadline_at));
  $('#alerts').innerHTML = soon.slice(0, 10).map(x => {
    const d = deadlineInfo(x);
    const why = x.status === 'PROCESSING' && x.processing_mode !== 'manual' ? 'bloquée chez le fournisseur / réseau ?' : 'intervention Admin nécessaire';
    return `<div class="notice ${d.late ? 'bad' : ''}"><a href="transaction.html?id=${x.id}&from=admin" class="mono"><b>${esc(x.reference)}</b></a>
      — ${esc(STATUS[x.status])} · ${esc(OPS[x.transaction_type])} ${fmt(x.amount, x.currency)} · ${esc(d.text)} · ${why}</div>`;
  }).join('') + (soon.length > 10 ? `<p class="muted">+ ${soon.length - 10} autres alertes dans l'onglet Transactions.</p>` : '');

  const cur = {};
  done.forEach(x => {
    const c = (cur[x.currency] ||= { vol: 0, htg: 0, fee: 0, ext: 0, absorbed: 0 });
    c.vol += +x.amount; c.htg += +x.amount * +(x.exchange_rate || 0); c.fee += +x.fee_amount; c.ext += +x.external_fee_amount;
    if (x.external_fee_absorbed) c.absorbed += +x.external_fee_amount;
  });
  $('#by-currency').innerHTML = Object.entries(cur).map(([c, v]) => `<tr><td><b>${esc(c)}</b></td><td>${fmt(v.vol, c)}</td>
    <td>${fmt(v.htg, 'HTG')}</td><td>${fmt(v.fee, c)}</td>
    <td>${fmt(v.ext, c)}${v.absorbed ? `<div class="muted">dont ${fmt(v.absorbed, c)} supportés par MKM</div>` : ''}</td></tr>`).join('')
    || '<tr><td colspan="5" class="empty">Aucune opération terminée.</td></tr>';

  const svc = {};
  done.forEach(x => { const s = (svc[x.service_id] ||= { n: 0, htg: 0 }); s.n++; s.htg += +x.amount * +(x.exchange_rate || 0); });
  $('#by-service').innerHTML = Object.entries(svc).sort((a, b) => b[1].htg - a[1].htg)
    .map(([id, v]) => `<tr><td>${esc(serviceName(id))}</td><td>${v.n}</td><td>${fmt(v.htg, 'HTG')}</td></tr>`).join('')
    || '<tr><td colspan="3" class="empty">Aucune opération terminée.</td></tr>';
}

// ---------- Transactions ----------
function fillFilters() {
  const fill = (sel, items) => {
    const keep = $(sel).value, first = $(sel).dataset.base ||= $(sel).innerHTML;
    $(sel).innerHTML = first + items.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
    $(sel).value = keep;
  };
  fill('#t-status', Object.entries(STATUS));
  fill('#t-type', Object.entries(OPS));
  fill('#t-service', D.services.map(s => [s.id, s.name]));
  fill('#t-currency', [...new Set(D.txs.map(x => x.currency))].sort().map(c => [c, c]));
}
function renderTransactions() {
  const q = $('#t-search').value.trim().toLowerCase();
  const st = $('#t-status').value, ty = $('#t-type').value, sv = $('#t-service').value, cu = $('#t-currency').value;
  const list = D.txs.filter(x => {
    if (st === 'OPEN' ? !OPEN_STATUSES.includes(x.status) : st && x.status !== st) return false;
    if ((ty && x.transaction_type !== ty) || (sv && x.service_id !== sv) || (cu && x.currency !== cu)) return false;
    if (!q) return true;
    const p = byId(D.profiles, x.user_id) || {};
    return [x.reference, x.client_reference, x.provider_reference, p.email, p.full_name].some(v => (v || '').toLowerCase().includes(q));
  });
  $('#t-rows').innerHTML = list.map(x => `
    <tr class="link ${deadlineInfo(x).late ? 'late' : ''}" onclick="location.href='transaction.html?id=${x.id}&from=admin'">
      <td class="mono">${esc(x.reference)}</td><td>${userLabel(x.user_id)}</td>
      <td>${esc(OPS[x.transaction_type])}<div class="muted">${esc(serviceName(x.service_id))}</div></td>
      <td>${fmt(x.amount, x.currency)}<div class="muted">net ${fmt(x.net_amount, x.currency)}</div></td>
      <td>${x.fee_exempt ? '<span class="muted">exempté</span>' : fmt(x.fee_amount, x.currency)}</td>
      <td class="muted">${esc(MODES[x.processing_mode])}</td>
      <td>${statusBadge(x.status)}${deadlineHtml(x)}</td>
      <td class="muted">${fdate(x.created_at)}</td></tr>`).join('')
    || '<tr><td colspan="8" class="empty">Aucune transaction.</td></tr>';
}
['#t-search', '#t-status', '#t-type', '#t-service', '#t-currency'].forEach(s => $(s).addEventListener('input', renderTransactions));

// ---------- Utilisateurs ----------
function renderUsers() {
  const q = $('#u-search').value.trim().toLowerCase();
  const list = D.profiles.filter(p => !q || [p.full_name, p.email, p.phone].some(v => (v || '').toLowerCase().includes(q)));
  $('#u-rows').innerHTML = list.map(p => {
    const n = D.txs.filter(x => x.user_id === p.id).length;
    const editable = ctx.isSuper && p.id !== ctx.profile.id;
    const roleSel = editable ? `<select data-role="${p.id}">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${k === p.role ? 'selected' : ''}>${v}</option>`).join('')}</select>` : esc(ROLES[p.role]);
    const statSel = editable ? `<select data-status="${p.id}"><option value="active" ${p.account_status === 'active' ? 'selected' : ''}>Actif</option><option value="suspended" ${p.account_status === 'suspended' ? 'selected' : ''}>Suspendu</option></select>`
      : (p.account_status === 'active' ? '<span class="badge on">Actif</span>' : '<span class="badge off">Suspendu</span>');
    return `<tr><td>${esc(p.full_name || '—')}<div class="muted">${esc(p.email)}${p.phone ? ' · ' + esc(p.phone) : ''}</div></td>
      <td class="muted">${fdate(p.created_at)}</td>
      <td><a href="#" data-history="${esc(p.email)}">${n} demande(s)</a></td>
      <td>${roleSel}</td><td>${statSel}</td>
      <td>${editable ? `<button class="sm" data-save="${p.id}">Enregistrer</button>` : ''}</td></tr>`;
  }).join('') || '<tr><td colspan="6" class="empty">Aucun utilisateur.</td></tr>';

  $$('#u-rows [data-history]').forEach(a => a.onclick = e => {
    e.preventDefault(); $('#t-search').value = a.dataset.history; renderTransactions(); showTab('transactions');
  });
  $$('#u-rows [data-save]').forEach(b => b.onclick = async () => {
    const id = b.dataset.save, role = $(`[data-role="${id}"]`).value, status = $(`[data-status="${id}"]`).value;
    if (!confirm('Confirmer la modification de cet utilisateur ?')) return;
    try { await rpc('admin_set_user', { p_user: id, p_role: role, p_status: status }); toast('Utilisateur mis à jour'); load(); }
    catch (e) { toast(e.message, true); }
  });
}
$('#u-search').addEventListener('input', renderUsers);

// ---------- Formulaire générique (services, moyens, réseaux, frais) ----------
function openForm(title, fields, values, onSave) {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  const input = f => {
    const v = values[f.key];
    if (f.type === 'checkbox') return `<label class="check"><input type="checkbox" name="${f.key}" ${v ? 'checked' : ''}> ${f.label}</label>`;
    if (f.type === 'checks') return `<label>${f.label}</label><div class="check-list">${f.options.map(([o, l]) =>
      `<label class="check"><input type="checkbox" name="${f.key}" value="${esc(o)}" ${(v || []).includes(o) ? 'checked' : ''}> ${esc(l)}</label>`).join('')}</div>`;
    const lbl = `<label>${f.label}</label>`;
    if (f.type === 'select') return lbl + `<select name="${f.key}">${f.options.map(([o, l]) => `<option value="${esc(o)}" ${String(v ?? '') === String(o) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    if (f.type === 'textarea') return lbl + `<textarea name="${f.key}" rows="3">${esc(v)}</textarea>`;
    return lbl + `<input name="${f.key}" type="${f.type || 'text'}" ${f.type === 'number' ? 'step="any"' : ''} value="${esc(v)}" ${f.required ? 'required' : ''}>`
      + (f.hint ? `<div class="hint">${f.hint}</div>` : '');
  };
  bg.innerHTML = `<form class="modal"><h2>${esc(title)}</h2>${fields.map(input).join('')}
    <p class="actions" style="margin-top:18px"><button type="submit">Enregistrer</button><button type="button" class="ghost" data-close>Annuler</button></p></form>`;
  document.body.appendChild(bg);
  const close = () => bg.remove();
  $('[data-close]', bg).onclick = close;
  bg.onclick = e => e.target === bg && close();
  $('form', bg).onsubmit = async e => {
    e.preventDefault();
    const out = {};
    fields.forEach(f => {
      const els = $$(`[name="${f.key}"]`, bg);
      if (f.type === 'checkbox') out[f.key] = els[0].checked;
      else if (f.type === 'checks') out[f.key] = els.filter(x => x.checked).map(x => x.value);
      else if (f.type === 'number') out[f.key] = els[0].value === '' ? null : Number(els[0].value);
      else out[f.key] = els[0].value.trim() === '' ? null : els[0].value.trim();
    });
    try { await onSave(out); close(); toast('Enregistré'); load(); }
    catch (err) { toast(err.message, true); }
  };
}
async function saveRow(table, id, row) {
  if (id) await query(sb.from(table).update(row).eq('id', id));
  else await query(sb.from(table).insert(row));
}
const editBtn = (kind, id) => ctx.isSuper ? `<button class="ghost sm" data-edit="${kind}" data-id="${id}">Modifier</button>` : '';
const currencyList = s => (s || '').split(/[\s,;]+/).map(c => c.toUpperCase()).filter(Boolean);

// ---------- Services, moyens, réseaux ----------
function serviceForm(s = {}) {
  openForm(s.id ? 'Modifier le service' : 'Nouveau service', [
    { key: 'name', label: 'Nom', required: true },
    { key: 'slug', label: 'Identifiant (slug)', required: true, hint: 'minuscules et tirets, ex : wise' },
    { key: 'category', label: 'Catégorie', type: 'select', options: Object.entries(CATEGORIES) },
    { key: 'description', label: 'Description', type: 'textarea' },
    { key: 'supported_operations', label: 'Opérations disponibles', type: 'checks', options: Object.entries(OPS) },
    { key: 'currencies', label: 'Devises (séparées par des virgules)', required: true, hint: 'Chaque devise doit avoir un taux dans Paramètres.' },
    { key: 'processing_mode', label: 'Mode de traitement', type: 'select', options: Object.entries(MODES) },
    { key: 'crypto_network_id', label: 'Réseau crypto', type: 'select', options: [['', 'Aucun (service non crypto)'], ...D.networks.map(n => [n.id, `${n.asset_code} · ${n.network_name}`])] },
    { key: 'min_amount', label: 'Minimum (USD équivalent, vide = minimum global)', type: 'number' },
    { key: 'max_amount', label: 'Maximum (USD équivalent, vide = aucun)', type: 'number' },
    { key: 'is_active', label: 'Service actif', type: 'checkbox' },
  ], { is_active: true, processing_mode: 'manual', ...s, currencies: (s.supported_currencies || []).join(', ') }, async v => {
    const row = { ...v, slug: (v.slug || '').toLowerCase(), supported_currencies: currencyList(v.currencies) };
    delete row.currencies;
    const unknown = row.supported_currencies.filter(c => c !== 'HTG' && !(D.settings.exchange_rates || {})[c]);
    if (unknown.length) throw new Error('Taux manquant pour : ' + unknown.join(', ') + ' (onglet Paramètres)');
    if (!row.supported_operations.length) throw new Error('Choisissez au moins une opération');
    await saveRow('services', s.id, row);
  });
}
function methodForm(m = {}) {
  openForm(m.id ? 'Modifier le moyen de dépôt' : 'Nouveau moyen de dépôt', [
    { key: 'service_id', label: 'Service', type: 'select', options: D.services.map(s => [s.id, s.name]) },
    { key: 'method_name', label: 'Nom (ex : Virement Unibank, Adresse USDT testnet)', required: true },
    { key: 'currency', label: 'Devise', required: true },
    { key: 'instructions', label: 'Instructions affichées au client', type: 'textarea' },
    { key: 'is_active', label: 'Actif', type: 'checkbox' },
  ], { is_active: true, ...m }, v => saveRow('payment_methods', m.id, { ...v, currency: (v.currency || '').toUpperCase() }));
}
function networkForm(n = {}) {
  openForm(n.id ? 'Modifier le réseau' : 'Nouveau réseau crypto', [
    { key: 'asset_code', label: 'Actif (ex : USDT)', required: true },
    { key: 'network_name', label: 'Réseau (ex : TRC20)', required: true },
    { key: 'chain_id', label: 'Chain ID (optionnel)' },
    { key: 'contract_address', label: 'Adresse du contrat (source officielle uniquement)' },
    { key: 'decimals', label: 'Décimales', type: 'number' },
    { key: 'confirmations_required', label: 'Confirmations requises', type: 'number' },
    { key: 'address_pattern', label: 'Format d\'adresse (expression régulière)' },
    { key: 'is_testnet', label: 'Testnet', type: 'checkbox' },
    { key: 'is_active', label: 'Actif', type: 'checkbox' },
  ], { is_testnet: true, is_active: true, decimals: 8, confirmations_required: 1, ...n },
  v => saveRow('crypto_networks', n.id, { ...v, asset_code: (v.asset_code || '').toUpperCase() }));
}
function renderServices() {
  $('#s-rows').innerHTML = D.services.map(s => `<tr>
    <td><b>${esc(s.name)}</b><div class="muted">${esc(CATEGORIES[s.category])} · ${esc(s.slug)}</div></td>
    <td>${s.supported_operations.map(o => esc(OPS[o])).join(', ')}</td>
    <td>${esc(s.supported_currencies.join(', '))}</td><td>${esc(MODES[s.processing_mode])}</td>
    <td class="muted">${s.min_amount ?? 'global'} / ${s.max_amount ?? '—'}</td>
    <td>${onOff(s.is_active)}</td><td>${editBtn('service', s.id)}</td></tr>`).join('');
  $('#m-rows').innerHTML = D.methods.map(m => `<tr>
    <td>${esc(serviceName(m.service_id))}</td><td>${esc(m.method_name)}</td><td>${esc(m.currency)}</td>
    <td class="muted" style="white-space:pre-line;max-width:320px">${esc(m.instructions)}</td>
    <td>${onOff(m.is_active)}</td><td>${editBtn('method', m.id)}</td></tr>`).join('')
    || '<tr><td colspan="6" class="empty">Aucun moyen de dépôt configuré.</td></tr>';
  $('#n-rows').innerHTML = D.networks.map(n => `<tr>
    <td><b>${esc(n.asset_code)}</b></td><td>${esc(n.network_name)}${n.chain_id ? `<div class="muted">chain ${esc(n.chain_id)}</div>` : ''}</td>
    <td class="mono">${esc(n.contract_address || '—')}</td><td>${n.confirmations_required}</td>
    <td>${n.is_testnet ? '<span class="badge s-PENDING">Testnet</span>' : '<span class="badge s-REJECTED">Production</span>'}</td>
    <td>${onOff(n.is_active)}</td><td>${editBtn('network', n.id)}</td></tr>`).join('');
}
$('#add-service').onclick = () => serviceForm();
$('#add-method').onclick = () => D.services.length ? methodForm() : toast('Créez d\'abord un service', true);
$('#add-network').onclick = () => networkForm();

// ---------- Frais ----------
function feeForm(f = {}) {
  openForm(f.id ? 'Modifier la règle' : 'Nouvelle règle de frais', [
    { key: 'service_id', label: 'Service', type: 'select', options: [['', 'Tous les services'], ...D.services.map(s => [s.id, s.name])] },
    { key: 'transaction_type', label: 'Opération', type: 'select', options: [['', 'Toutes les opérations'], ...Object.entries(OPS)] },
    { key: 'percentage_fee', label: 'Frais MKM en %', type: 'number', required: true },
    { key: 'fixed_fee', label: 'Frais MKM fixe', type: 'number', required: true },
    { key: 'external_fee', label: 'Frais externe connu (réseau / prestataire)', type: 'number', required: true },
    { key: 'currency', label: 'Devise des montants fixes', required: true },
    { key: 'is_active', label: 'Règle active', type: 'checkbox' },
  ], { percentage_fee: 0, fixed_fee: 0, external_fee: 0, currency: 'USD', is_active: true, ...f },
  v => saveRow('fee_settings', f.id, { ...v, currency: (v.currency || 'USD').toUpperCase() }));
}
function renderFees() {
  $('#f-rows').innerHTML = D.fees.map(f => `<tr>
    <td>${f.service_id ? esc(serviceName(f.service_id)) : '<span class="muted">Tous</span>'}</td>
    <td>${f.transaction_type ? esc(OPS[f.transaction_type]) : '<span class="muted">Toutes</span>'}</td>
    <td>${Number(f.percentage_fee)} %</td><td>${fmt(f.fixed_fee, f.currency)}</td><td>${fmt(f.external_fee, f.currency)}</td>
    <td>${esc(f.currency)}</td><td>${onOff(f.is_active)}</td><td>${editBtn('fee', f.id)}</td></tr>`).join('')
    || '<tr><td colspan="8" class="empty">Aucune règle : aucun frais ne sera appliqué.</td></tr>';
}
$('#add-fee').onclick = () => feeForm();

// Boutons « Modifier » (délégation)
document.addEventListener('click', e => {
  const b = e.target.closest('[data-edit]');
  if (!b) return;
  const id = b.dataset.id;
  ({ service: () => serviceForm(byId(D.services, id)), method: () => methodForm(byId(D.methods, id)),
     network: () => networkForm(byId(D.networks, id)), fee: () => feeForm(byId(D.fees, id)) })[b.dataset.edit]();
});

// ---------- Paramètres ----------
let draftRates = {};
function renderSettings() {
  const s = D.settings;
  $('#st-min').value = s.min_amount_usd ?? 10;
  $('#st-hours').value = s.deadline_hours ?? 12;
  $('#st-alert').value = s.alert_before_minutes ?? 120;
  $('#st-absorb').checked = !!s.super_admin_absorbs_external_fees;
  draftRates = { ...(s.exchange_rates || {}) };
  renderRates();
  $('#rates-at').textContent = 'Dernière mise à jour des taux : ' + fdate(s.exchange_rates_at) + '. Chaque demande enregistre le taux et son horodatage.';
  $$('#settings-form input').forEach(i => (i.disabled = !ctx.isSuper));

  $('#journal').innerHTML = D.logs.map(l => {
    const who = byId(D.profiles, l.actor_id);
    const m = l.metadata || {};
    let detail = esc(l.description || '');
    if (m.table && m.new) detail += ` · ${esc(m.new.name || m.new.setting_key || m.new.method_name || m.new.network_name || '')}`;
    if (m.new_role) detail += ` · rôle ${esc(m.old_role)} → ${esc(m.new_role)}, statut ${esc(m.old_status)} → ${esc(m.new_status)}`;
    return `<tr><td class="muted">${fdate(l.created_at)}</td><td>${esc(who?.email || 'système')}</td><td class="mono">${esc(l.action)}</td><td>${detail}</td></tr>`;
  }).join('') || '<tr><td colspan="4" class="empty">Aucune action.</td></tr>';
}
function renderRates() {
  $('#rates').innerHTML = Object.entries(draftRates).filter(([c]) => c !== 'HTG').map(([c, v]) =>
    `<div><label>1 ${esc(c)} =</label><input type="number" step="any" min="0" data-rate="${esc(c)}" value="${v}" ${ctx.isSuper ? '' : 'disabled'}></div>`).join('');
}
$('#add-cur').onclick = () => {
  const c = $('#new-cur').value.trim().toUpperCase();
  if (!/^[A-Z0-9]{2,10}$/.test(c)) return toast('Code de devise invalide', true);
  $$('[data-rate]').forEach(i => (draftRates[i.dataset.rate] = Number(i.value)));
  draftRates[c] = draftRates[c] || 0; $('#new-cur').value = ''; renderRates();
};
$('#settings-form').onsubmit = async e => {
  e.preventDefault();
  const rates = { HTG: 1 };
  for (const i of $$('[data-rate]')) {
    const v = Number(i.value);
    if (!(v > 0)) return toast(`Taux invalide pour ${i.dataset.rate}`, true);
    rates[i.dataset.rate] = v;
  }
  const changes = {
    min_amount_usd: Number($('#st-min').value), deadline_hours: Math.round(Number($('#st-hours').value)),
    alert_before_minutes: Math.round(Number($('#st-alert').value)), super_admin_absorbs_external_fees: $('#st-absorb').checked,
    exchange_rates: rates,
  };
  try {
    for (const [key, value] of Object.entries(changes)) {
      if (JSON.stringify(D.settings[key]) === JSON.stringify(value)) continue;   // n'écrit (et ne journalise) que ce qui change
      await query(sb.from('admin_settings').update({ setting_value: value }).eq('setting_key', key));
    }
    toast('Paramètres enregistrés'); load();
  } catch (err) { toast(err.message, true); }
};

// ---------- Démarrage ----------
$('#refresh').onclick = () => load().catch(e => toast(e.message, true));
(async () => {
  ctx = await initPage({ staffOnly: true });
  showTab(location.hash.slice(1) || 'dashboard');
  await load().catch(e => toast(e.message, true));
  let timer;
  watchTransactions(() => { clearTimeout(timer); timer = setTimeout(() => load().catch(() => {}), 800); });
  setInterval(() => load().catch(() => {}), 60000);
})();
