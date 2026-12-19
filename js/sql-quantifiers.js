// sql-quantifiers.js - réécrit les comparaisons quantifiées (ALL / ANY / SOME) en
// équivalents que SQLite comprend, avec la logique à trois valeurs d'Oracle (tests :
// scripts/test-sql-quantifiers.mjs pour le texte produit, scripts/test-session-quantificateurs.mjs
// pour les valeurs relevées sous Oracle ; sondes de scripts/oracle-compat-probes.json).
//
// x op ALL (S) est vrai si S est vide (même pour x NULL), faux si une valeur de S rend x op s
// faux, inconnu sinon s'il y a un NULL (dans x ou dans S). L'opérande x est lu à gauche du
// comparateur (expression arithmétique, appel, colonne, n-uplet) ; S est nommé par une CTE (q_) :
//   x >= ALL (S) -> (E OR (x >= MAX AND (F OR NULL)))          (< et <= : MIN)
//   x = ALL (S)  -> (E OR (x BETWEEN MAX AND MIN AND (F OR NULL)))  (n-uplet : par composante)
//   avec E = (WITH q_(q_) AS (S) SELECT COUNT(*) = 0 FROM q_), F = … COUNT(q_) = COUNT(*) …
//   x op ANY (S) -> (NOT x op' ALL (S)), op' contraire de op (> ANY : NOT <= ALL, <> ANY : NOT = ALL)
//   x =  ANY (S) -> x IN (S)  ;  x <> ALL (S) -> x NOT IN (S)   (n-uplets compris)
//   x op ALL (a, b) -> (x op a AND x op b)  ;  x op ANY (a, b) -> (x op a OR x op b)
// Sans opérande lisible (rare : PRIOR, COLLATE…), > ALL et les autres comparaisons d'ordre gardent
// l'ancienne forme approchée (borne -9e999 ou x'FF' sur l'ensemble vide, NULL de S → inconnu) :
//   x >= ALL (S) -> x >= (SELECT CASE WHEN COUNT(*) = 0 THEN -9e999 WHEN COUNT(c) < COUNT(*)
//                         THEN NULL ELSE MAX(c) END FROM (S))
//   x < ANY (S)  -> x < (SELECT MAX(c) FROM (S)) ; quantificateurs imbriqués réécrits récursivement

// Lecture sur les jetons communs (sql-tokens.js : commentaires, chaînes et noms
// entre guillemets ou accentués y sont des jetons) : les bornes de la sous-requête, sa clause
// FROM et le nom de sa colonne ne se trompent pas sur un `)` ou un FROM qu'ils contiennent.
// Import circulaire (oracle-compat.js importe ce module) sans risque : aucun des deux modules
// n'utilise l'autre au chargement, seulement à l'appel.

import { rewriteScalarSubqueries } from "./oracle-compat.js";
import { KEYWORDS } from "./sql-tokens.js";
import { SqlReader } from "./query-reading.js";

const CMP = ["<=", ">=", "<>", "!=", "<", ">", "="];
const QUANTIFIERS = ["ALL", "ANY", "SOME"];
const NAME = ["id", "qid"];

// Projection d'une sous-requête `SELECT [DISTINCT] … FROM …` : { r, from, a, b } (jetons de
// la projection : a ≤ … < b ; from : jeton FROM du premier niveau) ou null.
function projection(subq) {
  const r = new SqlReader(subq);
  if (!r.isWord(0, "SELECT")) return null;
  const a = r.isWord(1, "DISTINCT") ? 2 : 1;
  const from = r.selectAt(0).clauses.FROM;
  return from > a ? { r, a, b: from } : null;
}

// Jeton qui peut terminer une expression, donc précéder un alias écrit sans AS.
function endsOperand(r, k) {
  const { kind, upper } = r.t[k];
  if (kind === "id") return upper === "END" || !KEYWORDS.has(upper);
  return kind === "qid" || kind === "num" || kind === "str" || r.isOp(k, ")");
}

// Nom de la colonne unique de la projection, tel qu'écrit : alias (avec ou sans AS) ou colonne
// seule, qualifiée ou non ; null pour une autre expression. Un mot-clé non réservé d'Oracle
// (FIRST, NEXT, KEY…) peut être un alias ; seuls END (fin d'un CASE) et NULL, derniers
// mots d'une expression, ne sont pas pris pour un alias écrit sans AS.
function projColname({ r, a, b }) {
  const t = r.t, last = b - 1;
  if (!NAME.includes(t[last].kind)) return null;
  if (r.isWord(last - 1, "AS")) return last - 1 > a ? t[last].text : null;      // expr AS alias
  if (r.isWord(last, "END", "NULL")) return null;
  if (last === a) return t[last].kind === "id" && KEYWORDS.has(t[last].upper) ? null : t[last].text; // colonne
  if (last === a + 2 && NAME.includes(t[a].kind) && r.isOp(a + 1, ".")) return t[last].text; // t.colonne
  return endsOperand(r, last - 1) ? t[last].text : null;                        // expr alias
}

