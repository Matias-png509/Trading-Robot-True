// MKM FINANCE — exécution automatique d'une opération via l'API du fournisseur.
// Appelée par le site juste après la création d'une opération (et par le bouton Admin « Relancer »).
// Règles :
//  - l'utilisateur doit être le propriétaire de l'opération ou un Admin (vérifié via RLS) ;
//  - un verrou en base (claim_auto_execution) empêche toute double exécution ;
//  - l'id de la transaction est transmis au fournisseur comme clé d'idempotence ;
//  - si l'API n'est pas configurée ou échoue, l'opération passe en ÉCHEC avec un message clair
//    (aucun traitement manuel) : le client la recommence. Aucun paiement n'est jamais simulé.
//  - action "capabilities" : liste des services réellement exécutables (le site masque les autres).
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";

type Tx = {
  id: string; reference: string; transaction_type: string; amount: string; currency: string; net_amount: string;
  target_currency: string | null; recipient_identifier: string | null; recipient_name: string | null;
  blockchain_network: string | null; blockchain_address: string | null; service_id: string;
  user_id: string; payment_method_id: string | null; description: string | null;
  status: string; provider_reference: string | null;
};
type Service = { slug: string; category: string; name: string };
type Result =
  | { outcome: "submitted"; providerReference: string; status?: "PROCESSING" | "COMPLETED"; paymentUrl?: string; simulated?: boolean }
  | { outcome: "not_configured"; reason: string }
  | { outcome: "skipped"; reason: string }
  | { outcome: "error"; error: string };
type Ctx = { db: SupabaseClient };
type Adapter = { name: string; execute: (tx: Tx, svc: Service, ctx: Ctx) => Promise<Result> };

const env = (k: string) => Deno.env.get(k) ?? "";
const notConfigured = (name: string, vars: string[]): Result =>
  ({ outcome: "not_configured", reason: `${name} : secrets manquants (${vars.join(", ")})` });

// ---------------------------------------------------------------------------
// Adaptateurs. Chaque intégration réelle se code ici, UNIQUEMENT d'après la
// documentation officielle du fournisseur, avec un accès API autorisé.
// Tant que ses secrets ne sont pas définis (supabase secrets set ...), l'adaptateur
// répond "not_configured" et l'opération passe en traitement manuel.
// ---------------------------------------------------------------------------
const wise: Adapter = {
  name: "Wise",
  async execute() {
    const vars = ["WISE_API_TOKEN", "WISE_PROFILE_ID"];
    if (vars.some((v) => !env(v))) return notConfigured("Wise", vars);
    // À implémenter avec la documentation Wise Platform (compte Wise Business requis) :
    //  1. devis (quote) pour amount/currency ; 2. destinataire (recipient_identifier, recipient_name) ;
    //  3. virement avec customerTransactionId = tx.id (idempotence) ; 4. financement du virement ;
    //  5. renvoyer { outcome: "submitted", providerReference: <id du virement Wise> }.
    // La confirmation finale arrive par webhook (vérificateur "wise" à ajouter dans process-provider-webhook).
    return { outcome: "not_configured", reason: "Wise : intégration à finaliser d'après la documentation officielle" };
  },
};

const meru: Adapter = {
  name: "Meru",
  async execute() {
    const vars = ["MERU_API_KEY"];
    if (vars.some((v) => !env(v))) return notConfigured("Meru", vars);
    return { outcome: "not_configured", reason: "Meru : intégration à finaliser d'après la documentation officielle" };
  },
};

const broker: Adapter = {
  name: "Broker",
  async execute(_tx, svc) {
    const vars = [`BROKER_${svc.slug.toUpperCase().replace(/-/g, "_")}_API_KEY`];
    if (vars.some((v) => !env(v))) return notConfigured(svc.name, vars);
    return { outcome: "not_configured", reason: `${svc.name} : intégration à finaliser d'après la documentation officielle` };
  },
};

