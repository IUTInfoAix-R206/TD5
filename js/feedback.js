// feedback.js - retours d'une question : ce que lit l'étudiant après une exécution notée.
// La notation elle-même est dans evaluator.js. Le contenu (queryFeedback, sessionFeedback,
// errorFeedback) ne touche pas au DOM : { error, chips: [{ text, tone, strong }] }, avec
// tone "ok", "ko" ou "warn" (tests : scripts/test-feedback.mjs). renderFeedback le met en page.

import { el } from "./ui.js";

const chip = (text, tone, strong = false) => ({ text, tone, strong });
const check = (label, ok) => chip(`${ok ? "✓" : "✗"} ${label}`, ok ? "ok" : "ko");

// Verdict d'une requête (g : evaluator.js, gradeResult).
export function queryFeedback(question, g) {
  if (g.kind === "error") {
    return { error: true, chips: [chip(g.message ? "✗ Erreur SQL : " + g.message : "✗ Erreur SQL", "ko")] };
  }
  if (g.kind === "hashfail") {
    return { error: true, chips: [chip("✗ Vérification impossible (calcul du hash) : " + g.message, "ko")] };
  }
  const chips = [
    check(`Colonnes (attendu ${question.expectedCols}, obtenu ${g.ncols})`, g.colsOk),
    check(`Lignes (attendu ${question.expectedRows}, obtenu ${g.nrows})`, g.rowsOk),
  ];
  if (g.kind === "exact") {
    chips.push(chip("✓ Résultat exact", "ok", true));
    if (g.permuted) chips.push(chip("attributs dans un autre ordre (équivalent en algèbre)", "warn"));
  } else if (g.kind === "columns") {
    chips.push(chip("≈ Contenu correct, mais les colonnes ne sont pas dans l'ordre demandé", "warn"));
  } else if (g.kind === "order") {
    chips.push(chip("≈ Contenu correct, mais l'ordre demandé n'est pas respecté", "warn"));
  } else if (g.colsOk && g.rowsOk) {
    chips.push(chip("✗ Bons nombres de colonnes/lignes, mais le contenu diffère", "ko"));
    if (g.roundHint) {
      chips.push(chip("Le résultat attendu n'est pas arrondi : retirez ROUND / TRUNC si l'énoncé ne le demande pas", "warn"));
    }
  } else {
    chips.push(chip("✗ Résultat incorrect", "ko"));
  }
  return { error: false, chips };
}

// Verdict d'une question LDD/LMD : résultat de la dernière interrogation, s'il est noté,
// puis état de la base (ou des vues) et contraintes.
export function sessionFeedback(question, g) {
  const views = question.session.mode === "views";
  const chips = g.result ? [...queryFeedback(question, g.result).chips] : [];
  if (!question.session.states.length) return { error: false, chips };
  if (g.state) {
    chips.push(chip(views ? "✓ Vue(s) conforme(s)" : "✓ État de la base exact", "ok", !g.result));
    return { error: false, chips };
  }
  chips.push(chip(views ? "✗ Les vues ne sont pas celles attendues" : "✗ La base n'est pas dans l'état attendu", "ko"));
  for (const k of g.missing) chips.push(chip(`${k} : absente`, "ko"));
  for (const k of g.extra) chips.push(chip(`${k} : en trop`, "ko"));
  for (const k of g.different) {
    chips.push(chip(views ? `${k} : colonnes ou lignes différentes` : `${k} : colonnes, clés ou lignes différentes`, "ko"));
  }
  if (!g.probes) {
    chips.push(chip(views
      ? "WITH CHECK OPTION : la vue n'accepte pas exactement les modifications attendues"
      : "Contraintes : elles n'acceptent pas exactement les valeurs attendues", "warn"));
  }
  return { error: false, chips };
}

// Erreur hors notation : compilation de l'algèbre, erreur interne de la page.
export function errorFeedback(message) {
  return { error: true, chips: [chip("✗ " + message, "ko")] };
}

// Annonces aux lecteurs d'écran : le même contenu en phrases, sans les signes ✓ ✗ ≈, et un
// résultat résumé par sa taille (la table se lit ensuite, à la demande).
const sentence = (text) => (/[.!?…]$/.test(text) ? text : text + ".");
const plural = (n, word) => `${n} ${word}${n > 1 ? "s" : ""}`;

export const feedbackText = ({ chips }) => chips.map(({ text }) => sentence(text.replace(/^[✓✗≈] /, ""))).join(" ");

export const resultText = ({ error, cols, rows }) => (error ? sentence("Erreur SQL : " + error)
  : `${plural(rows.length, "ligne")}, ${plural(cols.length, "colonne")}.`);

export function stepsText(steps) {
  const failed = steps.filter((s) => s.error !== undefined);
  if (failed.length) {
    return `${plural(steps.length, "instruction")}, ${failed.length} en erreur. ${sentence("Première erreur : " + failed[0].error)}`;
  }
  const last = steps.findLast((s) => s.rows);
  return `${plural(steps.length, "instruction")} ${steps.length > 1 ? "exécutées" : "exécutée"}.`
    + (last ? " Dernier résultat : " + resultText(last) : "");
}

// Mise en page d'un retour : une pastille par élément (classes de css/style.css).
export function renderFeedback({ error, chips }) {
  return el("div", { class: "feedback" + (error ? " feedback-error" : "") }, chips.map(({ text, tone, strong }) =>
    el("span", { class: `chip chip-${tone}` + (strong ? " chip-strong" : ""), text })));
}
