// MKM FINANCE — réception des webhooks fournisseurs.
// URL : https://<projet>.supabase.co/functions/v1/process-provider-webhook?provider=<nom>
// Déployée avec --no-verify-jwt (les fournisseurs n'ont pas de jeton Supabase) :
// la sécurité repose sur la vérification cryptographique de la signature.
// Un événement n'est appliqué qu'une fois (table provider_events, unique fournisseur + id d'événement).
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";

const enc = new TextEncoder();
const env = (k: string) => Deno.env.get(k) ?? "";

async function hmacSha256Hex(secret: string, message: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const data = typeof message === "string" ? enc.encode(message) : message;
  const sig = await crypto.subtle.sign("HMAC", key, data);
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Événement normalisé, transmis à record_provider_event
type Normalized = {
  eventId: string;
  eventType: string;
  status: "PROCESSING" | "COMPLETED" | "FAILED" | null;
  transactionReference: string | null;
  providerReference: string | null;
  payload: unknown;
  rejection?: string; // si présent : enregistré en erreur, sans effet sur la transaction
  retry?: string;     // si présent : problème passager, rien n'est enregistré, réponse 503 pour que le fournisseur relance
};
type Provider = {
  badSignatureStatus: number;
  verify: (req: Request, raw: Uint8Array, rawText: string) => Promise<boolean>;
  parse: (event: Record<string, unknown>, db: SupabaseClient) => Promise<Normalized | { error: string }>;
};

// ---------------------------------------------------------------------------
// "mkm" : format interne (tests, futur surveillant blockchain testnet). Comportement inchangé.
// ---------------------------------------------------------------------------
const mkm: Provider = {
  badSignatureStatus: 401,
  async verify(req, _raw, rawText) {
    const secret = env("MKM_WEBHOOK_SECRET");
    const signature = (req.headers.get("x-mkm-signature") ?? "").toLowerCase();
    if (!secret || !signature) return false;
    return timingSafeEqual(await hmacSha256Hex(secret, rawText), signature);
  },
  async parse(event) {
    const eventId = String(event.event_id ?? "");
    const eventType = String(event.event_type ?? "");
    const status = event.status ? String(event.status) : null;
    if (!eventId || !eventType) return { error: "event_id et event_type obligatoires" };
    if (status && !["PROCESSING", "COMPLETED", "FAILED"].includes(status)) return { error: "Statut invalide" };
    return {
      eventId, eventType, status: status as Normalized["status"], payload: event,
      transactionReference: event.transaction_reference ? String(event.transaction_reference) : null,
      providerReference: event.provider_reference ? String(event.provider_reference) : null,
    };
  },
};

// ---------------------------------------------------------------------------
// "tranzak" : d'après la documentation officielle (docs.tranzak.co/webhooks/overview et
// /webhooks/verify-signature) :
//   X-Tranzak-Signature = hex(HMAC-SHA256(clé = TRANZAK_WEBHOOK_SECRET (whsec_…), message = corps BRUT))
//   Corps : { event: "payment.success" | "payment.failed" | "payment.refunded", timestamp,
//             data: { transaction_id, amount, currency, status, reference, ... } }
//   Déduplication sur data.transaction_id + event. Mauvaise signature : 403.
//   Les anciens horodatages ne sont pas rejetés (les relances réutilisent le timestamp d'origine).
// ---------------------------------------------------------------------------
function tranzakBaseUrl() {
  // La documentation donne deux bases : https://tranzak.co (guide agents + openapi.json) et
  // https://api.tranzak.co (page Authentication). Configurable par secret, défaut = contrat OpenAPI.
  return (env("TRANZAK_BASE_URL") || "https://tranzak.co").replace(/\/$/, "");
}
const sameAmount = (a: unknown, b: unknown) => Math.round(Number(a) * 100) === Math.round(Number(b) * 100);

const tranzak: Provider = {
  badSignatureStatus: 403,
  async verify(req, raw) {
    const secret = env("TRANZAK_WEBHOOK_SECRET");
    const signature = (req.headers.get("x-tranzak-signature") ?? "").trim().toLowerCase();
    if (!secret || !signature) return false;
    return timingSafeEqual(await hmacSha256Hex(secret, raw), signature);
  },
  async parse(event, db) {
    const type = String(event.event ?? "");
    const data = (event.data ?? {}) as Record<string, unknown>;
    const tid = data.transaction_id ? String(data.transaction_id) : "";
    if (!type || !tid) return { error: "event et data.transaction_id obligatoires" };
    const base: Normalized = {
      eventId: `${tid}:${type}`, eventType: type, status: null, payload: event,
      transactionReference: data.reference ? String(data.reference) : null, providerReference: tid,
    };

    // Déjà traité (webhook ou bouton « Vérifier le paiement », même clé) : doublon, sans autre contrôle.
    // record_provider_event le reconnaîtra par la contrainte d'unicité et répondra "duplicate".
    const { data: seen } = await db.from("provider_events").select("id")
      .eq("provider", "tranzak").eq("provider_event_id", base.eventId).maybeSingle();
    if (seen) return base;

    if (type === "payment.refunded") return base; // enregistré, aucun statut MKM « remboursé » dans le MVP
    if (type !== "payment.success" && type !== "payment.failed") return { ...base, rejection: `Événement inconnu : ${type}` };

    // Contrôle de cohérence avec la transaction MKM (référence envoyée à la création = référence MKM)
    const { data: tx } = await db.from("transactions")
      .select("amount, currency, provider_reference").eq("reference", base.transactionReference ?? "").maybeSingle();
    if (!tx) return { ...base, rejection: "Référence MKM inconnue" };
    if (tx.provider_reference && tx.provider_reference !== tid) return { ...base, rejection: "transaction_id différent de celui créé par MKM" };
    // MonCash/NatCash convertissent un montant USD en HTG : comparaison stricte seulement à devise égale
    if (String(data.currency) === tx.currency && !sameAmount(data.amount, tx.amount)) {
      return { ...base, rejection: `Montant ${data.amount} ${data.currency} différent de la demande (${tx.amount} ${tx.currency})` };
    }

    if (type === "payment.failed") return { ...base, status: "FAILED" };

    // payment.success : double contrôle par lecture du paiement chez Tranzak (recommandé par la documentation)
    if (env("TRANZAK_API_KEY")) {
      let res: Response;
      try {
        res = await fetch(`${tranzakBaseUrl()}/api/gateway/v1/payments/${encodeURIComponent(tid)}`, {
          headers: { "X-Api-Key": env("TRANZAK_API_KEY"), Accept: "application/json" },
        });
      } catch (e) {
        return { ...base, retry: `API Tranzak injoignable : ${(e as Error).message}` };
      }
      if (res.status >= 500 || res.status === 429) return { ...base, retry: `API Tranzak indisponible (HTTP ${res.status})` };
      const body = await res.json().catch(() => ({}));
      const apiStatus = body?.data?.status;
      // Paiement pas encore « completed » côté API : on fait relancer plutôt que de rejeter définitivement
      if (res.ok && (apiStatus === "pending" || apiStatus === "processing")) {
        return { ...base, retry: `Paiement encore « ${apiStatus} » côté API Tranzak` };
      }
      if (!res.ok || apiStatus !== "completed") {
        return { ...base, rejection: `Paiement non confirmé par l'API Tranzak (HTTP ${res.status}, statut ${apiStatus ?? "inconnu"})` };
      }
    }
    return { ...base, status: "COMPLETED" };
  },
};

// Wise, Meru, brokers : à ajouter UNIQUEMENT d'après leur documentation officielle.
const providers: Record<string, Provider> = { mkm, tranzak };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Méthode non autorisée" }, 405);

  const name = new URL(req.url).searchParams.get("provider") ?? "";
  const provider = providers[name];
  if (!provider) return json({ error: "Fournisseur non pris en charge" }, 400);

  // Corps BRUT : la signature est calculée sur les octets reçus, avant toute analyse du JSON
  const raw = new Uint8Array(await req.arrayBuffer());
  const rawText = new TextDecoder().decode(raw);
  if (!(await provider.verify(req, raw, rawText))) return json({ error: "Signature invalide" }, provider.badSignatureStatus);

  let event: Record<string, unknown>;
  try { event = JSON.parse(rawText); } catch { return json({ error: "JSON invalide" }, 400); }

  // Clé service_role fournie automatiquement par Supabase aux Edge Functions — jamais au frontend.
  const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
  const n = await provider.parse(event, db);
  if ("error" in n) return json({ error: n.error }, 400);

  if (n.retry) {
    // Problème passager : rien n'est enregistré, le fournisseur relancera (et le bouton « Vérifier » reste utilisable)
    console.warn(`${name} ${n.eventId} : ${n.retry}`);
    return json({ result: "retry", error: n.retry }, 503);
  }

  if (n.rejection) {
    // Signature valide mais contenu incohérent : conservé pour l'Admin, aucun effet sur la transaction.
    // Identifiant à part : un rejet ne doit jamais bloquer la vraie confirmation qui arriverait ensuite.
    const { error } = await db.from("provider_events").insert({
      provider: name, provider_event_id: `${n.eventId}:rejet:${crypto.randomUUID()}`, event_type: n.eventType, signature_verified: true,
      processing_status: "error", error: n.rejection, payload: n.payload, payload_reference: n.providerReference,
      processed_at: new Date().toISOString(),
    });
    if (error && error.code !== "23505") console.error("provider_events:", error.message);
    return json({ result: "rejected" }); // 200 : inutile que le fournisseur relance un contenu incohérent
  }

  const { data, error } = await db.rpc("record_provider_event", {
    p_provider: name,
    p_event_id: n.eventId,
    p_event_type: n.eventType,
    p_signature_verified: true,
    p_payload: n.payload,
    p_transaction_reference: n.transactionReference,
    p_provider_reference: n.providerReference,
    p_status: n.status,
  });
  if (error) {
    console.error("record_provider_event:", error.message);
    return json({ error: "Erreur interne" }, 500); // non-2xx : le fournisseur relancera
  }
  // "duplicate" renvoie 200 : le fournisseur ne doit pas renvoyer l'événement en boucle.
  return json({ result: data });
});
