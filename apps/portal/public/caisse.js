// Démo de l'écran de paiement : charge le composant servi par l'API et lui passe la clé de démo (mode test uniquement).
await import('/sdk/meridian-checkout.js');
const co = document.getElementById('co');
const evt = document.getElementById('evt');
const cfg = await fetch('/v1/console/config').then((r) => r.json()).catch(() => ({}));
if (cfg.demoKey) co.setAttribute('api-key', cfg.demoKey);
co.setAttribute('base-url', location.origin);
for (const b of document.querySelectorAll('[data-mode]')) {
  b.addEventListener('click', () => {
    for (const x of document.querySelectorAll('[data-mode]')) x.setAttribute('aria-pressed', String(x === b));
    co.setAttribute('mode', b.dataset.mode);
    evt.textContent = '';
  });
}
co.addEventListener('meridian-result', (e) => { evt.textContent = `Événement meridian-result : ${e.detail.payment.state}`; });
co.addEventListener('meridian-connected', (e) => { evt.textContent = `Événement meridian-connected : ${e.detail.moduleId}`; });
