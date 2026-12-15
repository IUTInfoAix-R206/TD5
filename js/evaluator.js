// evaluator.js - l'évaluateur : compile (algèbre), exécute et note une réponse. C'est la
// seule règle d'exactitude : la page l'appelle dans son exécutant (serve-td.js), les
// vérificateurs et les tests Node l'appellent directement. Vocabulaire : GLOSSARY.md.
//
// makeEvaluator({ engine, mode, catalog })
//   engine   { runQuery(sql, mode), runSession(prefix, answer, probes, mode) } (engine.js)
//   mode     "sql" | "algebra" ; catalog : schéma des relations (algèbre)
// evaluate(question, réponse, réponsesDesPrérequis) -> verdict { state, detail }
//   state    "exacte" | "inexacte" | "erreur" | "interrompue"
//   detail   question ordinaire : { result, g, sql } (sql : SQL compilé de l'algèbre, sinon null)
//            question LDD/LMD : { steps, g } ; réponse qui ne compile ou ne s'exécute pas : { compileError }
//   g        notation : kind ("exact" | "order" | "columns" | "wrong" | "error" | "hashfail"),
//            empreintes calculées (hashes.sorted, hashes.ordered) et tolérance appliquée
//            (tolerated : "colonnes" quand l'ordre des attributs est ignoré en algèbre, sinon null)
// execute(question, partie, réponsesDesPrérequis) -> { result } | { steps }, sans notation ;
//   lève une erreur si la partie ne compile pas (algèbre) ou échoue (LDD/LMD).

import { compileAlgebra } from "./algebra.js";
import { hashResult } from "./canon.js";
import { gradeSession, lastResult } from "./session-grade.js";
import { natureOf } from "./nature.js";

// Permutations de 0..n-1, sauf l'identité.
function permutations(n) {
  const out = [];
  const rec = (prefix, rest) => {
    if (!rest.length) { out.push(prefix); return; }
    rest.forEach((x, i) => rec(prefix.concat(x), rest.slice(0, i).concat(rest.slice(i + 1))));
  };
  rec([], [...Array(n).keys()]);
  return out.slice(1);
}

async function columnsPermuted(question, result) {
  const n = result.cols.length;
  if (n < 2 || n > 6) return false;
  for (const perm of permutations(n)) {
    const rows = result.rows.map((r) => perm.map((i) => r[i]));
    if (question.hashesSorted.includes(await hashResult(n, rows, false))) return true;
  }
  return false;
}

