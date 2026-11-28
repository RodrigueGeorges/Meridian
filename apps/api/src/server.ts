// API publique Meridian : 5 appels de paiement, points de vente, catalogue. Le moteur tourne dans le même process
// (worker intégré) et reprend les paiements inachevés au démarrage.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { runTerminalDemo, TERMINAL_DEMO_INCIDENTS } from '@meridian/terminals';
import { AiFailed, AiUnavailable, Current, documentText, estimate, statementDemoManual, explainPayment, fromStatement, llmFromEnv, Profile, profileFromText, readStatement, UnreadableDocument, type Llm } from '@meridian/ai';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyCompress from '@fastify/compress';
import fastifyHelmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { buildSite, pickLang, type Lang, type SiteFile } from '../../portal/build.ts';
import { MIN_SAMPLE, StatusBoard } from './status.ts';
import { EdgeRelay } from './edge.ts';
import fastifyWebsocket from '@fastify/websocket';
import { z, ZodError } from 'zod';
import { COUNTRIES, isCurrency, MeridianError, type Currency } from '@meridian/core';
import { Engine, Journal, JsonlStore, MemoryStore, type JournalStore, type PaymentView } from '@meridian/engine';
import { BUILTIN_MODULES, ModuleRuntime, OFFERS } from '@meridian/modules';
import { createConcertServer, createZvtServer, engineTarget, handleNexo, nexoFromXml, nexoToXml } from '@meridian/bridges';
import type { Server as NetServer } from 'node:net';
import { MemoryPosRepo, PgCluster, PgJournalStore, PgPosRepo, SecretBox, migrate, pg, type PosRepo } from '@meridian/store-pg';

export interface ServerOptions {
  databaseUrl?: string;
  journalFile?: string;
  journalKey: string;
  masterKey: string;
  bootstrapKey?: string;
  allowTestBaseUrl?: boolean;
  webhookUrl?: string;
  webhookSecret?: string;
  demoSeed?: { stripeUrl: string; secoursUrl: string };
  engine?: { pollMs?: number; retryMs?: number; payTimeoutMs?: number; scanMs?: number; httpTimeoutMs?: number };
  logger?: boolean;
  /** Modèles de langage (lecture de relevés, conseiller, support). Défaut : variables d'environnement (MISTRAL_API_KEY ou AI_PROVIDER=anthropic + ANTHROPIC_API_KEY, AI_MODEL_*). */
  ai?: Llm;
  /** Derrière un proxy (Fly) : lire l'IP client dans X-Forwarded-For. Ne jamais activer sans proxy de confiance. */
  trustProxy?: boolean;
  /** URL publique du site, pour robots.txt et sitemap.xml (ex. https://meridian.example). */
  publicUrl?: string;
  /** Durée de conservation des demandes de contact, en jours (défaut 1095 = 3 ans). */
  contactRetentionDays?: number;
  /** Contact de security.txt (ex. mailto:security@domaine). Défaut : security@ + domaine de PUBLIC_URL. */
  securityContact?: string;
  /** Jeton d'accès à GET /v1/metrics (statistiques d'audience). Sans jeton, la route n'existe pas. */
  metricsToken?: string;
  /** Passerelles pour caisses existantes. À exposer uniquement sur le réseau local du magasin (agent local). */
  bridges?: { concertPort?: number; concertMap?: Record<string, string>; zvtPort?: number; zvtPosId?: string; host?: string };
}

