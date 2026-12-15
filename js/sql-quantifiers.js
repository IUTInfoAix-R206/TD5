// sql-quantifiers.js - réécrit les comparaisons quantifiées (ALL / ANY / SOME) en
// équivalents que SQLite comprend (tests : scripts/test-sql-quantifiers.mjs ; conformité à
// Oracle : sondes de scripts/oracle-compat-probes.json). Portée : sous-requête d'une seule
// expression (colonne, alias avec ou sans AS, sinon nommée q_) ; `= ALL`, `<> ANY` (rares) et
// les sous-requêtes de plusieurs colonnes sont laissés tels quels.
//
//   x >= ALL (S) -> x >= (SELECT CASE WHEN COUNT(*) = 0 THEN -9e999 WHEN COUNT(c) < COUNT(*)
//                         THEN NULL ELSE MAX(c) END FROM (S))   (sémantique Oracle : vide → vrai,
//                         NULL dans S → inconnu ; borne x'FF' pour < / <=)
//   x < ANY (S)  -> x < (SELECT MAX(c) FROM (S)) ; quantificateurs imbriqués réécrits récursivement
//   x =  ANY (S) -> x IN (S)                        ; x <> ALL (S) -> x NOT IN (S)

// Lecture sur les jetons communs d'oracle-compat.js (Rewriter : commentaires, chaînes et noms
// entre guillemets ou accentués y sont des jetons) : les bornes de la sous-requête, sa clause
// FROM et le nom de sa colonne ne se trompent pas sur un `)` ou un FROM qu'ils contiennent.
// Import circulaire (oracle-compat.js importe ce module) sans risque : aucun des deux modules
// n'utilise l'autre au chargement, seulement à l'appel.

import { Rewriter, KEYWORDS } from "./oracle-compat.js";

const CMP = ["<=", ">=", "<>", "!=", "<", ">", "="];
const QUANTIFIERS = ["ALL", "ANY", "SOME"];
const NAME = ["id", "qid"];

// Projection d'une sous-requête `SELECT [DISTINCT] … FROM …` : { r, from, a, b } (jetons de
// la projection : a ≤ … < b ; from : jeton FROM du premier niveau) ou null.
function projection(subq) {
  const r = new Rewriter(subq), t = r.t;
  if (!r.isWord(0, "SELECT")) return null;
  const a = r.isWord(1, "DISTINCT") ? 2 : 1;
  let depth = 0;
  for (let k = a; k < t.length; k++) {
    if (r.isOp(k, "(")) depth++;
    else if (r.isOp(k, ")")) depth--;
    else if (depth === 0 && r.isWord(k, "FROM")) return k > a ? { r, a, b: k } : null;
  }
  return null;
}

// Jeton qui peut terminer une expression, donc précéder un alias écrit sans AS.
function endsOperand(r, k) {
  const [kind, text] = r.t[k];
  if (kind === "id") return text.toUpperCase() === "END" || !KEYWORDS.has(text.toUpperCase());
  return kind === "qid" || kind === "num" || kind === "str" || r.isOp(k, ")");
}

// Nom de la colonne unique de la projection, tel qu'écrit : alias (avec ou sans AS) ou colonne
// seule, qualifiée ou non ; null pour une autre expression. Un mot-clé non réservé d'Oracle
// (FIRST, NEXT, KEY…) peut être un alias ; seuls END (fin d'un CASE) et NULL, derniers
// mots d'une expression, ne sont pas pris pour un alias écrit sans AS.
function projColname({ r, a, b }) {
  const t = r.t, last = b - 1;
  if (!NAME.includes(t[last][0])) return null;
  if (r.isWord(last - 1, "AS")) return last - 1 > a ? t[last][1] : null;      // expr AS alias
  if (r.isWord(last, "END", "NULL")) return null;
  if (last === a) return t[last][0] === "id" && KEYWORDS.has(t[last][1].toUpperCase()) ? null : t[last][1]; // colonne
  if (last === a + 2 && NAME.includes(t[a][0]) && r.isOp(a + 1, ".")) return t[last][1]; // t.colonne
  return endsOperand(r, last - 1) ? t[last][1] : null;                        // expr alias
}

// Projection `*` ou `t.*` : pas d'alias possible.
function isStar({ r, a, b }) {
  return (b === a + 1 && r.isOp(a, "*")) ||
    (b === a + 3 && NAME.includes(r.t[a][0]) && r.isOp(a + 1, ".") && r.isOp(a + 2, "*"));
}

// Expression unique sans nom : ` AS q_` après son dernier jeton (avant un éventuel
// commentaire) ; null si la projection a plusieurs expressions.
function aliasProjection(subq, p) {
  if (p.r.splitTop(p.a, p.b).length > 1) return null;
  const end = p.r.t[p.b - 1][3];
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

// Nom de CTE absent de l'instruction (SQLite ignore la casse) : q_, q_1, q_2…
function freshName(sql) {
  let name = "q_";
  for (let n = 1; new RegExp(`(?<![A-Za-z0-9_$#])${name}(?![A-Za-z0-9_$#])`, "i").test(sql); n++) name = `q_${n}`;
  return name;
}

export function rewriteQuantifiers(sql, cte = freshName(sql)) {
  const r = new Rewriter(sql), t = r.t;
  let out = "", i = 0;
  for (let k = 1; k < t.length; k++) {
    if (!r.isWord(k, ...QUANTIFIERS) || !r.isOp(k - 1, ...CMP) || !r.isOp(k + 1, "(")) continue;
    const close = r.matchParen(k + 1, t.length);
    if (close === null) continue;
    // build() rappelle rewriteQuantifiers sur la sous-requête (quantificateurs imbriqués).
    const repl = build(t[k - 1][1], t[k][1].toUpperCase(), sql.slice(t[k + 1][3], t[close][2]), cte);
    if (repl === null) continue;
    out += sql.slice(i, t[k - 1][2]) + repl;
    i = t[close][3];
    k = close;
  }
  return out + sql.slice(i);
}