// Crypto : les clés privées ne sont JAMAIS dans Supabase. Les retraits sont envoyés à un
// service de signature externe et sécurisé (à mettre en place), selon ce contrat MKM :
//   POST {CRYPTO_SIGNER_URL}/withdrawals   Authorization: Bearer {CRYPTO_SIGNER_TOKEN}
//   { idempotency_key, reference, asset, network, address, amount }  →  { id, status }
const cryptoSigner: Adapter = {
  name: "Signataire crypto",
  async execute(tx) {
    if (tx.transaction_type !== "withdrawal") {
      return { outcome: "skipped", reason: "Dépôt crypto : confirmé à la réception sur la blockchain (surveillance / webhook)" };
    }
    const vars = ["CRYPTO_SIGNER_URL", "CRYPTO_SIGNER_TOKEN"];
    if (vars.some((v) => !env(v))) return notConfigured("Signataire crypto", vars);
    const res = await fetch(`${env("CRYPTO_SIGNER_URL").replace(/\/$/, "")}/withdrawals`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env("CRYPTO_SIGNER_TOKEN")}` },
      body: JSON.stringify({
        idempotency_key: tx.id, reference: tx.reference, asset: tx.currency,
        network: tx.blockchain_network, address: tx.blockchain_address, amount: tx.net_amount,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.id) return { outcome: "error", error: `Signataire crypto HTTP ${res.status}` };
    return { outcome: "submitted", providerReference: String(body.id) };
  },
};

// ---------------------------------------------------------------------------
// Tranzak (dépôts MonCash / NatCash) — d'après la documentation officielle :
//   docs.tranzak.co/api/create-payment, /api/retrieve-payment, tranzak.co/ai (guide d'intégration).
//   POST {base}/api/gateway/v1/payments   en-tête X-Api-Key: TRANZAK_API_KEY
//   corps : amount, currency (HTG|USD), payment_method (moncash|natcash), customer_name, reference, ...
//   réponse 201 (champs à la racine) : transaction_id, amount, currency, status, payment_url
//   Pas de clé d'idempotence chez Tranzak : on vérifie d'abord GET /payments/reference/{reference}.
//   Le paiement n'est JAMAIS confirmé ici : seulement par webhook signé ou vérification API.
// ---------------------------------------------------------------------------
function tranzakBaseUrl() {
  // Deux bases dans la documentation (https://tranzak.co et https://api.tranzak.co) : configurable.
  return (env("TRANZAK_BASE_URL") || "https://tranzak.co").replace(/\/$/, "");
}
async function tranzakFetch(path: string, init: RequestInit = {}) {
  const res = await fetch(`${tranzakBaseUrl()}/api/gateway/v1${path}`, {
    ...init,
    headers: { "X-Api-Key": env("TRANZAK_API_KEY"), Accept: "application/json", "Content-Type": "application/json" },
  });
  return { res, body: await res.json().catch(() => ({})) as Record<string, any> };
}

const tranzakDeposit: Adapter = {
  name: "Tranzak",
  async execute(tx, _svc, { db }) {
    if (!env("TRANZAK_API_KEY")) return notConfigured("Tranzak", ["TRANZAK_API_KEY"]);
    if (!["HTG", "USD"].includes(tx.currency)) return { outcome: "error", error: "Tranzak n'accepte que HTG et USD" };

    const { data: method } = await db.from("payment_methods").select("method_name").eq("id", tx.payment_method_id ?? "").maybeSingle();
    const paymentMethod = String(method?.method_name ?? "").toLowerCase();
    if (!["moncash", "natcash"].includes(paymentMethod)) return { outcome: "error", error: "Moyen de paiement MonCash ou NatCash requis" };

    // Anti-doublon (pas d'idempotence côté Tranzak) : un paiement existe-t-il déjà pour cette référence ?
    const existing = await tranzakFetch(`/payments/reference/${encodeURIComponent(tx.reference)}`);
    if (existing.res.ok && existing.body?.data?.transaction_id) {
      const st = existing.body.data.status;
      if (st === "pending" || st === "processing" || st === "completed") {
        // Le lien de paiement n'est pas renvoyé par la lecture : le client reprend depuis le détail de l'opération.
        return { outcome: "submitted", providerReference: String(existing.body.data.transaction_id) };
      }
    }

    const { data: profile } = await db.from("profiles").select("full_name, email, phone").eq("id", tx.user_id).single();
    const { res, body } = await tranzakFetch("/payments", {
      method: "POST",
      body: JSON.stringify({
        amount: Number(tx.amount),
        currency: tx.currency,
        payment_method: paymentMethod,
        customer_name: profile?.full_name || profile?.email || "Client MKM",
        customer_email: profile?.email || undefined,
        customer_phone: profile?.phone || undefined,
        reference: tx.reference,
        description: `MKM FINANCE ${tx.reference}`,
        metadata: { mkm_transaction_id: tx.id },
      }),
    });
    if (res.status !== 201 || !body.transaction_id) {
      return { outcome: "error", error: `Tranzak HTTP ${res.status} ${body.error ?? ""} ${body.message ?? ""}`.trim() };
    }
    // Mode Test Tranzak + MonCash (documentation, section 9 « Sandbox ») : réponse test_mode/simulated, et le
    // payment_url est un lien MonCash sandbox « qui ne fait rien » (MonCash affiche « Erreur système »).
    // On n'y envoie donc pas le client : le paiement simulé se confirme par POST /payments/{id}/verify
    // (page de retour MKM ou bouton « Vérifier le paiement »). En mode réel, le vrai lien MonCash est utilisé.
    const simulated = body.test_mode === true && body.simulated === true && paymentMethod === "moncash";
    const url = !simulated && typeof body.payment_url === "string" && body.payment_url.startsWith("https://") ? body.payment_url : undefined;
    return { outcome: "submitted", providerReference: String(body.transaction_id), paymentUrl: url, simulated };
  },
};

// Vérification d'un paiement Tranzak auprès du fournisseur (rapprochement, ex. MonCash sandbox sans webhook).
// POST /payments/{transaction_id}/verify → data.status (pending|processing|completed|failed).
// Le résultat passe par record_provider_event avec la même clé que le webhook : jamais appliqué deux fois.
async function verifyTranzak(tx: Tx, db: SupabaseClient) {
  if (!env("TRANZAK_API_KEY")) return { result: "not_configured" };
  if (!tx.provider_reference) return { result: "no_payment" };
  const { res, body } = await tranzakFetch(`/payments/${encodeURIComponent(tx.provider_reference)}/verify`, { method: "POST" });
  const st = body?.data?.status;
  if (!res.ok || !st) return { result: "error", error: `Tranzak HTTP ${res.status}` };
  if (st !== "completed" && st !== "failed") return { result: "pending", status: st };
  const event = st === "completed" ? "payment.success" : "payment.failed";
  const { data, error } = await db.rpc("record_provider_event", {
    p_provider: "tranzak", p_event_id: `${tx.provider_reference}:${event}`, p_event_type: `${event} (vérification API)`,
    p_signature_verified: true, p_payload: body, p_transaction_reference: tx.reference,
    p_provider_reference: tx.provider_reference, p_status: st === "completed" ? "COMPLETED" : "FAILED",
  });
  if (error) return { result: "error", error: error.message };
  return { result: data, status: st };
}

function pickAdapter(tx: Tx, svc: Service): Adapter | Result {
  if (svc.slug === "tranzak") {
    return tx.transaction_type === "deposit" ? tranzakDeposit
      : { outcome: "skipped", reason: "Tranzak n'est utilisé que pour les dépôts" };
  }
  if (tx.transaction_type === "deposit" && svc.category !== "crypto") {
    return { outcome: "skipped", reason: "Dépôt : crédité après réception des fonds (preuve ou notification du fournisseur)" };
  }
  if (svc.category === "crypto") return cryptoSigner;
  if (svc.slug === "wise") return wise;
  if (svc.slug === "meru") return meru;
  if (svc.category === "broker") return broker;
  return { outcome: "not_configured", reason: `Aucune API pour le service ${svc.name}` };
}

// ---------------------------------------------------------------------------
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Méthode non autorisée" }, 405);

  const authHeader = req.headers.get("Authorization") ?? "";
  let id = "", action = "execute";
  try {
    const b = await req.json();
    id = String(b.transaction_id ?? "");
    action = String(b.action ?? "execute");
  } catch { /* corps invalide */ }
  if (!["execute", "verify", "capabilities"].includes(action)) return json({ error: "Action invalide" }, 400);

  // Services réellement exécutables automatiquement (aucune donnée sensible : juste des identifiants)
  if (action === "capabilities") {
    const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
    const { data: setting } = await admin.from("admin_settings").select("setting_value")
      .eq("setting_key", "auto_execution_enabled").maybeSingle();
    if (setting && setting.setting_value === false) return json({ services: [] });
    const { data: list } = await admin.from("services")
      .select("id, slug, category, supported_operations, processing_mode").eq("is_active", true);
    const services = (list ?? []).filter((s) => s.processing_mode !== "manual").map((s) => {
      const ops = (s.supported_operations ?? []) as string[];
      let usable: string[] = [];
      if (s.slug === "tranzak" && env("TRANZAK_API_KEY")) usable = ops.filter((o) => o === "deposit");
      else if (s.category === "crypto" && env("CRYPTO_SIGNER_URL") && env("CRYPTO_SIGNER_TOKEN")) usable = ops.filter((o) => o === "withdrawal");
      // Wise, Meru, brokers : à ajouter ici quand leur intégration sera réellement codée
      return { id: s.id, operations: usable };
    }).filter((s) => s.operations.length);
    return json({ services });
  }

  if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: "transaction_id invalide" }, 400);

  // 1. Accès : la lecture passe par RLS avec le jeton de l'utilisateur (propriétaire ou Admin)
  const asUser = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: authHeader } } });
  const { data: visible } = await asUser.from("transactions").select("id").eq("id", id).maybeSingle();
  if (!visible) return json({ error: "Accès refusé" }, 403);

  const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));

  // Vérification d'un paiement déjà créé chez le fournisseur (aucun nouveau paiement)
  if (action === "verify") {
    const { data: t } = await admin.from("transactions").select("*").eq("id", id).single();
    const { data: s } = await admin.from("services").select("slug").eq("id", (t as Tx).service_id).single();
    if (s?.slug !== "tranzak") return json({ result: "unsupported" });
    if (!["PENDING", "UNDER_REVIEW", "PROCESSING"].includes((t as Tx).status)) return json({ result: "final", status: (t as Tx).status });
    return json(await verifyTranzak(t as Tx, admin));
  }

  // 2. Verrou (service_role, jamais exposé au navigateur)
  const { data: claimed, error: claimErr } = await admin.rpc("claim_auto_execution", { p_id: id });
  if (claimErr) { console.error(claimErr.message); return json({ error: "Erreur interne" }, 500); }
  if (!claimed) return json({ result: "nothing_to_do" });
  const tx = claimed as Tx;

  const { data: svc } = await admin.from("services").select("slug, category, name").eq("id", tx.service_id).single();
  const picked = pickAdapter(tx, svc as Service);
  let result: Result;
  let provider = "MKM";
  if ("execute" in picked) {
    provider = picked.name;
    try { result = await picked.execute(tx, svc as Service, { db: admin }); }
    catch (e) { result = { outcome: "error", error: e instanceof Error ? e.message : String(e) }; }
  } else {
    result = picked;
  }

  // 3. Résultat enregistré en base (transition de statut + journal)
  const { error: recErr } = await admin.rpc("record_auto_result", {
    p_id: id, p_outcome: result.outcome, p_provider: provider,
    p_provider_reference: result.outcome === "submitted" ? result.providerReference : null,
    p_status: result.outcome === "submitted" ? (result.status ?? null) : null,
    p_error: result.outcome === "error" ? result.error : "reason" in result ? result.reason : null,
    p_payment_url: result.outcome === "submitted" ? (result.paymentUrl ?? null) : null,
  });
  if (recErr) { console.error(recErr.message); return json({ error: "Erreur interne" }, 500); }
  // payment_url : le site y redirige le client (paiement MonCash/NatCash). Ce n'est PAS une confirmation.
  return json({
    result: result.outcome, provider,
    payment_url: result.outcome === "submitted" ? (result.paymentUrl ?? null) : null,
    simulated: result.outcome === "submitted" && result.simulated === true,   // mode Test MonCash : aucune page de paiement réelle
  });
});
