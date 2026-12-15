// sql-quantifiers.js - réécrit les comparaisons quantifiées (ALL / ANY / SOME) en
// équivalents que SQLite comprend (tests : scripts/test-sql-quantifiers.mjs ; conformité à
// Oracle : sondes de scripts/oracle-compat-probes.json). Portée : sous-requête mono-colonne
// (colonne simple nommée) ; `= ALL`, `<> ANY` (rares) et les sous-requêtes à projection
// complexe sont laissés tels quels.
//
//   x >= ALL (S) -> x >= (SELECT CASE WHEN COUNT(*) = 0 THEN -9e999 WHEN COUNT(c) < COUNT(*)
//                         THEN NULL ELSE MAX(c) END FROM (S))   (sémantique Oracle : vide → vrai,
//                         NULL dans S → inconnu ; borne x'FF' pour < / <=)
//   x < ANY (S)  -> x < (SELECT MAX(c) FROM (S)) ; quantificateurs imbriqués réécrits récursivement
//   x =  ANY (S) -> x IN (S)                        ; x <> ALL (S) -> x NOT IN (S)

const CMP = ["<=", ">=", "<>", "!=", "<", ">", "="]; // plus longs d'abord
const IDENT = "[A-Za-z_][A-Za-z0-9_]*";
const QUANT = /\b(ALL|ANY|SOME)\b/gi;
const WORD = /[A-Za-z0-9_]/;

function findBalanced(s, openIdx) {
  let depth = 0, i = openIdx, inStr = false;
  while (i < s.length) {
    const c = s[i];
    if (inStr) {
      if (c === "'") {
        if (i + 1 < s.length && s[i + 1] === "'") { i += 2; continue; }
        inStr = false;
      }
    } else if (c === "'") inStr = true;
    else if (c === "(") depth++;
    else if (c === ")") { depth--; if (depth === 0) return i; }
    i++;
  }
  return -1;
}

function firstTopLevelFrom(body) {
  let depth = 0, i = 0, inStr = false;
  while (i < body.length) {
    const c = body[i];
    if (inStr) {
      if (c === "'") {
        if (i + 1 < body.length && body[i + 1] === "'") { i += 2; continue; }
        inStr = false;
      }
    } else if (c === "'") inStr = true;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && body.slice(i, i + 4).toUpperCase() === "FROM"
             && (i === 0 || !WORD.test(body[i - 1]))
             && (i + 4 >= body.length || !WORD.test(body[i + 4]))) return i;
    i++;
  }
  return -1;
}

function projColname(subq) {
  const m = /^\s*SELECT\s+/i.exec(subq);
  if (!m) return null;
  let body = subq.slice(m[0].length);
  const md = /^DISTINCT\s+/i.exec(body);
  if (md) body = body.slice(md[0].length);
  const f = firstTopLevelFrom(body);
  if (f < 0) return null;
  const proj = body.slice(0, f).trim();
  let mm = new RegExp("\\bAS\\s+(" + IDENT + ")\\s*$", "i").exec(proj);
  if (mm) return mm[1];
  mm = new RegExp("^(" + IDENT + ")(?:\\.(" + IDENT + "))?$").exec(proj);
  if (mm) return mm[2] || mm[1];
  return null;
}

// `SELECT expr FROM …` → `SELECT expr AS q_ FROM …` (expression unique sans alias), pour
// pouvoir écrire MAX(q_) ; null si la projection n'est pas une expression unique.
function aliasProjection(subq) {
  const m = /^\s*SELECT\s+(DISTINCT\s+)?/i.exec(subq);
  if (!m) return null;
  const body = subq.slice(m[0].length);
  const f = firstTopLevelFrom(body);
  if (f < 0) return null;
  const proj = body.slice(0, f).replace(/\s+$/, "");
  let depth = 0;
  for (const c of proj) {
    depth += (c === "(" ? 1 : 0) - (c === ")" ? 1 : 0);
    if (depth === 0 && c === ",") return null;
  }
  return subq.slice(0, m[0].length) + proj + " AS q_ " + body.slice(f);
}

// Projection `*` ou `t.*` : pas d'alias possible.
function isStar(subq) {
  const m = /^\s*SELECT\s+(DISTINCT\s+)?/i.exec(subq);
  if (!m) return false;
  const body = subq.slice(m[0].length);
  const f = firstTopLevelFrom(body);
  return f >= 0 && /^(?:[A-Za-z_][A-Za-z0-9_]*\s*\.\s*)?\*$/.test(body.slice(0, f).trim());
}

function build(op, kw, subq, cte) {
  subq = rewriteQuantifiers(subq, cte); // quantificateurs imbriqués
  if (op === "=" && (kw === "ANY" || kw === "SOME")) return `IN (${subq})`;
  if ((op === "<>" || op === "!=") && kw === "ALL") return `NOT IN (${subq})`;
  if (op === "<" || op === "<=" || op === ">" || op === ">=") {
    let agg;
    if (kw === "ALL") agg = (op === ">" || op === ">=") ? "MAX" : "MIN";
    else agg = (op === ">" || op === ">=") ? "MIN" : "MAX";
    let name = projColname(subq), head = "", from;
    if (!name && isStar(subq)) {
      // SELECT * FROM (…) (membre entre parenthèses enveloppé par oracle-compat.js) : la
      // colonne unique est nommée par la liste de colonnes d'une CTE.
      name = cte;
      head = `WITH ${cte}(${cte}) AS (${subq}) `;
      from = cte;
    } else {
      if (!name) {
        subq = aliasProjection(subq);
        name = subq ? projColname(subq) : null;
      }
      if (!name) return null;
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
  let out = "", i = 0, m;
  // Expression régulière locale : build() rappelle rewriteQuantifiers (récursion), qui
  // ne doit pas déplacer le lastIndex de l'appel en cours.
  const quant = new RegExp(QUANT.source, QUANT.flags);
  while ((m = quant.exec(sql)) !== null) {
    if (m.index < i) continue; // déjà consommé par une réécriture précédente
    const kw = m[1].toUpperCase();
    let j = m.index - 1;
    while (j >= 0 && /\s/.test(sql[j])) j--;
    let op = null, opStart = -1;
    for (const cand of CMP) {
      const L = cand.length;
      if (j - L + 1 >= 0 && sql.slice(j - L + 1, j + 1) === cand) { op = cand; opStart = j - L + 1; break; }
    }
    if (!op) continue;
    let k = m.index + m[0].length;
    while (k < sql.length && /\s/.test(sql[k])) k++;
    if (k >= sql.length || sql[k] !== "(") continue;
    const close = findBalanced(sql, k);
    if (close < 0) continue;
    const repl = build(op, kw, sql.slice(k + 1, close), cte);
    if (repl === null) continue;
    out += sql.slice(i, opStart) + repl;
    i = close + 1;
  }
  out += sql.slice(i);
  return out;
}
