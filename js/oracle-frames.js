// oracle-frames.js - fenêtres RANGE bornées par un écart : ORDER BY d RANGE BETWEEN 1 PRECEDING AND CURRENT ROW.
//
// Sur une date, Oracle compte l'écart en jours. SQLite range la date en texte, où un écart ne veut rien
// dire : la ligne n'y voit que ses ex aequo, sans erreur.
//   rewriteFrames(sql, schema), dernière passe sur le SQL traduit, quand les types sont connus, rend
//   { sql } ou { error } :
//   - ORDER BY date : la clé devient un nombre de secondes (ORA_SECONDS), l'écart aussi (1/24 → 3600) ;
//   - écart constant calculé ici : SQLite donnerait 0 pour 1/2 ; négatif : ORA-01428 ; non constant
//     (RANGE n PRECEDING, valide sous Oracle) : non simulé ;
//   - clé de texte ou TIMESTAMP : ORA-00902 ; plusieurs clés, ou bornes à l'envers : ORA-30486.
//   Une fenêtre sans écart (UNBOUNDED, CURRENT ROW) ne change pas ; une clé de type inconnu non plus.
// Tests : scripts/test-oracle-intervalles.mjs ; sous Oracle, sonde « intervalles et fenêtres de dates ».
import { SqlReader } from "./query-reading.js";
import { applyWraps, operandTypes, TYPES } from "./oracle-types.js";
import { asDate } from "./oracle-calendar.js";

const DAY = 86400;

// Date → nombre de secondes ; NULL reste NULL.
export function oraSeconds(v) {
  const date = asDate(v);
  return date === null ? null : date[0] * DAY + date[1];
}

export function rewriteFrames(sql, schema) {
  if (!schema?.[TYPES] || !/\bRANGE\b/i.test(sql)) return { sql };
  const r = new SqlReader(sql);
  const wraps = [];
  let types = null;
  for (let k = 0; k < r.t.length; k++) {
    const frame = r.isWord(k, "RANGE") ? readFrame(r, k) : null;
    if (!frame || !frame.bounds.some((b) => b.offset)) continue;
    const { keys, bounds } = frame;
    if (keys.length > 1 || (bounds[1] && bounds[0].rank > bounds[1].rank)) {
      return { error: "ORA-30486: invalid window aggregation group in the window specification - " + (keys.length > 1
        ? "avec un écart (RANGE 1 PRECEDING), la fenêtre s'ordonne par une seule expression : un nombre ou une date."
        : "la première borne doit précéder la seconde (BETWEEN 1 PRECEDING AND 1 FOLLOWING).") };
    }
    types ??= operandTypes(r, schema);
    const [a, b] = keys[0];
    const kind = types.kindOf(a, b);
    if (kind === "CHAR" || kind === "TIMESTAMP") {
      return { error: "ORA-00902: invalid datatype - avec un écart (RANGE 1 PRECEDING), la fenêtre s'ordonne par un nombre " +
        `ou une date, pas par un ${kind === "CHAR" ? "texte" : "TIMESTAMP"}. ROWS compte des lignes, quel que soit le type.` };
    }
    for (const { offset } of bounds) {
      if (!offset) continue;
      const value = constant(r, ...offset);
      if (value === null) {
        return { error: "non simulé : un écart de fenêtre qui n'est pas une constante (RANGE n PRECEDING). Comptez les lignes " +
          "voisines avec une sous-requête corrélée ou une jointure de la table avec elle-même." };
      }
      if (Number.isNaN(value)) return { error: "ORA-01476: divisor is equal to zero" };
      if (value < 0) {
        return { error: `ORA-01428: Argument ${value} is out of range. - l'écart d'une fenêtre est positif : PRECEDING ou FOLLOWING donne le sens.` };
      }
      wraps.push([...offset, "", "", String(kind === "DATE" ? seconds(value) : value)]);
    }
    if (kind === "DATE") wraps.push([a, b, "ORA_SECONDS(", ")"]);
  }
  return { sql: wraps.length ? applyWraps(sql, r.t, wraps) : sql };
}

// Écart en secondes, sans l'erreur d'arrondi de 1/24 * 86400.
function seconds(days) {
  const exact = days * DAY, whole = Math.round(exact);
  return Math.abs(exact - whole) < 1e-6 ? whole : exact;
}

// Cadre RANGE en k d'une fenêtre ordonnée : { keys : clés du ORDER BY sans leur sens, bounds : une ou deux
// bornes { rank (ordre des bornes), offset : écart [a, b[ ou null } }, ou null.
function readFrame(r, k) {
  let order = null;
  for (let m = k - 1, depth = 0; m >= 0; m--) {
    if (r.isOp(m, ")")) depth++;
    else if (r.isOp(m, "(") && depth-- === 0) break;
    else if (depth === 0 && r.isWord(m, "ORDER") && r.isWord(m + 1, "BY")) { order = m + 2; break; }
  }
  if (order === null) return null;
  const between = r.isWord(k + 1, "BETWEEN");
  const first = readBound(r, between ? k + 2 : k + 1);
  const second = first && between && r.isWord(first.end, "AND") ? readBound(r, first.end + 1) : null;
  if (!first || (between && !second)) return null;
  const keys = r.splitTop(order, k).map(([a, b]) => {
    while (b > a + 1 && r.isWord(b - 1, "ASC", "DESC", "NULLS", "FIRST", "LAST")) b--;
    return [a, b];
  });
  return { keys, bounds: second ? [first, second] : [first] };
}

function readBound(r, a) {
  if (r.isWord(a, "CURRENT")) return { rank: 2, offset: null, end: a + 2 };
  const unbounded = r.isWord(a, "UNBOUNDED");
  for (let m = a; m < r.t.length; m++) {
    if (r.isOp(m, "(")) m = r.matchParen(m, r.t.length) ?? r.t.length;
    else if (r.isOp(m, ")")) return null;
    else if (r.isWord(m, "PRECEDING")) return { rank: unbounded ? 0 : 1, offset: unbounded ? null : [a, m], end: m + 1 };
    else if (r.isWord(m, "FOLLOWING")) return { rank: unbounded ? 4 : 3, offset: unbounded ? null : [a, m], end: m + 1 };
  }
  return null;
}

// Valeur de l'expression constante [a, b[ (nombres, + - * / et parenthèses), NaN pour une division par
// zéro, null si elle n'est pas constante.
function constant(r, a, b) {
  let m = a;
  const factor = () => {
    if (r.isOp(m, "-", "+")) {
      const sign = r.isOp(m++, "-") ? -1 : 1, x = factor();
      return x === null ? null : sign * x;
    }
    if (r.isOp(m, "(")) {
      m++;
      const x = sum();
      return r.isOp(m++, ")") ? x : null;
    }
    const token = m < b ? r.t[m++] : null;
    if (token?.kind === "num") return Number(token.text);
    const text = token?.kind === "str" ? r.textOf(m - 1).trim() : "";
    return text !== "" && Number.isFinite(Number(text)) ? Number(text) : null;
  };
  const chain = (operand, ops, apply) => () => {
    let x = operand();
    while (x !== null && m < b && r.isOp(m, ...ops)) {
      const op = r.t[m++].text, y = operand();
      x = y === null ? null : apply(op, x, y);
    }
    return x;
  };
  const product = chain(factor, ["*", "/"], (op, x, y) => (op === "*" ? x * y : y === 0 ? NaN : x / y));
  const sum = chain(product, ["+", "-"], (op, x, y) => (op === "+" ? x + y : x - y));
  const value = sum();
  return m === b ? value : null;
}
