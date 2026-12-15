#!/bin/sh
# Génère assets/config.js au moment du déploiement à partir de variables d'environnement,
# pour que l'URL et la clé Supabase ne soient jamais écrites dans le dépôt GitHub.
# Utilisé par Netlify (netlify.toml) et par GitHub Pages (.github/workflows/pages.yml).
set -eu

: "${SUPABASE_URL:?Variable SUPABASE_URL manquante (URL du projet Supabase)}"
: "${SUPABASE_ANON_KEY:?Variable SUPABASE_ANON_KEY manquante (clé anon / publishable)}"

# Garde-fou : refuse une clé d'administration (service_role / secret), qui ne doit JAMAIS aller dans un site.
case "$SUPABASE_ANON_KEY" in
  sb_secret_*) echo "ERREUR : clé secrète détectée. Utilisez la clé anon / publishable." >&2; exit 1 ;;
esac
payload=$(printf '%s' "$SUPABASE_ANON_KEY" | cut -d. -f2 | tr '_-' '/+')
pad=$(( (4 - ${#payload} % 4) % 4 )); while [ "$pad" -gt 0 ]; do payload="$payload="; pad=$((pad - 1)); done
if printf '%s' "$payload" | base64 -d 2>/dev/null | grep -q '"role":"service_role"'; then
  echo "ERREUR : clé service_role détectée. Utilisez la clé anon / publishable." >&2; exit 1
fi

cat > assets/config.js <<EOF
// Généré automatiquement au déploiement (tools/build-config.sh) — ne pas modifier ni versionner.
const MKM_CONFIG = {
  url: '${SUPABASE_URL}',
  anonKey: '${SUPABASE_ANON_KEY}',
};
EOF
echo "assets/config.js généré."
