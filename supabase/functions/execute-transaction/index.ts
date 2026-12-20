// MKM FINANCE — exécution automatique d'une opération via l'API du fournisseur.
// Appelée par le site juste après la création d'une opération (et par le bouton Admin « Relancer »).
// Règles :
//  - l'utilisateur doit être le propriétaire de l'opération ou un Admin (vérifié via RLS) ;
//  - un verrou en base (claim_auto_execution) empêche toute double exécution ;
//  - l'id de la transaction est transmis au fournisseur comme clé d'idempotence ;
//  - si l'API n'est pas configurée ou échoue, l'opération reste EN ATTENTE pour un traitement
//    manuel : aucun paiement n'est jamais simulé.
import { createClient } from "jsr:@supabase/supabase-js@2";

type Tx = {
  id: string; reference: string; transaction_type: string; amount: string; currency: string; net_amount: string;
  target_currency: string | null; recipient_identifier: string | null; recipient_name: string | null;
  blockchain_network: string | null; blockchain_address: string | null; service_id: string;
};
type Service = { slug: string; category: string; name: string };
type Result =
  | { outcome: "submitted"; providerReference: string; status?: "PROCESSING" | "COMPLETED" }
  | { outcome: "not_configured"; reason: string }
  | { outcome: "skipped"; reason: string }
  | { outcome: "error"; error: string };
type Adapter = { name: string; execute: (tx: Tx, svc: Service) => Promise<Result> };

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

function pickAdapter(tx: Tx, svc: Service): Adapter | Result {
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
  let id = "";
  try { id = String((await req.json()).transaction_id ?? ""); } catch { /* corps invalide */ }
  if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: "transaction_id invalide" }, 400);

  // 1. Accès : la lecture passe par RLS avec le jeton de l'utilisateur (propriétaire ou Admin)
  const asUser = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: authHeader } } });
  const { data: visible } = await asUser.from("transactions").select("id").eq("id", id).maybeSingle();
  if (!visible) return json({ error: "Accès refusé" }, 403);

  // 2. Verrou (service_role, jamais exposé au navigateur)
  const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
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
    try { result = await picked.execute(tx, svc as Service); }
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
  });
  if (recErr) { console.error(recErr.message); return json({ error: "Erreur interne" }, 500); }
  return json({ result: result.outcome, provider });
});
