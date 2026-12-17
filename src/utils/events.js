/**
 * Mises à jour en direct (Server-Sent Events).
 *
 * Chaque site ouvert garde une connexion /api/events. Dès qu'une
 * modification réussit sur le serveur (quiz, parcours, arbres, profil,
 * fonds, réductions…), on prévient tout de suite les sites concernés :
 *  - les changements publics vont à tout le monde ;
 *  - les changements d'un compte (ses parcours, son profil) ne vont
 *    qu'aux appareils connectés à CE compte.
 * Le site qui a fait la modification est reconnu (en-tête X-Client-Id)
 * et n'est pas prévenu de son propre changement.
 *
 * Le message ne contient que le TYPE de changement : le site relit
 * ensuite les données par les routes habituelles (mêmes droits, rien
 * de privé ne circule ici).
 */
const { verifyToken } = require("./auth");

const clients = new Set(); // { res, userId, cid }
const MAX_CLIENTS = 2000;

function send(c, data) {
  try { c.res.write("data: " + JSON.stringify(data) + "\n\n"); } catch (e) { /* connexion fermée */ }
}

function publishNow(type, userId, origin) {
  const data = { type, at: Date.now() };
  if (userId) data.scope = "user";
  for (const c of clients) {
    if (origin && c.cid === origin) continue;
    if (userId && String(c.userId) !== String(userId)) continue;
    send(c, data);
  }
}

// Regroupement : pendant l'import d'un arbre, chaque quiz/parcours
// enregistré envoyait un message à TOUS les sites ouverts, qui relisaient
// aussitôt la liste complète des quiz (plusieurs Mo), des dizaines de
// fois : le serveur saturait pendant l'import. Désormais les messages d'un
// même type sont regroupés : un seul part ~2 s après le dernier changement
// (au plus tard 6 s après le premier).
const QUIET_MS = 2000;
const MAX_WAIT_MS = 6000;
// Les changements de quiz et de parcours font relire à chaque site ouvert
// la liste complète des quiz (plus de 5 000 quiz, ~14 Mo). Pendant un gros
// import (des centaines de parcours, 15 à 20 minutes), un message toutes
// les 6 s faisait relire cette liste des centaines de fois : serveur saturé
// et quota de trafic Supabase consommé. Pour ces types-là, on attend que
// l'import se calme (20 s sans changement, au plus 2 minutes).
const HEAVY = { quizzes: 1, "public-playlists": 1, learn: 1 };
const HEAVY_QUIET_MS = 20000;
const HEAVY_MAX_WAIT_MS = 120000;
function waits(type) {
  return HEAVY[type] ? [HEAVY_QUIET_MS, HEAVY_MAX_WAIT_MS] : [QUIET_MS, MAX_WAIT_MS];
}
const pending = new Map(); // clé type|compte -> { type, userId, origin, first, timer }

function flush(key) {
  const p = pending.get(key);
  if (!p) return;
  pending.delete(key);
  clearTimeout(p.timer);
  publishNow(p.type, p.userId, p.origin);
}

function publish(type, { userId = null, origin = null } = {}) {
  const key = type + "|" + (userId || "");
  const now = Date.now();
  const p = pending.get(key);
  if (p) {
    // Changements venus de sites différents : on prévient tout le monde.
    if (p.origin !== origin) p.origin = null;
    clearTimeout(p.timer);
    const [q, mx] = waits(type);
    p.timer = setTimeout(() => flush(key), Math.max(0, Math.min(q, p.first + mx - now)));
    return;
  }
  pending.set(key, { type, userId, origin, first: now, timer: setTimeout(() => flush(key), waits(type)[0]) });
}

function publishUser(userId, type, origin) {
  if (userId) publish(type, { userId, origin });
}

/** GET /api/events — jeton dans "Authorization: Bearer …" (jamais dans l'adresse), X-Client-Id */
function stream(req, res) {
  if (clients.size >= MAX_CLIENTS) return res.status(503).end();
  let userId = null;
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (token) {
    try { userId = verifyToken(token).sub || null; } catch (e) { userId = null; }
  }
  const cid = String(req.get("x-client-id") || "").slice(0, 64);
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders && res.flushHeaders();
  res.write("retry: 3000\n\n");
  const c = { res, userId, cid };
  clients.add(c);
  send(c, { type: "hello", user: !!userId });
  // Battement régulier : garde la connexion ouverte à travers les proxys.
  const beat = setInterval(() => { try { res.write(": ping\n\n"); } catch (e) {} }, 25000);
  // Une connexion en direct ne reste jamais ouverte plus de 10 minutes : un
  // onglet oublié ne garde plus le serveur éveillé jour et nuit. Le site
  // (s'il est utilisé) se reconnecte tout seul.
  const maxLife = setTimeout(() => { try { res.end(); } catch (e) {} }, 10 * 60 * 1000);
  req.on("close", () => { clearInterval(beat); clearTimeout(maxLife); clients.delete(c); });
}

/**
 * Middleware : après toute modification réussie (POST/PUT/PATCH/DELETE),
 * en déduit qui prévenir à partir de l'adresse appelée.
 */
function notifier(req, res, next) {
  if (req.method === "GET" || req.method === "OPTIONS" || req.method === "HEAD") return next();
  res.on("finish", () => {
    if (res.statusCode >= 400) return;
    const p = (req.originalUrl || "").split("?")[0];
    const origin = req.get("x-client-id") || null;
    const me = req.user && req.user.id;
    const all = (t) => publish(t, { origin });
    if (p.startsWith("/api/quizzes")) { all("quizzes"); return; }
    if (p.startsWith("/api/users/me/playlists")) { publishUser(me, "playlists", origin); all("public-playlists"); return; }
    if (p === "/api/users/me" && req.method === "DELETE") { all("quizzes"); all("public-playlists"); return; }
    if (p.startsWith("/api/users/me") || p.startsWith("/api/billing/sync")) { publishUser(me, "profile", origin); return; }
    if (p.startsWith("/api/admin/")) {
      const m = p.match(/^\/api\/admin\/users\/([^/]+)/);
      if (m) { publishUser(m[1], "profile"); all("quizzes"); all("public-playlists"); return; }
      if (/^\/api\/admin\/(learn-trees|learn-sections)/.test(p)) { all("learn"); return; }
      if (p.startsWith("/api/admin/skins")) { all("skins"); return; }
      if (p.startsWith("/api/admin/discounts")) { all("discounts"); return; }
      // parcours, quiz, corbeille… : tout le contenu public peut avoir changé
      all("quizzes"); all("public-playlists"); all("learn");
    }
  });
  next();
}

module.exports = { publish, publishUser, stream, notifier, _clients: clients };