// Projection `*` ou `t.*` : pas d'alias possible.
function isStar({ r, a, b }) {
  return (b === a + 1 && r.isOp(a, "*")) ||
    (b === a + 3 && NAME.includes(r.t[a].kind) && r.isOp(a + 1, ".") && r.isOp(a + 2, "*"));
}

// Expression unique sans nom : ` AS q_` après son dernier jeton (avant un éventuel
// commentaire) ; null si la projection a plusieurs expressions.
function aliasProjection(subq, p) {
  if (p.r.splitTop(p.a, p.b).length > 1) return null;
  const end = p.r.t[p.b - 1].end;
  return subq.slice(0, end) + " AS q_" + subq.slice(end);
}

function build(op, kw, subq, cte) {
  subq = rewriteQuantifiers(subq, cte); // quantificateurs imbriqués
  if (op === "=" && (kw === "ANY" || kw === "SOME")) return `IN (${subq})`;
  if ((op === "<>" || op === "!=") && kw === "ALL") return `NOT IN (${subq})`;
  if (op === "<" || op === "<=" || op === ">" || op === ">=") {
    let agg;
    if (kw === "ALL") agg = (op === ">" || op === ">=") ? "MAX" : "MIN";
    else agg = (op === ">" || op === ">=") ? "MIN" : "MAX";
    const p = projection(subq);
    if (!p) return null;
    let name = projColname(p), head = "", from;
    if (!name && isStar(p)) {
      // SELECT * FROM (…) (membre entre parenthèses enveloppé par oracle-compat.js) : la
      // colonne unique est nommée par la liste de colonnes d'une CTE.
      name = cte;
      head = `WITH ${cte}(${cte}) AS (${subq}) `;
      from = cte;
    } else {
      if (!name) {
        subq = aliasProjection(subq, p);
        if (!subq) return null;
        name = "q_";
      }
      from = `(${subq})`;
    }
    if (kw === "ALL") {
      const bound = (op === ">" || op === ">=") ? "-9e999" : "x'FF'";
      return `${op} (${head}SELECT CASE WHEN COUNT(*) = 0 THEN ${bound} ` +
        `WHEN COUNT(${name}) < COUNT(*) THEN NULL ELSE ${agg}(${name}) END FROM ${from})`;
    }
    return `${op} (${head}SELECT ${agg}(${name}) FROM ${from})`;
  }
  return null;
}

// Nom de CTE absent de l'instruction (SQLite ignore la casse) : q_, q_1, q_2… ; aucun nom de
// l'instruction ne commence par lui, donc ses suffixes (colonnes q_1…, CTE imbriquées q_n) non plus.
function freshName(sql) {
  let name = "q_";
  for (let n = 1; new RegExp(`(?<![A-Za-z0-9_$#])${name}`, "i").test(sql); n++) name = `q_${n}x`;
  return name;
}

// Mots qui précèdent l'opérande gauche d'une comparaison (il commence juste après).
const BEFORE_OPERAND = ["WHERE", "HAVING", "AND", "OR", "NOT", "WHEN", "THEN", "ELSE", "ON", "SELECT"];
// Opérateurs qui lient plus fort qu'une comparaison : ils restent dans l'opérande.
const IN_OPERAND = ["+", "-", "*", "/", "||", "."];

// CASE qui ouvre le END en k, ou null.
function caseOf(r, k) {
  let depth = 0;
  for (let m = k; m >= 0; m--) {
    if (r.isWord(m, "END")) depth++;
    else if (r.isWord(m, "CASE") && --depth === 0) return m;
  }
  return null;
}

// Premier jeton de l'opérande gauche du comparateur en c, ou null s'il ne se lit pas sûrement
// (autre comparaison, IS, IN, BETWEEN, PRIOR…) : expression arithmétique ou de concaténation,
// colonne qualifiée, appel de fonction, CASE … END, groupe entre parenthèses ou n-uplet.
function operandStart(r, c) {
  let start = null;
  for (let m = c - 1; m >= 0; m--) {
    const { kind, upper } = r.t[m];
    if (r.isOp(m, ")")) {
      const open = r.openOf(m);
      if (open === null) return null;
      start = m = open;
    } else if (r.isWord(m, "END")) {
      const open = caseOf(r, m);
      if (open === null) return null;
      start = m = open;
    } else if (r.isOp(m, "(", ",") || r.isWord(m, ...BEFORE_OPERAND)) break;
    else if (r.isOp(m, ...IN_OPERAND)) start = m;
    else if (kind === "id" && KEYWORDS.has(upper)) return null;
    else if (kind === "id" || kind === "qid" || kind === "num" || kind === "str") start = m;
    else return null;
  }
  // Un opérande ne commence ni ne finit par un opérateur binaire (seuls + et - unaires).
  if (start === null || r.isOp(c - 1, ...IN_OPERAND)) return null;
  return r.isOp(start, "*", "/", "||", ".") ? null : start;
}

