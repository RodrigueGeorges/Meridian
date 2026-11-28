// <meridian-checkout> : l'écran de paiement prêt à poser dans une caisse web, une borne ou une app Electron.
// Aucune dépendance. Deux modes :
//   mode="connect" : le catalogue du pays de la caisse, l'ouverture de compte chez le PSP et le branchement en un clic.
//   mode="pay"     : encaisser un montant, suivre le paiement jusqu'à son issue réelle, afficher le résultat.
//
// Attributs : base-url, pos-id, mode, amount (unités mineures : 2450 = 24,50 €), reference, lang (fr | en), api-key.
// Sécurité : api-key sert au mode test ou à l'agent local du magasin. En production, pointez base-url vers votre
// serveur, qui ajoute la clé : sans api-key, le composant appelle base-url sans en-tête d'autorisation.
// Événements : meridian-connected { posId, moduleId }, meridian-result { payment, receipt? }.
// Règle : une absence de réponse n'est jamais un échec. On redemande l'état avec la même référence (sans double débit).

const FINAL = new Set(['authorized', 'declined', 'cancelled', 'failed']);
const T = {
  fr: {
    loading: 'Chargement…', choose: 'Choisissez votre solution de paiement', bundle: 'Tout-en-un', keep: 'Je garde ma banque',
    acquiring: 'Acquisition seule', open: 'Ouvrir un compte', connect: 'Brancher', connected: 'Branché', current: 'Actuel',
    noPrice: 'Prix sur devis', source: 'Prix public relevé le', configTitle: 'Brancher', save: 'Brancher cette caisse', back: 'Retour',
    done: 'C’est branché : les prochains paiements de cette caisse passent par', pay: 'Encaisser', pending: 'Paiement en cours sur le terminal…',
    reconnect: 'Connexion perdue : nous retrouvons l’issue du paiement, rien n’est débité deux fois.', cancel: 'Annuler',
    authorized: 'Paiement accepté', declined: 'Paiement refusé', cancelled: 'Paiement annulé', failed: 'Le paiement n’a pas abouti, aucun débit',
    again: 'Nouveau paiement', error: 'Erreur', planned: 'Bientôt', external: 'Avec votre banque', none: 'Aucune offre pour ce pays.',
  },
  en: {
    loading: 'Loading…', choose: 'Choose your payment provider', bundle: 'All-in-one', keep: 'Keep my bank',
    acquiring: 'Acquiring only', open: 'Open an account', connect: 'Connect', connected: 'Connected', current: 'Current',
    noPrice: 'Price on request', source: 'Public price checked on', configTitle: 'Connect', save: 'Connect this till', back: 'Back',
    done: 'Connected: this till’s next payments go through', pay: 'Charge', pending: 'Payment in progress on the terminal…',
    reconnect: 'Connection lost: we are retrieving the outcome, nothing is charged twice.', cancel: 'Cancel',
    authorized: 'Payment accepted', declined: 'Payment declined', cancelled: 'Payment cancelled', failed: 'The payment did not go through, nothing was charged',
    again: 'New payment', error: 'Error', planned: 'Coming soon', external: 'Through your bank', none: 'No offer for this country.',
  },
};

