"""Envoie un webhook de TEST signé (format "mkm") à l'Edge Function.

Usage :
  python tools/send_test_webhook.py <URL_FONCTION> <SECRET> <REFERENCE_MKM> <STATUT> [EVENT_ID] [REF_FOURNISSEUR]

Exemple :
  python tools/send_test_webhook.py https://xxxx.supabase.co/functions/v1/process-provider-webhook \
      mon-secret MKM-261211-A1B2C3 COMPLETED evt-001 TEST-PAY-123

Renvoyer la même commande (même EVENT_ID) doit répondre "duplicate" sans nouvel effet.
"""
import hashlib
import hmac
import json
import sys
import urllib.error
import urllib.request
import uuid


def main() -> None:
    if len(sys.argv) < 5:
        print(__doc__)
        sys.exit(1)
    url, secret, reference, status = sys.argv[1:5]
    event_id = sys.argv[5] if len(sys.argv) > 5 else f"test-{uuid.uuid4()}"
    provider_ref = sys.argv[6] if len(sys.argv) > 6 else f"TEST-{event_id}"

    body = json.dumps({
        "event_id": event_id,
        "event_type": "transaction.status",
        "transaction_reference": reference,
        "provider_reference": provider_ref,
        "status": status.upper(),
    }).encode()
    signature = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()

    sep = "&" if "?" in url else "?"
    req = urllib.request.Request(
        f"{url}{sep}provider=mkm", data=body, method="POST",
        headers={"Content-Type": "application/json", "x-mkm-signature": signature},
    )
    try:
        with urllib.request.urlopen(req) as resp:
            print(resp.status, resp.read().decode())
    except urllib.error.HTTPError as e:
        print(e.code, e.read().decode())


if __name__ == "__main__":
    main()
