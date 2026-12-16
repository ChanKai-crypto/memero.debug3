// Cache en mémoire des lectures Supabase, pour réduire le trafic sortant (egress).
// Branché sur le client Supabase : toute écriture faite par le serveur vide
// automatiquement le cache de la table concernée (une suppression vide tout,
// à cause des cascades). Prévu pour UNE seule instance du serveur.
// Une modification faite à la main dans Supabase apparaît après expiration.
const MINUTE = 60 * 1000;
const TTL = {
  quizzes: 24 * 60 * MINUTE,
  playlists: 24 * 60 * MINUTE,
  learn_trees: 24 * 60 * MINUTE,
  learn_sections: 24 * 60 * MINUTE,
  discounts: 24 * 60 * MINUTE,
  custom_skins: 24 * 60 * MINUTE,
  users: MINUTE / 2,
};
const MAX_ENTRIES = 300;
const entries = new Map(); // clé -> { table, expires, promise }

function invalidate(table) {
  for (const [key, e] of entries) if (!table || e.table === table) entries.delete(key);
}

async function cachedFetch(input, init = {}) {
  const url = String(input && input.url ? input.url : input);
  const method = (init.method || "GET").toUpperCase();
  const match = url.match(/\/rest\/v1\/([^/?]+)/);
  if (!match) return fetch(input, init);
  const table = match[1];

  if (method !== "GET" && method !== "HEAD") {
    const scope = method === "DELETE" || table === "rpc" ? null : table;
    invalidate(scope);
    try {
      return await fetch(input, init);
    } finally {
      invalidate(scope); // une lecture lancée pendant l'écriture est jetée
    }
  }
  if (method !== "GET" || !TTL[table]) return fetch(input, init);
  // Les contenus de quiz par lots sont déjà gardés par db.listQuizzes.
  if (table === "quizzes" && /[?&]id=in\./.test(url)) return fetch(input, init);

  const h = new Headers(init.headers);
  const key = [url, h.get("accept"), h.get("range"), h.get("prefer")].join("|");
  let entry = entries.get(key);
  if (!entry || entry.expires <= Date.now()) {
    // La réponse est partagée entre les requêtes : pas de signal d'annulation individuel.
    const { signal, ...options } = init;
    entry = { table, expires: Date.now() + TTL[table] };
    entry.promise = fetch(input, { ...options, signal: AbortSignal.timeout(20000) }).then(async (r) => {
      const body = await r.text();
      if (!r.ok && entries.get(key) === entry) entries.delete(key);
      return { body, status: r.status, headers: [...r.headers] };
    });
    entry.promise.catch(() => {
      if (entries.get(key) === entry) entries.delete(key);
    });
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
  }
  const r = await entry.promise;
  return new Response(r.body, { status: r.status, headers: r.headers });
}

// Pour les classements, qui lisent jusqu'à 1000 comptes d'un coup.
function memo(fn, ttlMs) {
  const saved = new Map();
  return (...args) => {
    const key = JSON.stringify(args);
    const hit = saved.get(key);
    if (hit && hit.expires > Date.now()) return hit.promise;
    const promise = fn(...args);
    saved.set(key, { promise, expires: Date.now() + ttlMs });
    promise.catch(() => saved.delete(key));
    return promise;
  };
}

module.exports = { cachedFetch, memo };