const CSS = `
:host{all:initial;display:block;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#141833;--a:#4b48d8;--l:#e6e7f2;--m:#5b607a}
*{box-sizing:border-box}
.box{border:1px solid var(--l);border-radius:16px;padding:20px;background:#fff}
h2{font-size:18px;margin:0 0 14px;font-weight:600}
.list{display:grid;gap:10px}
.o{border:1px solid var(--l);border-radius:12px;padding:14px;display:grid;grid-template-columns:1fr auto;gap:6px 12px;align-items:center}
.o.cur{border-color:var(--a)}
.n{font-weight:600}.tag{white-space:nowrap;display:inline-block;font-size:12px;color:var(--a);background:#eef0ff;border-radius:99px;padding:2px 8px;margin-left:6px}
.p{color:var(--m);font-size:13px}.act{display:flex;gap:8px;grid-row:span 2}
button,a.b{font:inherit;font-weight:600;border-radius:10px;padding:9px 14px;border:1px solid var(--a);background:var(--a);color:#fff;cursor:pointer;text-decoration:none;display:inline-block}
button.g,a.b{background:#fff;color:var(--a)}button:disabled{opacity:.5;cursor:default}
button:focus-visible,a.b:focus-visible,input:focus-visible{outline:3px solid #a5a3ff;outline-offset:2px}
label{display:grid;gap:4px;margin:0 0 12px;font-size:13px;color:var(--m)}
input{font:inherit;padding:9px 10px;border:1px solid var(--l);border-radius:8px;color:#141833}
.amt{font-size:34px;font-weight:600;margin:4px 0 16px}
.st{min-height:24px;margin:12px 0;font-weight:600}.ok{color:#137a4b}.ko{color:#b42318}.wait{color:var(--m)}
.row{display:flex;gap:8px;flex-wrap:wrap}
@media (prefers-reduced-motion:no-preference){.wait::after{content:"";display:inline-block;width:10px;height:10px;margin-left:8px;border:2px solid var(--a);border-right-color:transparent;border-radius:50%;animation:r 1s linear infinite}}
@keyframes r{to{transform:rotate(360deg)}}
`;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export class MeridianCheckout extends HTMLElement {
  static get observedAttributes() { return ['mode', 'amount', 'pos-id', 'lang']; }

  constructor() {
    super();
    this.root = this.attachShadow({ mode: 'open' });
    /** Remplaçable pour passer par votre serveur (en-têtes, cookies). */
    this.fetch = (url, init) => fetch(url, init);
  }

  get t() { return T[this.getAttribute('lang') === 'en' ? 'en' : 'fr']; }
  get base() { return (this.getAttribute('base-url') ?? '').replace(/\/$/, ''); }
  get posId() { return this.getAttribute('pos-id') ?? ''; }
  get locale() { return this.getAttribute('lang') === 'en' ? 'en-GB' : 'fr-FR'; }

  connectedCallback() { this.render(); }
  attributeChangedCallback() { if (this.isConnected) this.render(); }

  async api(method, path, body) {
    const key = this.getAttribute('api-key');
    const res = await this.fetch(this.base + path, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      credentials: key ? 'omit' : 'include',
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(json.error?.message ?? res.statusText); e.status = res.status; throw e; }
    return json;
  }

  // Feuille construite (compatible avec une CSP stricte, style-src 'self') ; balise <style> en repli.
  shell(inner) {
    let style = '';
    if (!this.sheetDone) {
      try { const sh = new CSSStyleSheet(); sh.replaceSync(CSS); this.root.adoptedStyleSheets = [sh]; this.sheetDone = true; } catch { style = `<style>${CSS}</style>`; }
    }
    this.root.innerHTML = `${style}<div class="box" part="box">${inner}</div>`;
  }
  money(minor, currency) { return new Intl.NumberFormat(this.locale, { style: 'currency', currency }).format(minor / 100); }

  render() {
    if ((this.getAttribute('mode') ?? 'pay') === 'connect') this.renderConnect();
    else this.renderPay();
  }

  // ---------- Choisir et brancher le PSP ----------
  async renderConnect() {
    const t = this.t;
    this.shell(`<p class="st wait" role="status">${t.loading}</p>`);
    try {
      const [poses, catalogue] = await Promise.all([this.api('GET', '/v1/pos'), this.api('GET', '/v1/catalogue')]);
      const pos = poses.find((p) => p.id === this.posId);
      if (!pos) throw new Error(`pos-id inconnu : ${this.posId}`);
      this.pos = pos;
      const offers = catalogue.filter((o) => o.countries.includes(pos.country));
      const label = (o) => (o.roles.length === 2 ? t.bundle : o.roles[0] === 'acceptance' ? t.keep : t.acquiring);
      const price = (o) => {
        const l = o.pricing?.lines?.[0];
        if (!l) return t.noPrice;
        const parts = [l.rate != null ? `${String(l.rate).replace('.', this.locale.startsWith('fr') ? ',' : '.')} %` : '', l.fixed ? `+ ${this.money(Math.round(l.fixed * 100), pos.currency)}` : ''].filter(Boolean);
        const date = o.pricing.checkedAt ? ` · ${t.source} ${new Date(o.pricing.checkedAt).toLocaleDateString(this.locale)}` : '';
        return `${parts.join(' ')}${date}`;
      };
      const cards = offers.map((o) => {
        const can = o.module && (o.status === 'available' || o.status === 'preview');
        const cur = o.module && o.module === pos.primaryModule;
        return `<div class="o${cur ? ' cur' : ''}"><div><span class="n">${esc(o.name)}</span><span class="tag">${esc(label(o))}</span>${cur ? `<span class="tag">${t.current}</span>` : ''}</div>
          <div class="act">${o.account ? `<a class="b" href="${esc(o.account)}" target="_blank" rel="noopener">${t.open}</a>` : ''}
          ${can ? `<button type="button" data-m="${esc(o.module)}" data-n="${esc(o.name)}"${cur ? ' class="g"' : ''}>${cur ? t.connected : t.connect}</button>` : `<button type="button" disabled>${o.status === 'external' ? t.external : t.planned}</button>`}</div>
          <div class="p">${esc(price(o))}</div></div>`;
      }).join('');
      this.shell(`<h2>${t.choose}</h2><div class="list">${cards || `<p>${t.none}</p>`}</div>`);
      for (const b of this.root.querySelectorAll('button[data-m]')) b.addEventListener('click', () => this.renderConfig(b.dataset.m, b.dataset.n));
    } catch (e) { this.fail(e); }
  }

  async renderConfig(moduleId, name) {
    const t = this.t;
    try {
      const mod = (await this.api('GET', '/v1/modules')).find((m) => m.id === moduleId);
      const fields = (mod?.config ?? []).filter((f) => !(moduleId === 'edge-terminal' && f.key === 'orgId'));
      this.shell(`<h2>${t.configTitle} ${esc(name)}</h2><form novalidate>${fields.map((f) => `<label>${esc(f.label ?? f.key)}<input name="${esc(f.key)}" ${f.secret ? 'type="password" autocomplete="off"' : 'type="text"'} required></label>`).join('')}
        <div class="row"><button type="submit">${t.save}</button><button type="button" class="g" data-back>${t.back}</button></div><p class="st" role="status"></p></form>`);
      const form = this.root.querySelector('form');
      this.root.querySelector('[data-back]').addEventListener('click', () => this.renderConnect());
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const config = Object.fromEntries(new FormData(form));
        const st = form.querySelector('.st');
        form.querySelector('button[type=submit]').disabled = true;
        try {
          await this.api('PUT', `/v1/pos/${encodeURIComponent(this.posId)}/psp`, { primary: { moduleId, config } });
          st.className = 'st ok'; st.textContent = `${t.done} ${name}.`;
          this.dispatchEvent(new CustomEvent('meridian-connected', { detail: { posId: this.posId, moduleId }, bubbles: true, composed: true }));
        } catch (e) {
          st.className = 'st ko'; st.textContent = `${t.error} : ${e.message}`;
          form.querySelector('button[type=submit]').disabled = false;
        }
      });
      form.querySelector('input')?.focus();
    } catch (e) { this.fail(e); }
  }

  // ---------- Encaisser ----------
  renderPay() {
    const t = this.t;
    const amount = Number(this.getAttribute('amount') ?? 0);
    const currency = this.getAttribute('currency') ?? 'EUR';
    this.shell(`<div class="amt">${this.money(amount, currency)}</div><div class="row"><button type="button" data-pay${amount > 0 ? '' : ' disabled'}>${t.pay}</button><button type="button" class="g" data-cancel hidden>${t.cancel}</button></div><p class="st" role="status" aria-live="polite"></p>`);
    this.root.querySelector('[data-pay]').addEventListener('click', () => this.pay(amount, currency));
  }

  async pay(amount, currency) {
    const t = this.t;
    const reference = this.getAttribute('reference') || `M-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const st = this.root.querySelector('.st');
    const payBtn = this.root.querySelector('[data-pay]');
    const cancelBtn = this.root.querySelector('[data-cancel]');
    const q = `?posId=${encodeURIComponent(this.posId)}`;
    const path = `/v1/payments/${encodeURIComponent(reference)}`;
    payBtn.disabled = true;
    st.className = 'st wait'; st.textContent = t.pending;
    cancelBtn.hidden = false;
    cancelBtn.onclick = () => this.api('POST', `${path}/cancel`, { posId: this.posId }).catch(() => {});
    let p;
    try { p = await this.api('POST', '/v1/payments', { posId: this.posId, reference, amount, currency, waitMs: 8000 }); } catch (e) { if (e.status && e.status < 500) return this.payFail(e); }
    while (!p || !FINAL.has(p.state)) {
      try {
        p = await this.api('GET', `${path}${q}&waitMs=10000`);
        st.className = 'st wait'; st.textContent = t.pending;
      } catch (e) {
        if (e.status === 404) { // la création ne nous est pas parvenue : on la rejoue, même référence
          try { p = await this.api('POST', '/v1/payments', { posId: this.posId, reference, amount, currency, waitMs: 8000 }); } catch { /* on redemande */ }
        } else if (e.status && e.status < 500) return this.payFail(e);
        st.className = 'st wait'; st.textContent = t.reconnect;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    cancelBtn.hidden = true;
    let receipt;
    if (p.state === 'authorized') receipt = await this.api('GET', `${path}/receipt${q}`).catch(() => undefined);
    const card = receipt?.last4 ? ` · ${receipt.brand ?? ''} •••• ${receipt.last4}`.replace('  ', ' ') : '';
    st.className = `st ${p.state === 'authorized' ? 'ok' : 'ko'}`;
    st.textContent = `${t[p.state]}${card}`;
    const again = Object.assign(document.createElement('button'), { type: 'button', textContent: t.again });
    again.addEventListener('click', () => this.renderPay());
    payBtn.replaceWith(again);
    again.focus();
    this.dispatchEvent(new CustomEvent('meridian-result', { detail: { payment: p, receipt }, bubbles: true, composed: true }));
  }

  payFail(e) {
    const st = this.root.querySelector('.st');
    st.className = 'st ko'; st.textContent = `${this.t.error} : ${e.message}`;
    this.root.querySelector('[data-cancel]').hidden = true;
    this.root.querySelector('[data-pay]').disabled = false;
  }

  fail(e) { this.shell(`<p class="st ko" role="alert">${this.t.error} : ${esc(e.message)}</p>`); }
}

if (!customElements.get('meridian-checkout')) customElements.define('meridian-checkout', MeridianCheckout);