// Composantes d'un opérande : n-uplet (a, b) entre parenthèses, sinon l'opérande seul.
function components(r, sql, start, end) {
  const whole = sql.slice(r.t[start].start, r.t[end].end);
  if (!r.isOp(start, "(") || r.matchParen(start, end + 1) !== end) return [whole];
  const parts = r.splitTop(start + 1, end);
  if (parts.length < 2) return [whole];
  return parts.map(([a, b]) => (a < b ? sql.slice(r.t[a].start, r.t[b - 1].end) : null));
}

const CONTRARY = { "<": ">=", "<=": ">", ">": "<=", ">=": "<", "=": "<>", "<>": "=", "!=": "=" };

// x op ALL (S), exact (voir l'en-tête) : xs, composantes de x ; null si S n'a pas autant de
// colonnes que x (ou si un n-uplet est comparé par < ou >, refusé par Oracle).
function exactAll(op, xs, subq, cte) {
  // WITH … SELECT : arité contrôlée par SQLite (liste de colonnes de la CTE, error-explain.js).
  const p = projection(subq);
  if (!p && !/^\s*WITH\b/i.test(subq)) return null;
  if (p && !isStar(p) && p.r.splitTop(p.a, p.b).length !== xs.length) return null;
  if (xs.length > 1 && op !== "=") return null;
  const cols = xs.length === 1 ? [cte] : xs.map((_, i) => `${cte}${i + 1}`);
  const sub = (expr) => `(WITH ${cte}(${cols.join(", ")}) AS (${subq}) SELECT ${expr} FROM ${cte})`;
  const full = sub(cols.map((c) => `COUNT(${c}) = COUNT(*)`).join(" AND "));
  const test = op === "="
    ? xs.map((x, i) => `${x} BETWEEN ${sub(`MAX(${cols[i]})`)} AND ${sub(`MIN(${cols[i]})`)}`).join(" AND ")
    : `${xs[0]} ${op} ${sub(`${op[0] === ">" ? "MAX" : "MIN"}(${cols[0]})`)}`;
  return `(${sub("COUNT(*) = 0")} OR (${test} AND (${full} OR NULL)))`;
}

// Comparaison quantifiée lue de l'opérande x (jetons start..c-1) à la parenthèse fermante :
// texte de remplacement, ou null (la comparaison reste telle quelle).
function exact(r, sql, start, c, kw, subq, cte) {
  const op = r.t[c].text, xs = components(r, sql, start, c - 1);
  if (xs.includes(null)) return null;
  const x = sql.slice(r.t[start].start, r.t[c - 1].end);
  const sr = new SqlReader(subq);
  if (!sr.isWord(0, "SELECT", "WITH")) {
    // Liste de valeurs : une comparaison par valeur.
    const items = sr.splitTop(0, sr.t.length);
    if (items.some(([a, b]) => a >= b)) return null;
    const join = kw === "ALL" ? " AND " : " OR ";
    // Une sous-requête de la liste est une valeur scalaire (ORA-01427 au-delà d'une ligne) :
    // enveloppée ici, rewriteScalarSubqueries ayant laissé l'intérieur de ALL (…).
    return rewriteScalarSubqueries(
      `(${items.map(([a, b]) => `${x} ${op} ${subq.slice(sr.t[a].start, sr.t[b - 1].end)}`).join(join)})`);
  }
  subq = rewriteQuantifiers(subq, `${cte}n`); // quantificateurs imbriqués
  if (op === "=" && kw !== "ALL") return `${x} IN (${subq})`;
  if ((op === "<>" || op === "!=") && kw === "ALL") return `${x} NOT IN (${subq})`;
  if (kw === "ALL") return exactAll(op, xs, subq, cte);
  const all = exactAll(CONTRARY[op], xs, subq, cte);
  return all === null ? null : `(NOT ${all})`;
}

export function rewriteQuantifiers(sql, cte = freshName(sql)) {
  const r = new SqlReader(sql), t = r.t;
  let out = "", i = 0;
  for (let k = 1; k < t.length; k++) {
    if (!r.isWord(k, ...QUANTIFIERS) || !r.isOp(k - 1, ...CMP) || !r.isOp(k + 1, "(")) continue;
    const close = r.matchParen(k + 1, t.length);
    if (close === null) continue;
    const kw = t[k].upper;
    // ALL ((SELECT …)) : Oracle y lit la sous-requête elle-même, pas une liste d'une valeur.
    let a = k + 1, b = close;
    while (r.isOp(a + 1, "(") && r.matchParen(a + 1, b) === b - 1 && r.isWord(a + 2, "SELECT", "WITH")) { a++; b--; }
    const subq = sql.slice(t[a].end, t[b].start);
    const start = operandStart(r, k - 1);
    let from = t[k - 1].start, repl = null;
    if (start !== null && t[start].start >= i) {
      repl = exact(r, sql, start, k - 1, kw, subq, cte);
      if (repl !== null) from = t[start].start;
    }
    // Sans opérande lisible : ancienne forme (build() rappelle rewriteQuantifiers sur la
    // sous-requête, quantificateurs imbriqués).
    if (repl === null) repl = build(t[k - 1].text, kw, subq, cte);
    if (repl === null) continue;
    out += sql.slice(i, from) + repl;
    i = t[close].end;
    k = close;
  }
  return out + sql.slice(i);
}
