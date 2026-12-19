// oracle-conditions.js - conditions d'une requête traduite, évaluées et affichées comme Oracle 23ai.
//
//   deferConversions(sql, schema) : ordre des conditions reliées par AND ou par OR dans un WHERE. Oracle
//     évalue d'abord les moins coûteuses : les conditions simples, puis celles qui convertissent
//     un texte ou divisent, puis les sous-requêtes. SQLite suit l'ordre du texte, et
//     « s = 1 AND id = 5 » ou « 10 / (n - 1) > 1 AND n > 1 » y lèverait ORA-01722 ou ORA-01476
//     pour une ligne qu'Oracle écarte avant. Rien ne change sans conversion ni division. Ni ON, ni
//     HAVING, ni CASE : Oracle y garde l'ordre du texte.
//   booleanColumns(sql, schema, cols) : colonnes du résultat qui sont des conditions (SELECT a = 1,
//     EXISTS (…), TRUE, CASE … THEN TRUE), type BOOLEAN d'Oracle 23ai : affichées TRUE et FALSE
//     (showBooleans), là où SQLite rend 1 et 0.
// Relevé sous Oracle 23ai ; tests : scripts/test-oracle-conditions.mjs.
import { SqlReader } from "./query-reading.js";
import { operandTypes, columnResolver, TYPES } from "./oracle-types.js";

const COMPARE = ["=", "<>", "!=", "^=", "<", ">", "<=", ">="];
// Fin d'un WHERE au même niveau de parenthèses.
const AFTER_WHERE = ["GROUP", "ORDER", "HAVING", "LIMIT", "OFFSET", "UNION", "INTERSECT", "EXCEPT", "WINDOW", "RETURNING"];
// Appels qui peuvent lever une erreur selon la valeur de la ligne : indice de l'argument en cause, et
// type pour lequel la conversion ne change rien.
const RISKY = {
  ORA_TEXT_NUM: [0, "NUMBER"], ORA_AS_NUM: [0, "NUMBER"], ORA_TO_NUMBER: [0, "NUMBER"], ORA_ARG_NUM: [0, "NUMBER"],
  ORA_TEXT_DATE: [0, "DATE"], ORA_AS_DATE: [0, "DATE"], ORA_ARG_DATE: [0, "DATE"], ORA_TO_DATE: [0, null], ORA_DIV: [1, null],
  ORA_BOOL: [0, null],
};
// Calculs où un argument de texte est converti en nombre (s + 1, ROUND(s)).
const CALCULATIONS = ["ORA_ADD", "ORA_SUB", "ORA_MUL", "ORA_DIV", "ORA_ROUND", "ORA_TRUNC", "ORA_MOD"];

