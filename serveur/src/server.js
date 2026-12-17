require("dotenv").config();
const path = require("path");
const express = require("express");
const cors = require("cors");
const compression = require("compression");
const { authLimiter, generalLimiter } = require("./middleware/rateLimit");

const authRoutes = require("./routes/auth.routes");
const userRoutes = require("./routes/users.routes");
const quizRoutes = require("./routes/quizzes.routes");
const adminRoutes = require("./routes/admin.routes");
const leaderboardRoutes = require("./routes/leaderboard.routes");
const billingRoutes = require("./routes/billing.routes");
const playlistsRoutes = require("./routes/playlists.routes");
const dictRoutes = require("./routes/dict.routes");
const skinsRoutes = require("./routes/skins.routes");
const discountsRoutes = require("./routes/discounts.routes");
const events = require("./utils/events");
const { startDiscountsRefresh } = require("./utils/discounts");
const { startCustomSkinsRefresh } = require("./utils/customSkins");

const app = express();

// Render (et la plupart des hébergeurs) placent le serveur derrière un
// proxy inverse : sans ce réglage, express-rate-limit verrait l'IP du
// proxy pour TOUT LE MONDE (la même pour chaque visiteur), et limiterait
// tout le monde ensemble au lieu de chacun séparément.
app.set("trust proxy", 1);

const corsOrigin = process.env.CORS_ORIGIN || "*";
app.use(
  cors({
    origin: corsOrigin === "*" ? true : corsOrigin.split(",").map((s) => s.trim()),
  })
);

// ⚠️ Le webhook Stripe a besoin du corps BRUT (non parsé en JSON) pour
// vérifier la signature d'authenticité — il doit donc être monté AVANT le
// express.json() global ci-dessous, avec son propre middleware express.raw().
app.use("/api/billing/webhook", express.raw({ type: "application/json" }));

// Réponses compressées (gzip) : les grosses listes JSON (quiz, parcours,
// arbres) pèsent 5 à 10 fois moins à envoyer -> beaucoup moins de trafic
// sortant. Jamais pour /api/events (le direct doit partir tout de suite).
app.use(
  compression({
    filter: (req, res) => (req.path === "/api/events" ? false : compression.filter(req, res)),
  })
);

// Lectures : le navigateur garde la réponse et redemande seulement « est-ce
// que ça a changé ? » (ETag). Si rien n'a changé, le serveur répond 304,
// sans renvoyer les données.
app.use("/api", (req, res, next) => {
  if (req.method === "GET" && req.path !== "/events") res.set("Cache-Control", "private, no-cache");
  next();
});
app.set("etag", "weak");

app.use(express.json({ limit: "3mb" })); // 3mb pour laisser passer les photos de profil en base64

// Pages légales (Conditions d'utilisation / Politique de confidentialité,
// FR et EN) : fichiers HTML statiques, accessibles par exemple à
// https://ton-service.onrender.com/legal/terms-fr.html — c'est vers ces
// adresses que pointe la case à cocher obligatoire de l'inscription côté
// app. Pas besoin de passer par une route API pour ça : ce sont de simples
// pages à consulter dans un navigateur.
app.use("/legal", express.static(path.join(__dirname, "../public/legal")));

// Limite générale sur toute l'API (voir middleware/rateLimit.js), puis une
// limite plus stricte spécifiquement sur les routes d'authentification
// (connexion, inscription, mot de passe oublié), où la force brute est le
// vrai risque.
app.use("/api", (req, res, next) => (req.path === "/events" ? next() : generalLimiter(req, res, next)));
app.use("/api/auth", authLimiter);

// Marqueur de version : change à chaque livraison du backend, pour
// pouvoir vérifier EN UNE SECONDE si le serveur en ligne tourne bien sur
// la dernière version livrée (au lieu de deviner) — ouvre simplement
// https://ton-service.onrender.com/api/health dans un navigateur et
// compare "backendVersion" à la valeur indiquée dans la réponse de Claude.
const BACKEND_VERSION = require("./server.version");

app.get("/api/health", (req, res) => {
  res.json({ ok: true, service: "memero-backend", backendVersion: BACKEND_VERSION, time: new Date().toISOString() });
});

// Mises à jour en direct : connexion permanente, donc montée AVANT la
// limite de requêtes générale (une connexion ouverte = une seule requête).
app.get("/api/events", events.stream);
app.use("/api", events.notifier);

app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/quizzes", quizRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/leaderboard", leaderboardRoutes);
app.use("/api/billing", billingRoutes);
app.use("/api/playlists", playlistsRoutes);
app.use("/api/skins", skinsRoutes);
app.use("/api/discounts", discountsRoutes);
app.use("/api/dict", dictRoutes); // « IA dictionnaire » locale (data/dicts)

// 404 générique pour toute route API inconnue
app.use("/api", (req, res) => {
  res.status(404).json({ error: "Route API inconnue." });
});

// Gestion d'erreur générique (évite de crasher le process sur une erreur non prévue)
app.use((err, req, res, next) => {
  console.error("[server] Erreur non gérée :", err);
  res.status(500).json({ error: "Erreur serveur." });
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`✅ Memero backend démarré sur le port ${PORT}`);
  startCustomSkinsRefresh();
  startDiscountsRefresh();
});

module.exports = app;
