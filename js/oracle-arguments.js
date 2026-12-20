// oracle-arguments.js - arguments des fonctions et conditions, typés comme Oracle 23ai.
//
// SQLite accepte un argument de n'importe quel type (SUM(date) additionne les années) et prend un
// texte seul pour une condition (ville = 'LYON' OR 'PARIS' est toujours juste ou toujours faux).
//   rewriteArguments(sql, schema), passe faite sur le SQL traduit après rewriteMixedOperands, quand
//   les types déclarés sont connus, rend { sql } ou { error } :
//   - SUM, AVG, VARIANCE, ABS… d'une date : ORA-00932 ; d'un texte : converti en nombre, ORA-01722 ;
//   - COALESCE, NULLIF et branches d'un CASE de types différents : ORA-00932, sans conversion ;
//   - NVL, NVL2, DECODE, GREATEST, LEAST : les autres valeurs sont converties au type de la première,
//     pour NVL et NVL2 même quand elles ne servent pas (NVL(prix, 'gratuit') : ORA-01722) ; nombre
//     et date : ORA-00932 ;
//   - valeur seule à la place d'une condition (OR 'PARIS', WHERE ville) : un texte est lu comme un
//     booléen (ORA-61800 si ce n'en est pas un), une date est refusée (ORA-61801, ORA-00920).
//   - texte IS [NOT] TRUE | FALSE : lu comme un booléen (ORA-61800) ; date : ORA-00932, ORA-61803 ;
//   - x BETWEEN a AND b IS TRUE : IS porte sur b seul ; x est comparé à a, puis, lu comme un booléen,
//     à (b IS TRUE) : 3 BETWEEN 1 AND 2 IS TRUE est vrai ;
//   - opposé d'une date (-d) : ORA-00932.
//   Un type inconnu ne change rien.
// Tests : scripts/test-oracle-arguments.mjs ; sous Oracle, sonde « arguments et conditions ».
import { SqlReader } from "./query-reading.js";
import { readExpression } from "./expression-reading.js";
import { isSign } from "./oracle-syntax.js";
import { operandTypes, applyWraps, oraTextNum, TYPES } from "./oracle-types.js";
import { oraTextDate } from "./oracle-formats.js";