export function deferConversions(sql, schema) {
  if (!schema?.[TYPES] || !/\bWHERE\b/i.test(sql) || !Object.keys(RISKY).some((name) => sql.includes(name))) return sql;
  const r = new SqlReader(sql);
  const t = r.t;
  if (!t.some((x, k) => r.isWord(k, "AND", "OR"))) return sql;
  const { close, callName, caseEdge, kindOf } = operandTypes(r, schema);
  const source = (a, b) => (b > a ? sql.slice(t[a].start, t[b - 1].end) : "");
  // Jeton qui suit l'élément en k : parenthèse ou CASE … END entiers.
  const after = (k) => {
    if (r.isOp(k, "(")) return close(k) + 1 || t.length;
    if (r.isWord(k, "CASE")) return caseEdge(k, 1) + 1 || t.length;
    return k + 1;
  };
  // [a, b[ découpé au premier niveau par un mot ; le AND d'un BETWEEN n'en est pas un.
  const split = (a, b, word) => {
    const out = [];
    let from = a, between = 0;
    for (let k = a; k < b; k = after(k)) {
      if (r.isWord(k, "BETWEEN")) between++;
      else if (r.isWord(k, "AND") && between > 0) between--;
      else if (r.isWord(k, word)) { out.push([from, k]); from = k + 1; }
    }
    out.push([from, b]);
    return out;
  };
  const readsColumn = ([a, b]) => t.slice(a, b).some((x, i) => x.kind === "qid" || (x.kind === "id" && !r.isOp(a + i + 1, "(")));
  // Condition qui convertit ou divise une colonne, donc peut lever une erreur selon la ligne.
  const isRisky = ([a, b]) => {
    for (let k = a; k < b; k++) {
      const name = callName(k);
      if (CALCULATIONS.includes(name) && r.splitTop(k + 2, close(k + 1)).some((x) => readsColumn(x) && kindOf(...x) === "CHAR")) return true;
      const rule = RISKY[name];
      if (!rule) continue;
      const arg = r.splitTop(k + 2, close(k + 1))[rule[0]];
      if (!arg || !readsColumn(arg)) continue;
      const kind = kindOf(...arg);
      if (kind === null ? ["ORA_AS_NUM", "ORA_AS_DATE"].includes(name) : kind === rule[1]) continue;
      return true;
    }
    return false;
  };
  const hasQuery = ([a, b]) => t.slice(a, b).some((x, i) => r.isWord(a + i, "SELECT"));
  // Texte de [a, b[, chaque WHERE qu'il contient réordonné.
  const render = (a, b) => {
    let out = "", at = a;
    for (let k = a; k < b; k++) {
      if (!r.isWord(k, "WHERE")) continue;
      let end = k + 1;
      while (end < b && !r.isOp(end, ")", ";") && !r.isWord(end, ...AFTER_WHERE)) end = after(end);
      end = Math.min(end, b);
      if (end === k + 1) continue;
      out += sql.slice(t[at].start, t[k + 1].start) + condition(k + 1, end);
      if (end === b) return out;
      out += sql.slice(t[end - 1].end, t[end].start);
      at = end;
      k = end - 1;
    }
    return out + source(at, b);
  };
  // Morceaux de [a, b[ rendus dans l'ordre donné ; ce qui les sépare (mot, blancs, commentaires) reste en place.
  const join = (spans, order) => spans.map(([, end], i) => order[i] +
    (i + 1 < spans.length ? sql.slice(t[end - 1].end, t[spans[i + 1][0]].start) : "")).join("");
  // Conditions simples, puis conversions et divisions, puis sous-requêtes ; ordre du texte sinon.
  const arrange = (spans, texts) => {
    const risky = spans.map(isRisky);
    if (!risky.includes(true)) return join(spans, texts);
    const ranks = spans.map((x, i) => (hasQuery(x) ? 2 : risky[i] ? 1 : 0));
    return join(spans, spans.map((x, i) => i).sort((i, j) => ranks[i] - ranks[j] || i - j).map((i) => texts[i]));
  };
  const condition = (a, b) => {
    const either = split(a, b, "OR");
    if (either.some(([x, y]) => y <= x)) return source(a, b);
    if (either.length > 1) return arrange(either, either.map(([x, y]) => condition(x, y)));
    const all = split(a, b, "AND");
    if (all.some(([x, y]) => y <= x)) return source(a, b);
    const texts = all.map(([x, y]) => (r.isOp(x, "(") && close(x) === y - 1 && y - x > 2 && !r.isWord(x + 1, "SELECT", "WITH")
      ? sql.slice(t[x].start, t[x + 1].start) + condition(x + 1, y - 1) + sql.slice(t[y - 2].end, t[y - 1].end) : render(x, y)));
    return arrange(all, texts);
  };
  if (!t.length) return sql;
  return sql.slice(0, t[0].start) + render(0, t.length) + sql.slice(t[t.length - 1].end);
}

const CONDITION_WORDS = ["IN", "BETWEEN", "LIKE", "IS", "AND", "OR", "GLOB"];
const CONDITION_CALLS = new Set(["EXISTS", "ORA_REGEXP_LIKE", "ORA_BOOL"]);

