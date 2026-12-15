// MKM FINANCE — réception des webhooks fournisseurs.
// URL : https://<projet>.supabase.co/functions/v1/process-provider-webhook?provider=<nom>
// Déployée avec --no-verify-jwt (les fournisseurs n'ont pas de jeton Supabase) :
// la sécurité repose sur la vérification cryptographique de la signature.
import { createClient } from "jsr:@supabase/supabase-js@2";

type Verifier = (req: Request, rawBody: string) => Promise<boolean>;

const enc = new TextEncoder();

async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Un vérificateur par fournisseur.
// "mkm" = format interne (HMAC-SHA256 du corps, en-tête x-mkm-signature) utilisé pour les tests
// et pour un futur surveillant blockchain testnet.
// Wise, Meru, brokers : à ajouter UNIQUEMENT d'après leur documentation officielle, une fois l'accès API obtenu.
const verifiers: Record<string, Verifier> = {
  mkm: async (req, rawBody) => {
    const secret = Deno.env.get("MKM_WEBHOOK_SECRET");
    const signature = (req.headers.get("x-mkm-signature") ?? "").toLowerCase();
    if (!secret || !signature) return false;
    return timingSafeEqual(await hmacSha256Hex(secret, rawBody), signature);
  },
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Méthode non autorisée" }, 405);

  const provider = new URL(req.url).searchParams.get("provider") ?? "";
  const verify = verifiers[provider];
  if (!verify) return json({ error: "Fournisseur non pris en charge" }, 400);

  const rawBody = await req.text();
  if (!(await verify(req, rawBody))) return json({ error: "Signature invalide" }, 401);

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({ error: "JSON invalide" }, 400);
  }

  const eventId = String(event.event_id ?? "");
  const eventType = String(event.event_type ?? "");
  const status = event.status ? String(event.status) : null;
  if (!eventId || !eventType) return json({ error: "event_id et event_type obligatoires" }, 400);
  if (status && !["PROCESSING", "COMPLETED", "FAILED"].includes(status)) {
    return json({ error: "Statut invalide" }, 400);
  }

  // Clé service_role fournie automatiquement par Supabase aux Edge Functions — jamais au frontend.
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data, error } = await supabase.rpc("record_provider_event", {
    p_provider: provider,
    p_event_id: eventId,
    p_event_type: eventType,
    p_signature_verified: true,
    p_payload: event,
    p_transaction_reference: event.transaction_reference ? String(event.transaction_reference) : null,
    p_provider_reference: event.provider_reference ? String(event.provider_reference) : null,
    p_status: status,
  });

  if (error) {
    console.error("record_provider_event:", error.message);
    return json({ error: "Erreur interne" }, 500);
  }
  // "duplicate" renvoie 200 : le fournisseur ne doit pas renvoyer l'événement en boucle.
  return json({ result: data });
});
