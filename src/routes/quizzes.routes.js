const express = require("express");
const db = require("../db");
const authenticate = require("../middleware/authenticate");
const { toPublicQuiz } = require("../utils/mappers");

const router = express.Router();

function isAdminRole(user) {
  return !!user && user.role === "admin";
}

function isPremiumUser(user) {
  return !!user && (isAdminRole(user) || user.subscription.tier !== "free");
}

function canEdit(user, quiz) {
  if (!user) return false;
  if (isAdminRole(user)) return true;
  return quiz.owner_id === user.id;
}

// GET /api/quizzes
// Renvoie TOUS les quiz, y compris ceux "cachés" (membres d'un parcours
// officiel) avec hidden:true — c'est le client qui décide de ne pas les
// afficher dans la rubrique Quiz. Surtout ne PAS les retirer de cette
// réponse : le client déduit d'une absence qu'un quiz a été supprimé et
// l'efface de son cache, ce qui rendrait le parcours injouable.
router.get("/", authenticate(false), async (req, res, next) => {
  try {
    const rows = await db.listQuizzes();
    const premium = isPremiumUser(req.user);

    const list = rows.map((row) => {
      const quiz = toPublicQuiz(row);
      if (quiz.premiumOnly && !premium) {
        const { raw, config, ...locked } = quiz;
        return { ...locked, locked: true };
      }
      return { ...quiz, locked: false };
    });

    // Synchronisation incrémentale : ?since=<horodatage renvoyé la fois d'avant>.
    // Au lieu de renvoyer TOUS les quiz avec leur texte (plus de 5 000 quiz,
    // ~14 Mo, ~3 Mo compressés) à chaque relecture, on ne renvoie que les quiz
    // modifiés depuis, plus un index léger (id, date, caché, officiel, verrouillé)
    // qui permet au site de voir les suppressions et les changements d'état.
    // Sans ?since (ou un site ancien), la réponse complète est inchangée.
    const ms = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; };
    const stamp = list.reduce((m, q) => Math.max(m, ms(q.updatedAt), ms(q.createdAt)), 0);
    const since = Number(req.query.since);
    if (Number.isFinite(since) && since > 0) {
      const MARGIN = 5000; // deux enregistrements dans la même seconde
      const changed = list.filter((q) => Math.max(ms(q.updatedAt), ms(q.createdAt)) > since - MARGIN);
      // [id, date en ms, drapeaux : 1 = caché, 2 = officiel, 4 = verrouillé]
      const index = list.map((q) => [q.id, ms(q.updatedAt) || ms(q.createdAt), (q.hidden ? 1 : 0) | (q.official ? 2 : 0) | (q.locked ? 4 : 0)]);
      return res.json({ delta: true, stamp, quizzes: changed, index });
    }

    res.json({ quizzes: list, stamp });
  } catch (e) {
    next(e);
  }
});

// GET /api/quizzes/:id
router.get("/:id", authenticate(false), async (req, res, next) => {
  try {
    const row = await db.getQuizById(req.params.id);
    if (!row) return res.status(404).json({ error: "Quiz introuvable." });

    if (row.premium_only && !isPremiumUser(req.user)) {
      return res.status(403).json({ error: "Ce quiz est réservé aux comptes Premium." });
    }

    res.json({ quiz: toPublicQuiz(row) });
  } catch (e) {
    next(e);
  }
});


// Les leçons et parties s'écrivent seulement avec « # » et « ## » dans le
// texte : les anciens réglages (séparateur, marqueurs, mot-clé de leçon)
// ne sont plus gardés dans la configuration du quiz.
const REMOVED_CONFIG_KEYS = ["levelSeparator", "lessonStartMarker", "lessonEndMarker", "lessonKeywordEnabled", "lessonKeywordText", "lessonKeywordAnywhere", "lessonKeywordExtraParas"];
function cleanConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) return {};
  const out = { ...config };
  REMOVED_CONFIG_KEYS.forEach((k) => delete out[k]);
  return out;
}

// POST /api/quizzes
router.post("/", authenticate(true), async (req, res, next) => {
  try {
const { title, difficulty, format, raw, config, language, instructionLanguage, premiumOnly, official } =
      req.body || {};

    if (!title || !raw) {
      return res.status(400).json({ error: "Titre et contenu du quiz requis." });
    }
    if (premiumOnly && !isAdminRole(req.user)) {
      return res.status(403).json({ error: "Seul un administrateur peut marquer un quiz Premium." });
    }
    if (official && !isAdminRole(req.user)) {
      return res.status(403).json({ error: "Seul un administrateur peut marquer un quiz comme officiel." });
    }

    const row = await db.createQuiz({
      owner_id: req.user.id,
      owner_username: req.user.username,
      title: String(title).slice(0, 200),
      difficulty: difficulty || "normal",
      format: format || "pairs",
      raw: String(raw),
      config: cleanConfig(config),
      language: language || null,
      instruction_language: instructionLanguage || language || null,
      premium_only: !!premiumOnly,
      official: !!official,
    });

    res.status(201).json({ quiz: toPublicQuiz(row) });
  } catch (e) {
    next(e);
  }
});

// PUT /api/quizzes/:id
router.put("/:id", authenticate(true), async (req, res, next) => {
  try {
    const existing = await db.getQuizById(req.params.id);
    if (!existing) return res.status(404).json({ error: "Quiz introuvable." });
    if (!canEdit(req.user, existing)) return res.status(403).json({ error: "Non autorisé." });

    const { title, difficulty, format, raw, config, language, instructionLanguage, premiumOnly, official } =
      req.body || {};
    const patch = { updated_at: new Date().toISOString() };
    if (title) patch.title = String(title).slice(0, 200);
    if (difficulty) patch.difficulty = difficulty;
    if (format) patch.format = format;
    if (typeof raw === "string") patch.raw = raw;
    if (config) patch.config = cleanConfig(config);
    if (language !== undefined) patch.language = language;
    if (instructionLanguage !== undefined) patch.instruction_language = instructionLanguage;
    if (typeof premiumOnly === "boolean") {
      if (premiumOnly && !isAdminRole(req.user)) {
        return res.status(403).json({ error: "Seul un administrateur peut marquer un quiz Premium." });
      }
      patch.premium_only = premiumOnly;
    }
    if (typeof official === "boolean") {
      if (official && !isAdminRole(req.user)) {
        return res.status(403).json({ error: "Seul un administrateur peut marquer un quiz comme officiel." });
      }
      patch.official = official;
    }

    const row = await db.updateQuiz(req.params.id, patch);
    res.json({ quiz: toPublicQuiz(row) });
  } catch (e) {
    next(e);
  }
});

// DELETE /api/quizzes/:id
router.delete("/:id", authenticate(true), async (req, res, next) => {
  try {
    const existing = await db.getQuizById(req.params.id);
    if (!existing) return res.status(404).json({ error: "Quiz introuvable." });
    // Seul le PROPRIÉTAIRE peut supprimer via cette route. Avant, un compte
    // admin qui synchronisait son appareil pouvait effacer les quiz des
    // autres sans le vouloir. Les admins passent par /api/admin/quizzes/:id.
    if (!existing.owner_id || String(existing.owner_id) !== String(req.user.id)) {
      return res.status(403).json({ error: "Seul le créateur du quiz peut le supprimer ici." });
    }

    await db.deleteQuiz(req.params.id, req.user.id);
    res.status(204).end();
  } catch (e) {
    next(e);
  }
});

module.exports = router;
module.exports.cleanConfig = cleanConfig;