interface Org { id: string; mode: 'test' | 'live'; webhookUrl?: string }
interface KeyStore {
  find(hash: string): Promise<Org | undefined>;
  add(orgId: string, name: string, key: string, mode: 'test' | 'live'): Promise<void>;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export async function buildServer(o: ServerOptions) {
  const app = Fastify({ trustProxy: o.trustProxy ?? false, logger: o.logger ? { level: 'info', redact: ['req.headers.authorization'] } : false });

  // ---------- En-têtes de sécurité et compression ----------
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], styleSrcAttr: ["'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'], fontSrc: ["'self'"], connectSrc: ["'self'"], objectSrc: ["'none'"],
        baseUri: ["'self'"], formAction: ["'self'"], frameAncestors: ["'none'"], upgradeInsecureRequests: null,
      },
    },
    strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: true },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });
  app.addHook('onSend', async (_req, reply) => {
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  });
  await app.register(fastifyCompress, { global: true, threshold: 1024 });
  await app.register(fastifyWebsocket, { options: { maxPayload: 256 * 1024 } });
  const edge = new EdgeRelay();
  const edgeFetch = edge.fetcher();

  // ---------- Stockage ----------
  let store: JournalStore;
  let repo: PosRepo;
  let keys: KeyStore;
  let pool: pg.Pool | undefined;
  let cluster: PgCluster | undefined;
  if (o.databaseUrl) {
    pool = new pg.Pool({ connectionString: o.databaseUrl });
    await migrate(pool);
    store = new PgJournalStore(pool);
    cluster = new PgCluster(pool);
    repo = new PgPosRepo(pool, new SecretBox(o.masterKey));
    const p = pool;
    keys = {
      async find(hash) {
        const r = await p.query('SELECT k.org_id, k.mode, o.webhook_url FROM api_keys k JOIN organizations o ON o.id=k.org_id WHERE k.hash=$1 AND k.revoked_at IS NULL', [hash]);
        const row = r.rows[0];
        return row ? { id: row.org_id, mode: row.mode, webhookUrl: row.webhook_url ?? undefined } : undefined;
      },
      async add(orgId, name, key, mode) {
        await p.query('INSERT INTO organizations (id, name, kind) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING', [orgId, name, 'editor']);
        await p.query('INSERT INTO api_keys (id, org_id, prefix, hash, mode) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (hash) DO NOTHING', [`key_${sha(key).slice(0, 12)}`, orgId, key.slice(0, 12), sha(key), mode]);
      },
    };
  } else {
    store = o.journalFile ? new JsonlStore(o.journalFile) : new MemoryStore();
    repo = new MemoryPosRepo();
    const mem = new Map<string, Org>();
    keys = {
      async find(hash) { return mem.get(hash); },
      async add(orgId, _name, key, mode) { mem.set(sha(key), { id: orgId, mode, webhookUrl: o.webhookUrl }); },
    };
  }
  if (o.bootstrapKey) await keys.add('org_demo', 'Démo', o.bootstrapKey, o.bootstrapKey.startsWith('mk_live_') ? 'live' : 'test');

  // ---------- Webhooks sortants signés (file persistante en base, mémoire en mode local) ----------
  const sign = (body: string) => {
    const t = Math.floor(Date.now() / 1000);
    return `t=${t},v1=${createHmac('sha256', o.webhookSecret ?? '').update(`${t}.${body}`).digest('hex')}`;
  };
  const post = async (url: string, body: string) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'meridian-signature': sign(body) }, body, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  };
  const deliver = async (orgId: string, event: string, data: unknown) => {
    const url = o.webhookUrl;
    if (!url || !o.webhookSecret) return;
    const id = `evt_${randomBytes(8).toString('hex')}`;
    const payload = { id, type: event, created: new Date().toISOString(), org: orgId, data };
    if (pool) {
      await pool.query('INSERT INTO webhook_deliveries (id, org_id, url, event, payload) VALUES ($1,$2,$3,$4,$5)', [id, orgId, url, event, JSON.stringify(payload)]);
      return;
    }
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        return await post(url, JSON.stringify(payload));
      } catch { await new Promise((r) => setTimeout(r, 500 * 2 ** attempt)); }
    }
  };
  let webhookTimer: NodeJS.Timeout | undefined;
  if (pool) {
    const p = pool;
    webhookTimer = setInterval(async () => {
      const client = await p.connect().catch(() => undefined);
      if (!client) return;
      try {
        await client.query('BEGIN');
        const r = await client.query("SELECT * FROM webhook_deliveries WHERE status = 'pending' AND next_at <= now() ORDER BY next_at LIMIT 20 FOR UPDATE SKIP LOCKED");
        for (const w of r.rows) {
          try {
            await post(w.url, JSON.stringify(w.payload));
            await client.query("UPDATE webhook_deliveries SET status = 'delivered', attempts = attempts + 1 WHERE id = $1", [w.id]);
          } catch (e) {
            const attempts = (w.attempts as number) + 1;
            await client.query(
              "UPDATE webhook_deliveries SET attempts = $2, last_error = $3, status = CASE WHEN $2 >= 12 THEN 'failed' ELSE 'pending' END, next_at = now() + make_interval(secs => LEAST(3600, 2 ^ $2)) WHERE id = $1",
              [w.id, attempts, (e as Error).message],
            );
          }
        }
        await client.query('COMMIT');
      } catch {
        await client.query('ROLLBACK').catch(() => undefined);
      } finally {
        client.release();
      }
    }, 1000);
    webhookTimer.unref();
  }
  const orgOfPos = async (posId: string) => (await repo.get(posId))?.orgId;
  const status = new StatusBoard(pool);
  const publicModules = () => Object.values(BUILTIN_MODULES).filter((m) => m.maturity === 'available' && !m.id.startsWith('psp-secours')).map((m) => ({ id: m.id, name: m.name }));

  // ---------- Moteur ----------
  const engine = new Engine({
    journal: new Journal(store, o.journalKey),
    modules: BUILTIN_MODULES,
    routing: (posId) => repo.routing(posId),
    cluster,
    ...o.engine,
    fetcher: edgeFetch,
    onFinal: (v, meta) => {
      void orgOfPos(v.posId).then((org) => { if (org) void deliver(org, `payment.${v.state}`, v); });
      if (meta.fellBackFrom) void status.record(meta.fellBackFrom, false, 0).catch(() => undefined);
      void status.record(v.module, v.state !== 'failed', meta.durationMs).catch(() => undefined);
    },
    onRefund: (v, amount) => void orgOfPos(v.posId).then((org) => { if (org) void deliver(org, 'payment.refunded', { ...v, amount }); }),
  });

  // ---------- Démo : un point de vente par pays de lancement, branché sur les simulateurs ----------
  if (o.demoSeed) {
    for (const c of ['FR', 'BE', 'NL', 'DE', 'ES', 'IT']) {
      const id = `pos_demo_${c}`;
      if (await repo.get(id)) continue;
      const prof = COUNTRIES[c]!;
      await repo.create({ id, orgId: 'org_demo', label: `Borne démo ${c}`, country: c, currency: prof.currency, locale: prof.locales[0]!, timezone: prof.timezone });
      await repo.setRouting(id,
        { moduleId: 'stripe-terminal', config: { secretKey: 'sk_test_sim', readerId: `tmr_sim_${c}` }, baseUrl: o.demoSeed.stripeUrl },
        { moduleId: 'psp-secours', config: { apiKey: 'sim' }, baseUrl: o.demoSeed.secoursUrl });
    }
  }
  const recovery = await engine.recover();
  engine.startScanner(o.engine?.scanMs ?? 3000);
  app.log.info(recovery, 'reprise depuis le journal');

  // ---------- Erreurs ----------
  app.setErrorHandler((err: Error, _req, reply) => {
    if (err instanceof MeridianError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    if (err instanceof AiUnavailable) return reply.code(503).send({ error: { code: err.code, message: 'Fonction d’IA non configurée sur ce serveur' } });
    if (err instanceof UnreadableDocument) return reply.code(422).send({ error: { code: err.code, message: err.message } });
    if (err instanceof AiFailed) { app.log.warn({ ai: err.message }); return reply.code(502).send({ error: { code: err.code, message: 'Le document n’a pas pu être lu de façon fiable ; vérifiez qu’il s’agit d’un relevé de commissions' } }); }
    if (err instanceof ZodError) return reply.code(400).send({ error: { code: 'invalid_request', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') } });
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) app.log.error(err);
    return reply.code(status).send({ error: { code: status >= 500 ? 'internal_error' : 'bad_request', message: status >= 500 ? 'Erreur interne' : err.message } });
  });

  // ---------- Authentification ----------
  const auth = async (req: FastifyRequest): Promise<Org> => {
    const h = req.headers.authorization ?? '';
    const m = h.match(/^Bearer (mk_(test|live)_[A-Za-z0-9]+)$/);
    const org = m ? await keys.find(sha(m[1]!)) : undefined;
    if (!org) {
      void audit(req, undefined, 'auth.failed', req.url.split('?')[0]);
      throw new MeridianError('unauthorized', 'Clé API Meridian invalide', 401);
    }
    return org;
  };
  const ownPos = async (org: Org, posId: string) => {
    const pos = await repo.get(posId);
    if (!pos || pos.orgId !== org.id) throw new MeridianError('pos_not_found', 'Point de vente introuvable', 404);
    return pos;
  };

  // ---------- Limites de débit (partagées entre instances si PostgreSQL) ----------
  // La clé est une empreinte HMAC de l'IP : l'adresse en clair n'est jamais stockée.
  const ipKey = (ip: string) => createHmac('sha256', o.journalKey).update(`ip:${ip}`).digest('hex').slice(0, 32);
  const memHits = new Map<string, number[]>();
  const allow = async (bucket: string, ip: string, max: number, windowMs: number): Promise<boolean> => {
    const key = ipKey(ip);
    if (pool) {
      const r = await pool.query(
        `WITH c AS (SELECT count(*)::int AS n FROM rate_hits WHERE bucket=$1 AND key=$2 AND at > now() - make_interval(secs => $3::double precision))
         INSERT INTO rate_hits (bucket, key) SELECT $1, $2 FROM c WHERE c.n < $4 RETURNING 1`,
        [bucket, key, windowMs / 1000, max]);
      return r.rowCount === 1;
    }
    const now = Date.now(), id = `${bucket}:${key}`;
    const recent = (memHits.get(id) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) return false;
    memHits.set(id, [...recent, now]);
    return true;
  };
  // ---------- Journal d'audit des actions d'administration (PCI DSS 10) ----------
  type AuditEntry = { at: string; orgId: string | null; action: string; target: string | null; keyPrefix: string | null; ipHash: string; detail: Record<string, unknown> };
  const memAudit: AuditEntry[] = [];
  const audit = async (req: FastifyRequest, org: Org | undefined, action: string, target?: string, detail: Record<string, unknown> = {}) => {
    const key = (req.headers.authorization ?? '').match(/^Bearer (mk_(?:test|live)_)/)?.[1] ?? null;
    const e: AuditEntry = { at: new Date().toISOString(), orgId: org?.id ?? null, action, target: target ?? null, keyPrefix: key, ipHash: ipKey(req.ip).slice(0, 16), detail };
    try {
      if (pool) await pool.query('INSERT INTO audit_log (org_id, action, target, key_prefix, ip_hash, detail) VALUES ($1,$2,$3,$4,$5,$6)', [e.orgId, e.action, e.target, e.keyPrefix, e.ipHash, e.detail]);
      else { memAudit.push(e); if (memAudit.length > 10_000) memAudit.shift(); }
    } catch (err) { app.log.error({ err }, 'audit'); }
  };

  // Purge RGPD : traces de limite de débit après 24 h, demandes de contact après la durée de conservation.
  const retentionDays = o.contactRetentionDays ?? 1095;
  const purge = async () => {
    if (!pool) return;
    try {
      await pool.query("DELETE FROM rate_hits WHERE at < now() - interval '1 day'");
      await pool.query('DELETE FROM contact_requests WHERE created_at < now() - make_interval(days => $1::int)', [retentionDays]);
      await pool.query("DELETE FROM site_stats WHERE day < current_date - interval '25 months'");
      await status.purge(90);
    } catch (e) { app.log.warn({ err: e }, 'purge'); }
  };
  void purge();
  const purgeTimer = setInterval(() => void purge(), 3_600_000);
  purgeTimer.unref();

  // ---------- Démo publique « Essayez de le casser » (mode démo uniquement) ----------
  // Vraies pannes injectées dans le simulateur PSP, vrai moteur, vrai journal ; une exécution à la fois.
  if (o.demoSeed) {
    const seed = o.demoSeed;
    let queue: Promise<unknown> = Promise.resolve();
    const simDebits = async () => {
      const [a, b] = await Promise.all([seed.stripeUrl, seed.secoursUrl].map((u) => fetch(`${u}/__state`).then((r) => r.json() as Promise<{ debits: number }>)));
      return a!.debits + b!.debits;
    };
    const faults = (body: Record<string, unknown>) =>
      fetch(`${seed.stripeUrl}/__faults`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const SCENARIOS = ['nominal', 'network', 'lost_response', 'declined'] as const;
    app.post('/v1/demo/run', async (req, reply) => {
      const { scenario, amount } = z.object({ scenario: z.enum(SCENARIOS), amount: z.number().int().min(100).max(50_000).default(2450) }).parse(req.body ?? {});
      const now = Date.now();
      if (!(await allow('demo', req.ip, 12, 60_000))) return reply.code(429).send({ error: { code: 'rate_limited', message: 'Trop de démos, réessayez dans une minute' } });
      const run = async () => {
        const posId = 'pos_demo_FR';
        const reference = `DEMO-${now.toString(36)}-${randomBytes(3).toString('hex')}`.toUpperCase();
        await faults({ dropResponse: {}, netDownUntil: 0, declineNext: false, autoPresentMs: 400, authMs: 600 });
        if (scenario === 'declined') await faults({ declineNext: true });
        if (scenario === 'lost_response') await faults({ dropResponse: { process_payment_intent: 1 } });
        const before = await simDebits();
        const t0 = Date.now();
        await engine.pay({ posId, reference, amount, currency: 'EUR' });
        if (scenario === 'network') {
          await new Promise((r) => setTimeout(r, 250));
          await faults({ netDownUntil: Date.now() + 2500 });
        }
        const fin = await engine.waitForFinal(posId, reference, 20_000);
        await new Promise((r) => setTimeout(r, 400)); // laisse arriver un éventuel débit tardif
        const debits = (await simDebits()) - before;
        await faults({ dropResponse: {}, netDownUntil: 0, declineNext: false, autoPresentMs: 150, authMs: 250 });
        const journal = (await store.byReference(posId, reference)).map((e) => ({ seq: e.seq, ms: Date.parse(e.ts) - t0, type: e.type, hash: e.hash, prev: e.prev, data: e.data }));
        return { scenario, reference, amount, currency: 'EUR', state: fin.state, detail: fin.detail ?? null, debits, durationMs: Date.now() - t0, journal, verified: (await engine.verify()).ok };
      };
      const p = queue.then(run, run);
      queue = p.catch(() => undefined);
      return p;
    });
  }

  // ---------- Démo « terminal du magasin » (site public) : vrai agent, TPE nexo simulé ----------
  app.post('/v1/demo/terminal', async (req, reply) => {
    const { mode, incident } = z.object({ mode: z.enum(['local', 'cloud']), incident: z.enum(TERMINAL_DEMO_INCIDENTS) }).parse(req.body ?? {});
    if (!(await allow('demo', req.ip, 12, 60_000))) return reply.code(429).send({ error: { code: 'rate_limited', message: 'Trop de démos, réessayez dans une minute' } });
    return runTerminalDemo({ mode, incident });
  });

  // ---------- IA autour du paiement (jamais dans le paiement) ----------
  // Le modèle lit et explique ; le code calcule. Aucun document n'est conservé ni journalisé.
  const llm = o.ai ?? llmFromEnv(process.env, { onUsage: (u) => app.log.info({ ai: u }) });
  const aiQuota = async (org: Org) => {
    if (!(await allow('ai', org.id, 30, 60_000))) throw new MeridianError('rate_limited', 'Trop de demandes d’IA, réessayez dans une minute', 429);
  };
  app.post('/v1/catalogue/estimate', async (req, reply) => {
    if (!(await allow('estimate', req.ip, 60, 60_000))) return reply.code(429).send({ error: { code: 'rate_limited', message: 'Trop de demandes, réessayez dans une minute' } });
    const b = z.object({ profile: Profile, current: Current.optional() }).parse(req.body);
    return estimate(OFFERS, b.profile, b.current);
  });
  // Démo publique : l'exemple fictif de relevé, lu par le modèle si l'IA est configurée ; sinon, ses chiffres saisis sans IA.
  const SAMPLE = readFileSync(new URL('../../portal/public/exemples/releve-fictif.txt', import.meta.url), 'utf8');
  app.post('/v1/demo/statement', async (req, reply) => {
    if (!(await allow('demo', req.ip, 12, 60_000))) return reply.code(429).send({ error: { code: 'rate_limited', message: 'Trop de démos, réessayez dans une minute' } });
    const country = z.object({ country: z.string().length(2).default('FR') }).parse(req.body ?? {}).country.toUpperCase();
    if (llm.enabled) {
      try {
        const facts = await readStatement(llm, SAMPLE);
        const { profile, current } = fromStatement(facts, country);
        return { method: 'ai', provider: llm.provider, model: llm.models.statement, facts, profile, result: estimate(OFFERS, profile, current) };
      } catch (e) { app.log.warn({ ai: (e as Error).message }); }
    }
    return { method: 'manual', ...statementDemoManual(country) };
  });
  app.get('/v1/ai/status', async (req) => {
    await auth(req);
    return { enabled: llm.enabled, provider: llm.provider, models: llm.models, ocr: llm.ocrModel ?? null };
  });
  app.post('/v1/ai/statement', { bodyLimit: 12 * 1024 * 1024 }, async (req) => {
    const org = await auth(req);
    await aiQuota(org);
    const b = z.object({
      country: z.string().length(2),
      file: z.object({ type: z.string().max(100), base64: z.string().max(11_000_000) }).optional(),
      text: z.string().min(20).max(200_000).optional(),
    }).refine((x) => x.file || x.text, 'file ou text obligatoire').parse(req.body);
    const text = await documentText(b.file ? { type: b.file.type, data: new Uint8Array(Buffer.from(b.file.base64, 'base64')) } : { text: b.text! }, llm);
    const facts = await readStatement(llm, text);
    const { profile, current } = fromStatement(facts, b.country.toUpperCase());
    return { facts, profile, current, result: estimate(OFFERS, profile, current), model: llm.models.statement, ocr: b.file && llm.ocr ? llm.ocrModel : null };
  });
  app.post('/v1/ai/advisor', async (req) => {
    const org = await auth(req);
    await aiQuota(org);
    const b = z.object({ country: z.string().length(2), text: z.string().min(5).max(4000) }).parse(req.body);
    const r = await profileFromText(llm, b.text, b.country.toUpperCase());
    return { ...r, result: r.profile ? estimate(OFFERS, r.profile) : null, model: llm.models.advisor };
  });
  app.post('/v1/ai/explain', async (req) => {
    const org = await auth(req);
    const b = z.object({ posId: z.string(), reference: z.string(), lang: z.enum(['fr', 'en', 'de', 'es', 'it', 'nl']).default('fr') }).parse(req.body);
    await ownPos(org, b.posId);
    const view = await engine.statusFresh(b.posId, b.reference);
    const journal = (await store.byReference(b.posId, b.reference)) as { seq: number; ts: string; type: string; data: Record<string, unknown> }[];
    const facts = { reference: view.reference, state: view.state, detail: view.detail ?? null, amount: view.amount, currency: view.currency, module: view.module, refunded: view.refunded };
    if (llm.enabled && (await allow('ai', org.id, 30, 60_000))) {
      try { return { ...(await explainPayment(llm, facts, journal, b.lang)), model: llm.models.support }; } catch (e) { app.log.warn({ ai: (e as Error).message }); }
    }
    return explainPayment(undefined, facts, journal, b.lang);
  });

  // ---------- Contact (site public) ----------
  const contacts: unknown[] = [];
  app.post('/v1/contact', async (req, reply) => {
    const body = z.object({
      role: z.enum(['software', 'reseller', 'psp', 'other']),
      name: z.string().trim().min(2).max(120),
      company: z.string().trim().min(2).max(160),
      email: z.string().trim().email().max(200),
      country: z.string().trim().max(60).optional(),
      message: z.string().trim().max(2000).optional(),
      lang: z.string().max(5).optional(),
      website: z.string().max(0).optional(), // champ piège anti-robot : doit rester vide
    }).parse(req.body ?? {});
    if (!(await allow('contact', req.ip, 5, 3_600_000))) return reply.code(429).send({ error: { code: 'rate_limited', message: 'Trop de demandes, réessayez plus tard' } });
    const id = `ct_${randomBytes(8).toString('hex')}`;
    const rec = { id, role: body.role, name: body.name, company: body.company, email: body.email, country: body.country ?? null, message: body.message ?? null, lang: body.lang ?? null };
    if (pool) {
      await pool.query('INSERT INTO contact_requests (id, role, name, company, email, country, message, lang) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [id, rec.role, rec.name, rec.company, rec.email, rec.country, rec.message, rec.lang]);
    } else contacts.push(rec);
    void deliver('org_demo', 'contact.created', rec);
    return reply.code(201).send({ id });
  });

  // ---------- Routes publiques ----------
  app.get('/health', async () => ({ ok: true, journal: (await engine.verify()).ok }));
  app.get('/v1/modules', async () => Object.values(BUILTIN_MODULES).map((m) => ({
    id: m.id, name: m.name, version: m.version, kind: m.kind, maturity: m.maturity, capabilities: m.capabilities,
    config: m.config.map((c) => ({ key: c.key, type: c.type, secret: c.secret, label: c.label })),
  })));
  app.get('/v1/countries', async () => COUNTRIES);
  // Catalogue public : la fiche de chaque offre (rôle, prix publics sourcés, terminaux, ouverture de compte)
  // et l'état réel de son connecteur Meridian.
  app.get('/v1/catalogue', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=300').header('access-control-allow-origin', '*');
    return OFFERS.map((o) => {
      const m = o.module ? BUILTIN_MODULES[o.module] : undefined;
      const status = o.id === 'bank-acquiring' ? 'external' : !m ? 'planned' : m.maturity === 'preview' ? 'preview' : 'available';
      return { ...o, status };
    });
  });
  // Console : en démonstration seulement (données de démo et clé de test), la clé de démo est proposée à l'écran de connexion.
  app.get('/v1/console/config', async () => ({
    demoKey: o.demoSeed && o.bootstrapKey?.startsWith('mk_test_') ? o.bootstrapKey : null,
  }));

  app.get('/v1/status', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=30').header('access-control-allow-origin', '*');
    return { generatedAt: new Date().toISOString(), minSample: MIN_SAMPLE, modules: await status.snapshot(publicModules()) };
  });

  // ---------- Paiements ----------
  const PayBody = z.object({ posId: z.string(), reference: z.string().min(1).max(64), amount: z.number().int().positive(), currency: z.string().length(3), waitMs: z.number().int().min(0).max(120_000).optional() });
  app.post('/v1/payments', async (req, reply) => {
    const org = await auth(req);
    const b = PayBody.parse(req.body);
    await ownPos(org, b.posId);
    let v: PaymentView = await engine.pay(b);
    if (b.waitMs) v = await engine.waitForFinal(b.posId, b.reference, b.waitMs);
    return reply.code(201).send(v);
  });
  const PosQuery = z.object({ posId: z.string() });
  app.get('/v1/payments', async (req) => {
    const org = await auth(req);
    const { posId } = PosQuery.parse(req.query);
    await ownPos(org, posId);
    return engine.listFresh(posId);
  });
  app.get('/v1/payments/:reference', async (req) => {
    const org = await auth(req);
    const { posId } = PosQuery.parse(req.query);
    await ownPos(org, posId);
    const { reference } = req.params as { reference: string };
    const waitMs = Number((req.query as { waitMs?: string }).waitMs ?? 0);
    return waitMs ? engine.waitForFinal(posId, reference, Math.min(waitMs, 60_000)) : engine.statusFresh(posId, reference);
  });
  app.post('/v1/payments/:reference/cancel', async (req) => {
    const org = await auth(req);
    const { posId } = PosQuery.parse(req.body);
    await ownPos(org, posId);
    const reference = (req.params as { reference: string }).reference;
    await audit(req, org, 'payment.cancel_requested', reference, { posId });
    return engine.cancel(posId, reference);
  });
  const RefundBody = z.object({ posId: z.string(), amount: z.number().int().positive(), refundNumber: z.number().int().positive().optional() });
  app.post('/v1/payments/:reference/refunds', async (req) => {
    const org = await auth(req);
    const b = RefundBody.parse(req.body);
    await ownPos(org, b.posId);
    const reference = (req.params as { reference: string }).reference;
    await audit(req, org, 'payment.refund_requested', reference, { posId: b.posId, amount: b.amount });
    return engine.refund(b.posId, reference, b.amount, b.refundNumber);
  });
  app.get('/v1/payments/:reference/receipt', async (req) => {
    const org = await auth(req);
    const { posId } = PosQuery.parse(req.query);
    await ownPos(org, posId);
    return engine.receiptFresh(posId, (req.params as { reference: string }).reference);
  });
  app.get('/v1/payments/:reference/journal', async (req) => {
    const org = await auth(req);
    const { posId } = PosQuery.parse(req.query);
    await ownPos(org, posId);
    return store.byReference(posId, (req.params as { reference: string }).reference);
  });
  // Rapprochement Meridian ↔ PSP : chaque paiement terminé est redemandé au PSP ; un écart = débit sans « autorisé », ou l'inverse.
  app.post('/v1/reconcile', async (req) => {
    const org = await auth(req);
    const b = z.object({ posId: z.string(), from: z.string().datetime().optional(), to: z.string().datetime().optional(), limit: z.number().int().min(1).max(200).default(100) }).parse(req.body);
    await ownPos(org, b.posId);
    const from = b.from ? Date.parse(b.from) : 0, to = b.to ? Date.parse(b.to) : Infinity;
    const list = (await engine.listFresh(b.posId)).filter((p) => { const t = Date.parse(p.createdAt); return t >= from && t <= to; }).slice(0, b.limit);
    const rows: { reference: string; amount: number; currency: string; module: string; createdAt: string; meridian: string; psp: string; match: boolean; refunded: number }[] = [];
    for (let i = 0; i < list.length; i += 4) {
      const chunk = await Promise.all(list.slice(i, i + 4).map((p) => engine.reconcile(b.posId, p.reference)));
      for (const r of chunk) rows.push({ reference: r.view.reference, amount: r.view.amount, currency: r.view.currency, module: r.view.module, createdAt: r.view.createdAt, meridian: r.view.state, psp: r.psp, match: r.match, refunded: r.view.refunded });
    }
    const totals: Record<string, { authorized: number; refunded: number; count: number }> = {};
    for (const r of rows) {
      const k = `${r.module}|${r.currency}`;
      const t = (totals[k] ??= { authorized: 0, refunded: 0, count: 0 });
      t.count++;
      if (r.meridian === 'authorized') { t.authorized += r.amount; t.refunded += r.refunded; }
    }
    await audit(req, org, 'reconcile.run', b.posId, { count: rows.length, mismatches: rows.filter((r) => !r.match).length });
    return {
      posId: b.posId, checkedAt: new Date().toISOString(), count: rows.length, mismatches: rows.filter((r) => !r.match).length,
      totals: Object.entries(totals).map(([k, v]) => { const [module, currency] = k.split('|'); return { module, currency, ...v }; }),
      rows,
    };
  });
  app.get('/v1/journal/verify', async (req) => {
    await auth(req);
    return engine.verify();
  });

  // ---------- Points de vente ----------
  const PosBody = z.object({
    id: z.string().regex(/^pos_[A-Za-z0-9_]{3,40}$/).optional(),
    label: z.string().min(1).max(80),
    country: z.string().length(2).refine((c) => c in COUNTRIES, 'pays non pris en charge'),
    currency: z.string().length(3).optional(),
    locale: z.string().optional(),
  });
  app.post('/v1/pos', async (req, reply) => {
    const org = await auth(req);
    const b = PosBody.parse(req.body);
    const prof = COUNTRIES[b.country]!;
    const currency = (b.currency ?? prof.currency).toUpperCase();
    if (!isCurrency(currency)) throw new MeridianError('unsupported_currency', `Devise non prise en charge : ${currency}`);
    const pos = await repo.create({
      id: b.id ?? `pos_${randomBytes(8).toString('hex')}`, orgId: org.id, label: b.label, country: b.country,
      currency: currency as Currency, locale: b.locale ?? prof.locales[0]!, timezone: prof.timezone,
    });
    await audit(req, org, 'pos.created', pos.id, { country: pos.country, currency: pos.currency });
    return reply.code(201).send(pos);
  });
  app.get('/v1/audit', async (req) => {
    const org = await auth(req);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    if (pool) {
      const r = await pool.query('SELECT at, action, target, key_prefix, ip_hash, detail FROM audit_log WHERE org_id=$1 ORDER BY id DESC LIMIT $2', [org.id, limit]);
      return r.rows.map((x) => ({ at: x.at, action: x.action, target: x.target, keyPrefix: x.key_prefix, ipHash: x.ip_hash, detail: x.detail }));
    }
    return memAudit.filter((e) => e.orgId === org.id).slice(-limit).reverse().map(({ orgId: _o, ...e }) => e);
  });
  app.get('/v1/pos', async (req) => repo.list((await auth(req)).id));
  app.get('/v1/pos/:id', async (req) => ownPos(await auth(req), (req.params as { id: string }).id));

  const Binding = z.object({ moduleId: z.string(), config: z.record(z.string(), z.unknown()), baseUrl: z.string().url().optional() });
  // PSP de la caisse : le PSP choisi dans le catalogue, et un PSP de secours facultatif si le premier est injoignable.
  app.put('/v1/pos/:id/psp', async (req) => {
    const org = await auth(req);
    const pos = await ownPos(org, (req.params as { id: string }).id);
    const b = z.object({ primary: Binding, fallback: Binding.optional() }).parse(req.body);
    if (b.fallback && b.fallback.moduleId === b.primary.moduleId) throw new MeridianError('same_psp', 'Le PSP de secours doit être différent du PSP principal', 422);
    // Terminal du magasin : l'agent est toujours celui de l'organisation qui fait la demande (pas d'agent d'autrui).
    for (const bind of [b.primary, b.fallback]) {
      if (bind?.moduleId !== 'edge-terminal') continue;
      if (!/^[A-Za-z0-9_-]{3,40}$/.test(String(bind.config.agentId ?? ''))) throw new MeridianError('invalid_agent', 'Identifiant d\'agent invalide (3 à 40 caractères : lettres, chiffres, - et _)', 422);
      bind.config = { agentId: bind.config.agentId, orgId: org.id };
    }
    for (const bind of [b.primary, b.fallback].filter(Boolean) as z.infer<typeof Binding>[]) {
      const def = BUILTIN_MODULES[bind.moduleId];
      if (!def) throw new MeridianError('module_not_found', `Module inconnu : ${bind.moduleId}`, 422);
      if (!def.capabilities.countries.includes(pos.country)) throw new MeridianError('module_not_available', `${def.name} n'est pas disponible pour ${pos.country}`, 422);
      if (!def.capabilities.currencies.includes(pos.currency)) throw new MeridianError('module_not_available', `${def.name} n'accepte pas ${pos.currency}`, 422);
      if (def.maturity === 'preview' && org.mode !== 'test') throw new MeridianError('module_preview', `${def.name} n'est pas encore validé sur la sandbox du PSP : mode test uniquement`, 422);
      if (bind.baseUrl && !(o.allowTestBaseUrl && org.mode === 'test')) throw new MeridianError('base_url_forbidden', 'URL de PSP personnalisée autorisée uniquement en mode test', 403);
      new ModuleRuntime(def, bind.config); // valide les paramètres obligatoires
    }
    await repo.setRouting(pos.id, b.primary, b.fallback);
    // Jamais la configuration (identifiants PSP) : seulement les modules choisis.
    await audit(req, org, 'pos.psp_changed', pos.id, { primary: b.primary.moduleId, fallback: b.fallback?.moduleId ?? null });
    return { posId: pos.id, primary: b.primary.moduleId, fallback: b.fallback?.moduleId ?? null };
  });
  // Agents des magasins : connexion sortante authentifiée par la clé de l'organisation.
  app.get('/v1/edge/connect', { websocket: true }, async (socket, req) => {
    let org: Org;
    try { org = await auth(req); } catch { socket.close(4401, 'clé invalide'); return; }
    const agentId = String(req.headers['x-meridian-agent'] ?? '');
    if (!/^[A-Za-z0-9_-]{3,40}$/.test(agentId)) { socket.close(4400, 'identifiant d\'agent invalide'); return; }
    edge.attach(org.id, agentId, socket);
    void audit(req, org, 'edge.connected', agentId, {});
  });
  app.get('/v1/edge/agents', async (req) => edge.agents((await auth(req)).id));

  // Jeton de connexion pour le SDK du PSP sur l'appareil (Tap to Pay). Le secret du PSP ne quitte jamais Meridian.
  app.post('/v1/pos/:id/device-token', async (req) => {
    const org = await auth(req);
    const pos = await ownPos(org, (req.params as { id: string }).id);
    const r = await repo.routing(pos.id);
    if (!r) throw new MeridianError('pos_not_configured', 'Aucun module actif', 422);
    const { moduleId } = z.object({ moduleId: z.string().optional() }).parse(req.body ?? {});
    const all = [r.primary, r.fallback].filter(Boolean) as typeof r.primary[];
    const bnd = all.find((b) => (moduleId ? b.moduleId === moduleId : BUILTIN_MODULES[b.moduleId]?.deviceToken));
    if (!bnd || !BUILTIN_MODULES[bnd.moduleId]?.deviceToken) throw new MeridianError('no_device_module', 'Aucun module d\'encaissement sur l\'appareil sur ce point de vente', 422);
    try {
      const secret = await new ModuleRuntime(BUILTIN_MODULES[bnd.moduleId]!, bnd.config, { baseUrlOverride: bnd.baseUrl, timeoutMs: 8000, fetcher: edgeFetch }).deviceToken();
      return { module: bnd.moduleId, secret };
    } catch (e) {
      throw new MeridianError('device_token_failed', (e as Error).message, 502);
    }
  });
  app.post('/v1/pos/:id/health', async (req) => {
    const org = await auth(req);
    const pos = await ownPos(org, (req.params as { id: string }).id);
    const r = await repo.routing(pos.id);
    if (!r) throw new MeridianError('pos_not_configured', 'Aucun module actif', 422);
    const check = async (bnd: typeof r.primary) => {
      try {
        await new ModuleRuntime(BUILTIN_MODULES[bnd.moduleId]!, bnd.config, { baseUrlOverride: bnd.baseUrl, timeoutMs: 4000, fetcher: edgeFetch }).health();
        return { module: bnd.moduleId, ok: true };
      } catch (e) {
        return { module: bnd.moduleId, ok: false, error: (e as Error).message };
      }
    };
    return { primary: await check(r.primary), fallback: r.fallback ? await check(r.fallback) : null };
  });

  // ---------- Passerelles de compatibilité ----------
  const target = engineTarget(engine);
  // nexo Retailer : JSON ou XML (application/xml, text/xml), réponse dans le même format que la requête.
  app.addContentTypeParser(['application/xml', 'text/xml'], { parseAs: 'string', bodyLimit: 256 * 1024 }, (_req, body, done) => done(null, body));
  app.post('/v1/nexo', async (req, reply) => {
    const org = await auth(req);
    const xml = typeof req.body === 'string';
    let body: Record<string, unknown>;
    try { body = xml ? nexoFromXml(req.body as string) : (req.body as Record<string, unknown>); }
    catch { throw new MeridianError('invalid_request', 'XML nexo illisible', 400); }
    const poi = (body as { SaleToPOIRequest?: { MessageHeader?: { POIID?: string } } })?.SaleToPOIRequest?.MessageHeader?.POIID;
    if (poi) await ownPos(org, poi);
    const res = await handleNexo(body, target);
    return xml ? reply.type('application/xml; charset=utf-8').send(nexoToXml(res)) : res;
  });
  const netServers: NetServer[] = [];
  const bridgeHost = o.bridges?.host ?? '127.0.0.1';
  if (o.bridges?.concertPort !== undefined) {
    const map = o.bridges.concertMap ?? {};
    const srv = createConcertServer(target, { posFor: (ca) => map[ca] ?? map[String(Number(ca))] });
    await new Promise<void>((r) => srv.listen(o.bridges!.concertPort, bridgeHost, r));
    netServers.push(srv);
  }
  if (o.bridges?.zvtPort !== undefined && o.bridges.zvtPosId) {
    const srv = createZvtServer(target, { posId: o.bridges.zvtPosId });
    await new Promise<void>((r) => srv.listen(o.bridges!.zvtPort, bridgeHost, r));
    netServers.push(srv);
  }
  const bridgePorts = () => netServers.map((s) => (s.address() as { port: number }).port);

  // ---------- Site public (pages pré-rendues par langue) et console ----------
  const portalDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'portal', 'public');
  const site = buildSite();
  const base = (req: FastifyRequest) => (o.publicUrl ?? `${req.protocol}://${req.host}`).replace(/\/$/, '');
  const sendFile = (req: FastifyRequest, reply: FastifyReply, f: SiteFile) => {
    reply.type(f.type).header('Cache-Control', f.cache);
    return reply.send(typeof f.body === 'string' && f.type.startsWith('text/html') ? f.body.replaceAll('{{BASE}}', base(req)) : f.body);
  };
  // Console (page d'administration) : servie telle quelle, non indexée.
  await app.register(fastifyStatic, {
    root: portalDir, prefix: '/portal/', cacheControl: false, index: false,
    allowedPath: (path) => /^\/(console\.html|caisse\.html|caisse\.js|caisse\.css|app\.js|styles\.css|fonts\.css|fonts\/.+|logos\/[a-z]+\.svg|exemples\/[a-z-]+\.txt|i18n\/(?!site\/).+)$/.test(path),
    setHeaders: (res, path) => {
      if (path.endsWith('.html')) { res.header('Cache-Control', 'no-cache'); res.header('X-Robots-Tag', 'noindex'); }
      else if (path.includes('/fonts/')) res.header('Cache-Control', 'public, max-age=31536000, immutable');
      else res.header('Cache-Control', 'public, max-age=600, stale-while-revalidate=86400');
    },
  });
  // Écran de paiement prêt à poser (<meridian-checkout>), chargeable depuis n'importe quelle caisse web.
  const checkoutJs = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'packages', 'checkout-ui', 'src', 'meridian-checkout.js'), 'utf8');
  app.get('/sdk/meridian-checkout.js', async (_req, reply) => reply.type('text/javascript; charset=utf-8')
    .header('Cache-Control', 'public, max-age=600').header('access-control-allow-origin', '*').send(checkoutJs));
  app.get('/', async (req, reply) => reply.header('Vary', 'Accept-Language').header('Cache-Control', 'no-cache')
    .redirect(`/${pickLang(req.headers['accept-language'])}/`, 302));
  for (const [path, f] of site.files) app.get(path, async (req, reply) => sendFile(req, reply, f));
  for (const [from, to] of site.redirects) if (!site.files.has(from)) app.get(from, async (_req, reply) => reply.redirect(to, 301));
  const llms = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'portal', 'content', 'llms.txt'), 'utf8');
  app.get('/llms.txt', async (req, reply) => reply.type('text/plain; charset=utf-8').header('Cache-Control', 'public, max-age=3600').send(llms.replaceAll('{{BASE}}', base(req))));
  app.get('/robots.txt', async (req, reply) => reply.type('text/plain; charset=utf-8').header('Cache-Control', 'public, max-age=3600')
    .send(`User-agent: *\nAllow: /\nDisallow: /v1/\nDisallow: /portal/\n\nSitemap: ${base(req)}/sitemap.xml\n`));
  app.get('/sitemap.xml', async (req, reply) => {
    const b = base(req);
    const urls = site.pages.map((p) => `  <url><loc>${b}${p.path}</loc>${Object.entries(p.alternates)
      .map(([hl, u]) => `<xhtml:link rel="alternate" hreflang="${hl}" href="${b}${u}"/>`).join('')}</url>`).join('\n');
    return reply.type('application/xml; charset=utf-8').header('Cache-Control', 'public, max-age=3600')
      .send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls}\n</urlset>\n`);
  });
  app.get('/.well-known/security.txt', async (req, reply) => {
    const b = base(req);
    const expires = new Date(Date.now() + 365 * 864e5).toISOString().slice(0, 10);
    const contact = o.securityContact ?? `mailto:security@${new URL(b).hostname}`;
    return reply.type('text/plain; charset=utf-8').header('Cache-Control', 'public, max-age=86400')
      .send(`Contact: ${contact}\nExpires: ${expires}T00:00:00.000Z\nPreferred-Languages: fr, en\nCanonical: ${b}/.well-known/security.txt\nPolicy: ${b}/fr/securite/\n`);
  });
  // ---------- Mesure d'audience sans cookie ni identifiant (exemptée de consentement) ----------
  // Compteurs agrégés par jour : page, action, langue, domaine de provenance. Purge après 25 mois.
  const EVENTS = ['view', 'cta_software', 'cta_reseller', 'cta_psp', 'demo', 'demo_terminal', 'store_connect', 'contact'] as const;
  const knownPaths = new Set(site.pages.map((pg) => pg.path));
  const memStats = new Map<string, number>();
  const Beacon = z.object({
    e: z.enum(EVENTS), p: z.string().max(160),
    l: z.enum(['fr', 'en', 'de', 'es', 'it', 'nl']).optional(),
    r: z.string().max(100).regex(/^[a-z0-9.-]*$/i).optional(),
  });
  app.post('/v1/a', async (req, reply) => {
    let raw: unknown = req.body;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { return reply.code(204).send(); } }
    const r = Beacon.safeParse(raw);
    if (!r.success || !(await allow('audience', req.ip, 120, 60_000))) return reply.code(204).send();
    const day = new Date().toISOString().slice(0, 10);
    const row = [day, knownPaths.has(r.data.p) ? r.data.p : '(autre)', r.data.e, r.data.l ?? '', (r.data.r ?? '').toLowerCase()] as const;
    if (pool) {
      await pool.query(`INSERT INTO site_stats (day, path, event, lang, ref, n) VALUES ($1,$2,$3,$4,$5,1)
        ON CONFLICT (day, path, event, lang, ref) DO UPDATE SET n = site_stats.n + 1`, [...row]);
    } else memStats.set(row.join('|'), (memStats.get(row.join('|')) ?? 0) + 1);
    return reply.code(204).send();
  });
  // Lecture des statistiques : réservée au détenteur de METRICS_TOKEN.
  app.get('/v1/metrics', async (req, reply) => {
    const token = o.metricsToken;
    const given = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (!token || given.length !== token.length || !timingSafeEqual(Buffer.from(given), Buffer.from(token))) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Route inconnue' } });
    }
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(760).default(30) }).parse(req.query);
    let rows: { day: string; path: string; event: string; lang: string; ref: string; n: number }[];
    if (pool) {
      rows = (await pool.query("SELECT to_char(day, 'YYYY-MM-DD') AS day, path, event, lang, ref, n FROM site_stats WHERE day > current_date - $1::int", [days])).rows;
    } else {
      rows = [...memStats].map(([k, n]) => { const [day, path, event, lang, ref] = k.split('|') as [string, string, string, string, string]; return { day, path, event, lang, ref, n }; });
    }
    const sum = (key: 'event' | 'path' | 'lang' | 'ref', filter = (_: typeof rows[number]) => true) => {
      const m = new Map<string, number>();
      for (const x of rows) if (filter(x)) m.set(x[key], (m.get(x[key]) ?? 0) + x.n);
      return Object.fromEntries([...m].sort((a, b) => b[1] - a[1]).slice(0, 25));
    };
    return {
      days, events: sum('event'), pages: sum('path', (x) => x.event === 'view'),
      languages: sum('lang', (x) => x.event === 'view'), referrers: sum('ref', (x) => x.event === 'view' && x.ref !== ''),
    };
  });

  app.setNotFoundHandler(async (req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/v1/') && (req.headers.accept ?? '').includes('text/html')) {
      const l = (req.url.match(/^\/(fr|en|de|es|it|nl)\//)?.[1] as Lang | undefined) ?? pickLang(req.headers['accept-language']);
      return reply.code(404).type('text/html; charset=utf-8').header('Cache-Control', 'no-cache').send(site.notFound(l).replaceAll('{{BASE}}', base(req)));
    }
    return reply.code(404).send({ error: { code: 'not_found', message: 'Route inconnue' } });
  });

  app.addHook('onClose', async () => {
    engine.kill();
    if (webhookTimer) clearInterval(webhookTimer);
    clearInterval(purgeTimer);
    await cluster?.close();
    await Promise.all(netServers.map((s) => new Promise((r) => s.close(r))));
    await pool?.end();
  });
  return { app, engine, repo, store, bridgePorts };
}