export function booleanColumns(sql, schema, cols) {
  const none = cols.map(() => false);
  const r = new SqlReader(sql);
  const t = r.t;
  const reading = r.reading();
  const last = reading.statements.filter((st) => st.end > st.start).at(-1);
  if (!last || !r.isWord(last.start, "SELECT", "WITH") && !r.isOp(last.start, "(")) return none;
  // Une condition n'est possible que si un de ces mots ou opérateurs figure dans la requête.
  if (!t.some((x, k) => (x.kind === "op" && COMPARE.includes(x.text)) || r.isWord(k, "EXISTS", "TRUE", "FALSE", "NOT", "BOOLEAN", ...CONDITION_WORDS))) return none;
  const { close, callName, caseEdge, branches } = operandTypes(r, schema);
  const known = new Map();
  const isCondition = (a, b) => {
    if (b <= a) return false;
    const key = `${a},${b}`;
    if (!known.has(key)) {
      known.set(key, false);   // référence à elle-même (WITH récursif)
      known.set(key, reads(a, b));
    }
    return known.get(key);
  };
  const { family, column } = columnResolver(r, reading, schema, (a, b) => (isCondition(a, b) ? "BOOLEAN" : null));
  const reads = (a, b) => {
    if (r.isOp(a, "(") && close(a) === b - 1) {
      if (!r.isWord(a + 1, "SELECT", "WITH")) return r.splitTop(a + 1, b - 1).length === 1 && isCondition(a + 1, b - 1);
      const items = branches(a)[0]?.items;
      return items?.length === 1 && isCondition(items[0][0], items[0][1]);
    }
    if (r.isWord(a, "NOT", "EXISTS")) return true;
    if (b - a === 1 && r.isWord(a, "TRUE", "FALSE")) return true;
    if (r.isWord(a, "CASE") && caseEdge(a, 1) === b - 1) {
      let m = a + 1;
      while (m < b && !r.isWord(m, "THEN")) m = r.isOp(m, "(") ? close(m) + 1 : m + 1;
      let end = m + 1;
      while (end < b && !r.isWord(end, "WHEN", "ELSE", "END")) {
        end = r.isOp(end, "(") ? close(end) + 1 : r.isWord(end, "CASE") ? caseEdge(end, 1) + 1 : end + 1;
      }
      return isCondition(m + 1, end);
    }
    if (CONDITION_CALLS.has(callName(a)) && close(a + 1) === b - 1) return true;
    for (let k = a; k < b; k++) {
      if (r.isOp(k, "(")) { k = close(k); if (k < 0) return false; continue; }
      if (r.isWord(k, "CASE")) { k = caseEdge(k, 1); if (k < 0) return false; continue; }
      if ((t[k].kind === "op" && COMPARE.includes(t[k].text)) || r.isWord(k, ...CONDITION_WORDS)) return true;
    }
    return b - a <= 3 && family(a, b) === "BOOLEAN";
  };
  // SELECT principal : le premier hors des parenthèses (celles d'un WITH), ou celui de ((SELECT …) UNION …).
  let at = last.start;
  if (r.isWord(at, "WITH")) while (at < last.end && !r.isWord(at, "SELECT")) at = r.isOp(at, "(") ? close(at) + 1 : at + 1;
  else while (r.isOp(at, "(")) at++;
  const sel = reading.selects.find((x) => x.k === at);
  if (!sel) return none;
  const { items } = sel;
  const isStar = ([, b]) => r.isOp(b - 1, "*");
  const star = items.findIndex(isStar), stars = items.filter(isStar).length;
  if (stars === 0) return items.length === cols.length ? items.map(([a, b]) => isCondition(a, b)) : none;
  // * ou t.* : ses colonnes par leur nom ; celles d'avant et d'après, par leur place (un seul *).
  const tail = items.length - star - 1;
  return cols.map((name, i) => {
    if (stars === 1 && i < star) return isCondition(items[i][0], items[i][1]);
    if (stars === 1 && i >= cols.length - tail) return isCondition(...items[items.length - (cols.length - i)].slice(0, 2));
    return column(sel, name) === "BOOLEAN";
  });
}

export function showBooleans(rows, boolean) {
  if (!boolean.includes(true)) return rows;
  return rows.map((row) => row.map((v, i) => (boolean[i] && (v === 0 || v === 1) ? (v ? "TRUE" : "FALSE") : v)));
}