// Note un résultat { cols, rows } ou { error } par rapport aux empreintes attendues.
async function grade(question, result, input, mode) {
  if (result.error) return { kind: "error", message: result.error };
  const ncols = result.cols.length;
  const nrows = result.rows.length;
  const colsOk = ncols === question.expectedCols;
  const rowsOk = nrows === question.expectedRows;

  let sortedHash, orderedHash = null;
  try {
    sortedHash = await hashResult(ncols, result.rows, false);
    if (question.orderSensitive) orderedHash = await hashResult(ncols, result.rows, true);
  } catch (e) {
    return { kind: "hashfail", message: String(e && e.message || e), colsOk, rowsOk, ncols, nrows };
  }
  const hashes = { sorted: sortedHash, ordered: orderedHash };
  const sortedMatch = question.hashesSorted.includes(sortedHash);

  let exact = sortedMatch;
  let orderWrong = false;
  if (question.orderSensitive) {
    const orderedMatch = orderedHash === question.hashOrdered;
    exact = sortedMatch && orderedMatch;
    orderWrong = sortedMatch && !orderedMatch;
  }

  let kind;
  let permuted = false, roundHint = false, tolerated = null;
  if (exact) kind = "exact";
  else if (orderWrong) kind = "order";
  else kind = "wrong";
  if (kind === "wrong" && colsOk && rowsOk) {
    if (await columnsPermuted(question, result)) {
      permuted = true;
      // En algèbre relationnelle, l'ordre des attributs n'a pas de sens.
      if (mode === "algebra" && !question.orderSensitive) { kind = "exact"; tolerated = "colonnes"; }
      else kind = "columns";
    } else if (mode === "sql" && /\b(ROUND|TRUNC)\s*\(/i.test(input)) {
      roundHint = true;
    }
  }
  return { kind, colsOk, rowsOk, ncols, nrows, permuted, roundHint, hashes, tolerated };
}

const stateOf = (g) => (g.kind === "exact" ? "exacte" : g.kind === "error" ? "erreur" : "inexacte");

export function makeEvaluator({ engine, mode = "sql", catalog = null }) {
  async function evaluateSession(question, input, prereqs) {
    const run = await engine.runSession(prereqs, input, question.session.probes, question.session.mode);
    if (run.error) return { state: run.interrupted ? "interrompue" : "erreur", detail: { compileError: run.error } };
    const g = await gradeSession(question, run);
    g.state = g.exact;
    if (question.expectedCols !== null) {
      const r = lastResult(run.steps);
      g.result = r
        ? await grade(question, { cols: r.cols, rows: r.rows }, input, mode)
        : { kind: "error", message: "aucune requête d'interrogation : terminez par la requête demandée" };
      g.exact = g.state && g.result.kind === "exact";
    }
    return { state: g.exact ? "exacte" : "inexacte", detail: { steps: run.steps, g } };
  }

  async function evaluate(question, input, prereqs = []) {
    if (natureOf(question) === "session") return evaluateSession(question, input, prereqs);
    let sql = input;
    if (mode === "algebra") {
      try {
        sql = compileAlgebra(input, catalog).sql;
      } catch (e) {
        return { state: "erreur", detail: { compileError: String(e && e.message || e) } };
      }
    }
    const result = await engine.runQuery(sql, mode);
    const g = await grade(question, result, input, mode);
    const state = result.interrupted ? "interrompue" : stateOf(g);
    return { state, detail: { result, g, sql: mode === "algebra" ? sql : null } };
  }

  async function execute(question, part, prereqs = []) {
    if (natureOf(question) === "session") {
      const r = await engine.runSession(prereqs, part, [], "result");
      if (r.error) throw new Error(r.error);
      return { steps: r.steps };
    }
    const sql = mode === "algebra" ? compileAlgebra(part, catalog).sql : part;
    return { result: await engine.runQuery(sql, mode) };
  }

  // Terrain d'essai : exécute un texte quelconque, sans question ni note, sur une base neuve
  // (comme une réponse). L'algèbre est compilée ici, dans l'exécutant, comme pour une réponse.
  // → { result, sql } : result = { cols, rows } | { error } ; sql = SQL compilé (algèbre) ou null.
  async function tryRun(text) {
    if (mode !== "algebra") return { result: await engine.runQuery(text, "sql"), sql: null };
    let sql;
    try {
      sql = compileAlgebra(text, catalog).sql;
    } catch (e) {
      return { result: { error: String(e && e.message || e) }, sql: null };
    }
    return { result: await engine.runQuery(sql, "algebra"), sql };
  }

  return { evaluate, execute, tryRun };
}

// Verdict d'une réponse qui n'a pas pu s'exécuter (moteur en chargement, exécutant arrêté) :
// même forme qu'un échec rapporté par le moteur.
export function failedRun(question, message, interrupted = false) {
  const state = interrupted ? "interrompue" : "erreur";
  if (natureOf(question) === "session") return { state, detail: { compileError: message } };
  const result = interrupted ? { error: message, interrupted: true } : { error: message };
  return { state, detail: { result, g: { kind: "error", message }, sql: null } };
}

// Même chose pour une sélection exécutée seule.
export function failedPart(question, message, interrupted = false) {
  if (natureOf(question) === "session") throw new Error(message);
  return { result: interrupted ? { error: message, interrupted: true } : { error: message } };
}
