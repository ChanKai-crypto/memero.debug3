const rateLimit = require("express-rate-limit");
const { verifyToken } = require("../utils/auth");

// Un compte administrateur (jeton valide avec le rôle « admin ») n'est pas
// soumis à la limite générale : l'import ou la réorganisation d'un arbre
// enchaîne légitimement des centaines de requêtes, et la limite de 120 par
// minute les bloquait (erreurs 429 puis nouvelles tentatives retardées).
function isAdminRequest(req) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return false;
  try {
    const payload = verifyToken(header.slice(7));
    return !!payload && payload.role === "admin";
  } catch (e) {
    return false;
  }
}

/**
 * Limite de débit sur les routes sensibles à la force brute (connexion,
 * inscription, mot de passe oublié) : au-delà de 10 tentatives en 15
 * minutes depuis la même IP, bloque avec une erreur claire plutôt que de
 * laisser un script essayer des milliers de mots de passe par seconde.
 *
 * Volontairement plus strict que la limite générale ci-dessous : ces
 * routes n'ont normalement besoin que de quelques tentatives par personne
 * réelle en 15 minutes.
 */
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Trop de tentatives. Réessaie dans quelques minutes." },
});

/**
 * Limite générale, plus permissive, appliquée à toute l'API : protège
 * contre un script qui bombarderait le serveur de requêtes (scraping
 * agressif, bug côté client qui boucle...), sans gêner un usage normal.
 */
const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: isAdminRequest,
  message: { error: "Trop de requêtes. Réessaie dans un instant." },
});

module.exports = { authLimiter, generalLimiter, isAdminRequest };