const NUMERIC_CALLS = new Set(["SUM", "AVG", "VARIANCE", "STDDEV", "ABS", "SIGN", "CEIL", "FLOOR", "SQRT", "POWER", "EXP", "LN", "ORA_MOD"]);
// Mots qui suivent une condition complète.
const AFTER = ["AND", "OR", "THEN", "GROUP", "ORDER", "HAVING", "WHERE", "LIMIT", "OFFSET", "FETCH", "UNION", "INTERSECT", "EXCEPT",
  "MINUS", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL", "CONNECT", "START", "WHEN", "RETURNING"];
const BOOLEANS = { TRUE: 1, YES: 1, ON: 1, T: 1, Y: 1, 1: 1, FALSE: 0, NO: 0, OFF: 0, F: 0, N: 0, 0: 0 };
const booleanOf = (text) => BOOLEANS[String(text).trim().toUpperCase()];

const notBoolean = (v) => `ORA-61800: invalid boolean literal: ${v} - « ${v} » est écrit seul, à la place d'une condition : ` +
  "répétez la comparaison de chaque côté de AND ou OR (ville = 'LYON' OR ville = 'PARIS'), ou écrivez ville IN ('LYON', 'PARIS').";

// Texte lu comme une condition (ORA_BOOL) ; constant : écrit par l'étudiant, et non lu dans une ligne.
export function oraBool(v, constant) {
  if (v === null || typeof v === "number") return v;
  const value = booleanOf(v);
  if (value === undefined) {
    throw constant ? notBoolean(v) : `ORA-61800: invalid boolean literal: ${v} - une colonne ou une expression de texte, seule ou devant IS TRUE, ` +
      "n'est pas une condition (sa valeur est ici « " + v + " ») : comparez-la (ville = 'LYON', ville IS NOT NULL).";
  }
  return value;
}

// Argument de fn converti en nombre ou en date (ORA_ARG_NUM, ORA_ARG_DATE).
const code = (e) => String(e).split(" - ")[0];
const REPLACED = (fn, sample) => `${fn} rend une valeur du type de sa première valeur, et Oracle y convertit les autres : pour ` +
  `afficher un texte, convertissez d'abord (${sample}).`;
export function oraArgNum(v, fn) {
  try {
    return oraTextNum(v);
  } catch (e) {
    throw `${code(e)} - « ${v} » n'est pas un nombre : ` + (["NVL", "NVL2", "DECODE", "GREATEST", "LEAST"].includes(fn)
      ? REPLACED(fn, fn === "NVL" ? "NVL(TO_CHAR(prix), 'gratuit')" : "TO_CHAR(prix)")
      : `${fn} calcule sur des nombres (vérifiez la colonne citée).`);
  }
}
export function oraArgDate(v, fn) {
  try {
    return oraTextDate(v);
  } catch (e) {
    throw `${code(e)} - « ${v} » n'est pas une date : ` + REPLACED(fn, "TO_CHAR(dateDep, 'DD/MM/YYYY')");
  }
}

export function rewriteArguments(sql, schema) {
  if (!schema?.[TYPES]) return { sql };
  const r = new SqlReader(sql);
  const t = r.t;
  const create = r.isWord(0, "CREATE") && !t.some((x, m) => r.isWord(m, "VIEW"));
  if (create || r.isWord(0, "ALTER", "DROP")) return { sql };
  const types = operandTypes(r, schema);
  const wraps = [];
  const error = checkCalls(r, types, wraps) ?? negatedDate(r, types) ?? numberAndInterval(r, types) ?? checkTruth(r, types, wraps) ?? checkConditions(r, types, wraps);
  return error ? { error } : { sql: wraps.length ? applyWraps(sql, t, wraps) : sql };
}

const family = (k) => (k === "TIMESTAMP" ? "DATE" : k);
// Texte d'une expression à citer : une colonne ou une constante, pas du SQL traduit.
const cited = (r, [a, b]) => (b - a <= 3 && !r.isOp(a + 1, "(") && !r.isOp(a, "(") ? ` (${r.src.slice(r.t[a].start, r.t[b - 1].end)})` : "");
const mismatch = (r, span, is, want, hint) =>
  `ORA-00932: expression${cited(r, span)} is of data type ${is}, which is incompatible with expected data type ${want} - ${hint}`;
const NAMES = { NUMBER: "un nombre", CHAR: "un texte", DATE: "une date" };

function checkCalls(r, { close, callName, caseEdge, kindOf, yields }, wraps) {
  // Valeurs qui prennent le type de la première, comme NVL : conversion, ou refus nombre / date.
  const follow = (first, others, fn) => {
    const want = family(kindOf(...first));
    if (!want) return null;
    for (const span of others) {
      const is = family(kindOf(...span));
      if (!is || is === want || yields(...span)) continue;
      if (is === "CHAR") wraps.push([span[0], span[1], want === "NUMBER" ? "ORA_ARG_NUM(" : "ORA_ARG_DATE(", `, '${fn}')`]);
      else if (want === "CHAR") { if (is === "DATE") wraps.push([span[0], span[1], "ORA_DATE_TEXT(", ")"]); }
      else return mismatch(r, span, is, want, `${fn} rend ${NAMES[want]} ici : donnez-lui des valeurs du même type.`);
    }
    return null;
  };
  // Valeurs de même type exactement.
  const same = (spans, fn) => {
    let want = null;
    for (const span of spans) {
      const is = family(kindOf(...span));
      if (!is) continue;
      want ??= is;
      if (is === want || yields(...span)) continue;
      return mismatch(r, span, is, want, `${fn} demande des valeurs du même type, sans conversion : la première est ${NAMES[want]}, ` +
        `celle-ci ${NAMES[is]}. Convertissez-les (TO_CHAR, TO_NUMBER, TO_DATE).`);
    }
    return null;
  };
  for (let k = 0; k < r.t.length; k++) {
    if (r.isWord(k, "CASE")) {
      const error = caseTypes(r, k, { close, caseEdge, kindOf }, { follow, same }, wraps);
      if (error) return error;
      continue;
    }
    const name = callName(k);
    if (!name || close(k + 1) < 0) continue;
    let args = r.splitTop(k + 2, close(k + 1));
    if (NUMERIC_CALLS.has(name)) {
      if (r.isWord(k + 2, "DISTINCT", "ALL")) args = [[k + 3, args[0][1]]];
      const shown = name.replace("ORA_", "");
      const date = args.find((x) => family(kindOf(...x)) === "DATE");
      if (date) {
        return mismatch(r, date, "DATE", "NUMBER", `${shown} calcule sur des nombres, pas sur des dates (pour une date : MIN, MAX, ` +
          "ou la différence de deux dates, un nombre de jours).");
      }
      for (const x of args) if (kindOf(...x) === "CHAR") wraps.push([...x, "ORA_ARG_NUM(", `, '${shown}')`]);
    } else if (name === "COALESCE" || name === "NULLIF") {
      const error = same(args, name);
      if (error) return error;
    } else if (name === "ORA_NVL" || name === "ORA_NVL2") {
      const [first, ...others] = name === "ORA_NVL" ? args : args.slice(1);
      const error = first ? follow(first, others, name.slice(4)) : null;
      if (error) return error;
    } else if (["MAX", "MIN"].includes(name) && args.length > 1) {   // GREATEST, LEAST traduits
      const error = follow(args[0], args.slice(1), name === "MAX" ? "GREATEST" : "LEAST");
      if (error) return error;
    }
  }
  return null;
}

// CASE … END en k. Celui d'un DECODE traduit se reconnaît à WHEN (x) IS (valeur) : résultats
// convertis au type du premier ; x, au type de la première valeur cherchée.
function caseTypes(r, k, { close, caseEdge, kindOf }, { follow, same }, wraps) {
  const end = caseEdge(k, 1);
  if (end < 0) return null;
  const results = [], searched = [];
  let from = -1, decode = r.isWord(k + 1, "WHEN") && r.isOp(k + 2, "(") && r.isWord(close(k + 2) + 1, "IS") && r.isOp(close(k + 2) + 2, "(");
  for (let m = k + 1, depth = 0; m <= end; m++) {
    if (depth === 0 && from >= 0 && (m === end || r.isWord(m, "WHEN", "ELSE"))) { results.push([from, m]); from = -1; }
    if (depth === 0 && r.isWord(m, "THEN", "ELSE")) from = m + 1;
    if (decode && depth === 0 && r.isWord(m, "WHEN")) {
      const x = close(m + 1);
      searched.push([[m + 2, x], [x + 3, close(x + 2)]]);
    }
    if (r.isOp(m, "(") || r.isWord(m, "CASE")) depth++;
    else if (r.isOp(m, ")") || (m < end && r.isWord(m, "END"))) depth--;
  }
  if (!results.length) return null;
  if (!decode) return same(results, "CASE");
  if (kindOf(...searched[0][1]) === "NUMBER" && kindOf(...searched[0][0]) === "CHAR") {
    for (const [x] of searched) wraps.push([...x, "ORA_ARG_NUM(", ", 'DECODE')"]);
  }
  // Premier résultat NULL : DECODE rend un texte.
  return kindOf(...results[0]) === null ? null : follow(results[0], results.slice(1), "DECODE");
}

// Texte écrit par l'étudiant dans [a, b[, sans parenthèses ; null si c'est autre chose.
const literalAt = (r, [a, b]) => (b - a === 1 && r.t[a].kind === "str" ? r.t[a].text.slice(1, -1).replace(/''/g, "'") : null);

// x IS [NOT] TRUE | FALSE : x, s'il est un texte, est lu comme un booléen. Dans a = 'x' IS TRUE, c'est la
// comparaison qui est jugée : x est alors son opérande de droite, laissé tel quel.
function checkTruth(r, { endingAt, kindOf }, wraps) {
  for (let k = 1; k < r.t.length; k++) {
    if (!r.isWord(k, "IS")) continue;
    const not = r.isWord(k + 1, "NOT"), value = r.word(k + (not ? 2 : 1));
    const range = ["TRUE", "FALSE", "NULL"].includes(value) ? betweenEndingAt(r, k) : null;
    if (range) {
      const error = truthBound(r, range, { not, value }, { kindOf }, wraps);
      if (error) return error;
    }
    if (!["TRUE", "FALSE"].includes(value)) continue;
    const span = endingAt(k - 1);
    if (!span || r.isOp(span[0] - 1, "=", "<>", "!=", "<", ">", "<=", ">=") || r.isWord(span[0] - 1, "LIKE", "IN", "ESCAPE", "IS", "NULL")) continue;
    const kind = family(kindOf(...span));
    if (kind === "DATE") return range ? notBooleanDate(not, value) : dateTruth(r, span[0], not, value);
    if (kind !== "CHAR") continue;
    const constant = literalAt(r, span);
    if (constant !== null && booleanOf(constant) === undefined) {
      return `ORA-61800: invalid boolean literal: ${constant} - IS ${not ? "NOT " : ""}${value} s'emploie avec une condition ; « ${constant} » est un ` +
        "texte : comparez-le (ville = 'LYON').";
    }
    wraps.push([span[0], span[1], "ORA_BOOL(", `, ${constant === null ? 0 : 1})`]);
  }
  return null;
}

// x BETWEEN a AND b qui s'arrête au IS en k : { x, b } ([début, fin[), null si ce IS porte sur autre chose.
function betweenEndingAt(r, k) {
  let depth = 0, and = -1;
  for (let m = k - 1; m >= 0; m--) {
    if (r.isOp(m, ")") || r.isWord(m, "END")) depth++;
    else if (r.isOp(m, "(") || r.isWord(m, "CASE")) { if (depth-- === 0) return null; }
    else if (depth) continue;
    else if (r.isWord(m, "AND") && and < 0) and = m;
    else if (r.isWord(m, "BETWEEN")) {
      if (and < 0) return null;
      const end = r.isWord(m - 1, "NOT") ? m - 1 : m;
      let start = end, inner = 0;
      for (; start > 0; start--) {
        const p = start - 1;
        if (r.isOp(p, ")") || r.isWord(p, "END")) inner++;
        else if (r.isOp(p, "(") || r.isWord(p, "CASE")) { if (inner-- === 0) break; }
        else if (inner === 0 && (r.isOp(p, ",", ";") || r.isWord(p, ...BEFORE))) break;
      }
      return start < end ? { x: [start, end], b: [and + 1, k] } : null;
    } else if (r.isOp(m, ",", ";") || r.isWord(m, "AND", "OR", "IS", "IN", "LIKE", ...BEFORE)) return null;
  }
  return null;
}
// Mots après lesquels une condition ou une expression commence.
const BEFORE = ["SELECT", "DISTINCT", "ALL", "WHERE", "HAVING", "ON", "AND", "OR", "NOT", "WHEN", "THEN", "ELSE", "BY", "SET", "WITH"];

// x BETWEEN a AND b IS … : la borne de droite devient x si (x lu comme un booléen) <= (b IS …), sinon une
// valeur plus petite que toute autre. x sans type connu : rien ne change.
function truthBound(r, { x, b }, { not, value }, { kindOf }, wraps) {
  const kind = family(kindOf(...x));
  const shown = r.src.slice(r.t[b[0]].start, r.t[b[1] + (not ? 2 : 1)].end);
  if (kind === "DATE" && (value === "NULL" || family(kindOf(...b)) !== "DATE")) {
    return `ORA-00932: expression (${shown}) is of data type BOOLEAN, which is incompatible with expected data type DATE - ` +
      "dans date BETWEEN a AND b IS …, IS porte sur b seul : mettez le BETWEEN entre parenthèses.";
  }
  if (kind !== "NUMBER" && kind !== "CHAR") return null;
  // IS TRUE IS TRUE : tout ce qui suit b.
  let end = b[1];
  while (r.isWord(end, "IS")) end += r.isWord(end + 1, "NOT") ? 3 : 2;
  const text = r.src.slice(r.t[x[0]].start, r.t[x[1] - 1].end);
  wraps.push([b[0], end, `CASE WHEN (ORA_BOOL(${text}, 0) <> 0) <= (`, `) THEN ${text} ELSE ${kind === "NUMBER" ? "-9e999" : "''"} END`]);
  return null;
}

// Opposé d'une date : -d, -(d - 1), -MAX(d).
function negatedDate(r, { startingAt, kindOf }) {
  for (let k = 0; k < r.t.length; k++) {
    if (!r.isOp(k, "-") || !isSign(r, k)) continue;
    const span = startingAt(k + 1);
    if (span && family(kindOf(...span)) === "DATE") {
      return "ORA-00932: expression is of data type DATE, which is incompatible with expected data type NUMBER - une date n'a pas " +
        "d'opposé ; pour trier de la plus récente à la plus ancienne, écrivez ORDER BY date DESC.";
    }
  }
  return null;
}

// Intervalle traduit : INTERVAL '1' DAY (ORA_DS), '1' MONTH (ORA_YM), NUMTO…INTERVAL, multiplié ou divisé.
const INTERVAL_CALLS = ["ORA_DS", "ORA_YM", "ORA_DS_INTERVAL", "ORA_YM_INTERVAL"];
function isInterval(node) {
  const { name, args } = node.kind === "cast" ? node.operand : node;   // * : CAST(ORA_MUL(…) AS NUMERIC)
  if (INTERVAL_CALLS.includes(name)) return true;
  if (name === "ORA_MUL") return args.some(isInterval);
  if (name === "ORA_DIV") return isInterval(args[0]);
  return ["ORA_ADD", "ORA_SUB"].includes(name) && args.every(isInterval);
}

// Produit ou quotient d'une valeur de type inconnu : (t2 - t1) * 2, un intervalle si t1 et t2 sont des TIMESTAMP.
function maybeInterval(node, typeOf) {
  const { name, args } = node.kind === "cast" ? node.operand : node;
  return ["ORA_MUL", "ORA_DIV"].includes(name) && args.some((x) => (x.kind !== "null" && typeOf(x) === null) || maybeInterval(x, typeOf));
}

// n + INTERVAL '1' DAY : un intervalle ne s'ajoute qu'à une date ou à un autre intervalle.
function numberAndInterval(r, { close, kindOf }) {
  const typeOf = (node) => kindOf(node.start - node.parentheses, node.end + node.parentheses);
  for (let k = 0; k < r.t.length; k++) {
    if (!r.isWord(k, "ORA_ADD", "ORA_SUB") || !r.isOp(k + 1, "(") || close(k + 1) < 0) continue;
    const { args } = readExpression(r, k, close(k + 1) + 1);
    if (args?.length !== 2 || args.filter(isInterval).length !== 1) continue;
    const other = args.find((node) => !isInterval(node));
    if (other.kind === "null" || (["NUMBER", "CHAR"].includes(typeOf(other)) && !maybeInterval(other, typeOf))) {
      return "ORA-30081: invalid data type for datetime/interval arithmetic - un intervalle s'ajoute à une date ou à un autre intervalle, " +
        "pas à un nombre ni à un texte : écrivez date + INTERVAL '2' DAY, ou date + 2.";
    }
  }
  return null;
}

const notBooleanDate = (not, value) => `ORA-61803: argument of IS ${not ? "NOT " : ""}${value} must be a column or an expression of boolean data type - ` +
  "une date n'est ni vraie ni fausse : comparez-la (dateDep > SYSDATE, dateDep IS NOT NULL).";

// Date IS TRUE : comparaison refusée dans un WHERE, argument refusé ailleurs ou avec NOT.
function dateTruth(r, start, not, value) {
  const negated = r.isWord(start - 1, "NOT");
  // Clause de la date : le mot qui précède, sans lire les sous-requêtes ni les CASE déjà fermés.
  let m = start - 1;
  for (let closed = 0; m >= 0; m--) {
    if (r.isOp(m, ")") || r.isWord(m, "END")) closed++;
    else if (r.isOp(m, "(") || r.isWord(m, "CASE")) closed = Math.max(0, closed - 1);
    else if (!closed && r.isWord(m, "SELECT", "WHERE", "ON", "HAVING", "WHEN", "THEN", "ELSE", "GROUP", "ORDER")) break;
  }
  const hint = "une date n'est ni vraie ni fausse : comparez-la (dateDep > SYSDATE, dateDep IS NOT NULL).";
  return not || negated || !r.isWord(m, "WHERE", "ON", "HAVING")
    ? `ORA-61803: argument of IS ${not !== negated ? "NOT " : ""}${value} must be a column or an expression of boolean data type - ${hint}`
    : `ORA-00932: expression (${value}) is of data type BOOLEAN, which is incompatible with expected data type DATE - ${hint}`;
}

// Valeur seule là où Oracle attend une condition.
function checkConditions(r, { close, kindOf, startingAt }, wraps) {
  const t = r.t;
  const ends = (k) => k >= t.length || r.isOp(k, ")", ";", ",") || r.isWord(k, ...AFTER);
  // Une entrée par parenthèse ou CASE ouvert : BETWEEN en attente de son AND, OR déjà lu, CASE WHEN condition.
  let level = { between: false, or: false, group: false };
  const stack = [];
  const open = (next) => { stack.push(level); level = next; };
  const disjunct = (k) => {   // OR au même niveau, avant ou après k
    if (level.or || level.group || stack.some((x) => x.or)) return true;
    for (let m = k, depth = 0; m < t.length && depth >= 0; m++) {
      if (r.isOp(m, "(")) depth++;
      else if (r.isOp(m, ")")) depth--;
      else if (depth === 0 && r.isWord(m, "OR")) return true;
      else if (depth === 0 && r.isWord(m, "SELECT", "GROUP", "ORDER", "UNION", "THEN")) break;
    }
    return false;
  };
  for (let k = 0; k < t.length; k++) {
    let start = false;   // une condition commence-t-elle après k ?
    if (r.isOp(k, "(")) {
      const group = level.next === k && !r.isWord(k + 1, "SELECT", "WITH") && ends(close(k) + 1);
      open({ between: false, or: false, group });
      start = group;
    } else if (r.isOp(k, ")")) {
      level = stack.pop() ?? level;
    } else if (r.isWord(k, "CASE")) {
      open({ between: false, or: false, group: false, searched: r.isWord(k + 1, "WHEN"), inCase: true });
    } else if (r.isWord(k, "END") && level.inCase) {
      level = stack.pop() ?? level;
    } else if (r.isWord(k, "BETWEEN")) {
      level.between = true;
    } else if (r.isWord(k, "AND")) {
      start = !level.between;
      level.between = false;
    } else if (r.isWord(k, "OR")) {
      start = level.or = true;
    } else if (r.isWord(k, "WHERE", "HAVING", "ON")) {
      start = true;
      level.or = false;
    } else if (r.isWord(k, "NOT")) {
      start = level.next === k;
    } else if (r.isWord(k, "WHEN")) {
      start = Boolean(level.searched);
      level.or = false;
    }
    if (!start) continue;
    level.next = k + 1;
    // Groupe : lu à l'intérieur ; ('2024-01-31') traduit le littéral DATE '2024-01-31'.
    const literal = r.isOp(k + 3, ")") && t[k + 2].kind === "str" && kindOf(k + 1, k + 4) === "DATE";
    if (r.isOp(k + 1, "(") && !literal && !r.isWord(k + 2, "SELECT", "WITH")) continue;
    const span = startingAt(k + 1);
    if (!span || !ends(span[1])) continue;
    const kind = family(kindOf(...span));
    if (kind === "DATE") {
      return (span[1] - span[0] <= 3 && !r.isOp(span[0] + 1, "(") && !r.isOp(span[0], "(")
        ? "ORA-61801: only boolean column or attribute can be used as a predicate"
        : "ORA-00920: invalid relational operator") +
        " - une date seule n'est pas une condition : comparez-la (dateDep > SYSDATE).";
    }
    if (kind !== "CHAR") continue;
    const constant = literalAt(r, span);
    // Toutes les conditions reliées par AND : Oracle lit la constante avant les lignes.
    if (constant !== null && booleanOf(constant) === undefined && !disjunct(k + 1)) return notBoolean(constant);
    wraps.push([span[0], span[1], "ORA_BOOL(", `, ${constant === null ? 0 : 1})`]);
  }
  return null;
}
