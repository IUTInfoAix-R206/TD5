// case-errors.js - CASE mal formé d'une requête déjà refusée : l'erreur d'Oracle 23ai, et ce qui manque.
//
// malformedCase(text) → { message, noWhen } ou null. text : jetons de la requête (SqlTokens).
//   noWhen : le CASE n'a aucun WHEN ; Oracle lit alors CASE comme un nom de colonne.
// Appelé par error-explain.js seulement : une requête acceptée n'est jamais relue ici.
// Règles relevées sous Oracle. Il lit de gauche à droite et s'arrête au premier mot de trop ; END et WHEN
// ne sont pas réservés, donc « THEN END FROM » lit une colonne END et réclame un autre END.
// Une forme que ce module ne connaît pas (opérateur d'un autre langage, KEEP…) : null.
// Tests : scripts/test-error-explain.mjs ; sous Oracle, sonde de verify-oracle-session.
import { RESERVED } from "./oracle-functions.js";

const BINARY = ["+", "-", "*", "/", "||", "=", "<>", "!=", "^=", "<", "<=", ">", ">="];
const CONNECTORS = ["AND", "OR", "IN", "LIKE", "BETWEEN", "ESCAPE"];
const PREFIXES = ["NOT", "PRIOR", "CONNECT_BY_ROOT", "ANY", "ALL", "SOME", "EXISTS", "DISTINCT"];
// Mots réservés qui sont aussi une valeur.
const VALUES = new Set(["NULL", "SYSDATE", "ROWNUM", "ROWID", "LEVEL", "USER", "UID", "TRUE", "FALSE"]);
const INTERVAL_WORDS = ["YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND", "TO"];
// Suites d'une valeur que ce module ne lit pas.
const UNREAD = ["AT", "COLLATE", "KEEP", "WITHIN", "IGNORE", "RESPECT", "MULTISET", "MEMBER", "SUBMULTISET"];
// Ce qui suit IS ou IS NOT en un mot (IS A SET, IS OF, IS JSON : non lus).
const STATES = ["NULL", "TRUE", "FALSE", "UNKNOWN", "NAN", "INFINITE", "EMPTY", "PRESENT"];
const FORM = "CASE WHEN condition THEN valeur ELSE valeur END";

class Malformed extends Error {
  constructor(message, noWhen = false) { super(message); this.noWhen = noWhen; }
}
class Unread extends Error {}

export function malformedCase(text) {
  try {
    scan(text, 0, text.t.length);
    return null;
  } catch (e) {
    if (e instanceof Malformed) return { message: e.message, noWhen: e.noWhen };
    if (e instanceof Unread) return null;
    throw e;
  }
}

// Lit chaque CASE de [a, b[.
function scan(text, a, b) {
  for (let m = a; m < b;) m = opensCase(text, m) ? readCase(text, m, true) : m + 1;
}

// CASE en m, ni nom qualifié (t.case) ni alias (AS case, END case).
const opensCase = (text, m) => text.isWord(m, "CASE") && !text.isOp(m - 1, ".") && !text.isWord(m - 1, "AS", "END");

// CASE écrit en k ; rend la position qui suit son END. alone : hors d'un autre CASE.
function readCase(text, k, alone) {
  let m = k + 1;
  if (!text.isWord(m, "WHEN")) {
    const compared = readValue(text, m);
    if (compared.missing || !text.isWord(compared.at, "WHEN")) {
      if (alone) withoutWhen(text, k);
      return k + 1;                                        // CASE est un nom : le CASE englobant dira la suite
    }
    m = compared.at;
  }
  while (text.isWord(m, "WHEN")) {
    const condition = readValue(text, m + 1);
    if (condition.missing) fail("ORA-00936: missing expression", `il manque une condition après ${after(text, condition.at)}`);
    if (!text.isWord(condition.at, "THEN")) {
      fail("ORA-02000: missing THEN keyword", `la condition d'un WHEN est suivie de THEN, attendu avant ${here(text, condition.at)}`);
    }
    m = result(text, condition.at + 1);
  }
  if (text.isWord(m, "ELSE")) {
    m = result(text, m + 1);
    if (text.isWord(m, "ELSE", "WHEN")) {
      fail("ORA-00909: invalid number of arguments", "un CASE n'a qu'un ELSE, après tous les WHEN et juste avant END");
    }
  }
  if (text.isWord(m, "END")) return m + 1;
  const other = text.isWord(m, "ELSEIF", "ELSIF") || text.isWord(m - 1, "IF");
  fail("ORA-02000: missing END keyword", other ? "SQL n'a pas de ELSE IF : ajoutez un autre WHEN condition THEN valeur"
    : `un CASE se termine par END, attendu avant ${here(text, m)}`);
}

// Valeur rendue, après THEN ou ELSE ; rend la position qui la suit.
function result(text, m) {
  const value = readValue(text, m);
  if (value.missing) fail("ORA-00936: missing expression", `il manque une valeur après ${after(text, value.at)}`);
  return value.at;
}

// Lit une valeur ou une condition en m : { at, missing }, at = premier jeton qui ne la continue pas,
// missing = une valeur était attendue en at.
function readValue(text, m) {
  for (let expected = true; ; ) {
    const token = text.t[m];
    if (!token || text.isOp(m, ")", ",", ";")) return { at: m, missing: expected };
    if (expected) {
      if (text.isOp(m, "+", "-") || text.isWord(m, ...PREFIXES)) { m++; continue; }
      if (text.isOp(m, "(")) m = skipParens(text, m);
      else if (opensCase(text, m)) m = readCase(text, m, false);
      else if (text.isWord(m, "DATE", "TIMESTAMP") && text.t[m + 1]?.kind === "str") m += 2;
      else if (text.isWord(m, "INTERVAL") && text.t[m + 1]?.kind === "str") m = skipInterval(text, m + 2);
      else if (token.kind === "op") { if (text.isOp(m, ...BINARY)) return { at: m, missing: true }; throw new Unread(); }
      else if (token.kind === "id" && RESERVED.has(token.upper) && !VALUES.has(token.upper)) return { at: m, missing: true };
      else m++;
      expected = false;
    } else if (text.isOp(m, ...BINARY) || text.isOp(m, ".") || text.isWord(m, ...CONNECTORS)) {
      m++;
      expected = true;
    } else if (text.isWord(m, "NOT") && text.isWord(m + 1, "IN", "LIKE", "BETWEEN")) m++;
    else if (text.isWord(m, "IS")) {
      m += text.isWord(m + 1, "NOT") ? 2 : 1;
      if (!text.isWord(m, ...STATES)) throw new Unread();
      m++;
    }
    else if (text.isOp(m, "(") && text.t[m - 1].kind === "id" && !text.isWord(m - 1, "END")) m = skipParens(text, m);
    else if (text.isWord(m, "OVER") && text.isOp(m - 1, ")")) m += text.isOp(m + 1, "(") ? 1 : 2;   // OVER (…) ou OVER fenêtre
    else if (token.kind === "str" && text.isWord(m - 1, "Q", "NQ", "N")) throw new Unread();   // q'[…]'
    else if (text.isWord(m, ...UNREAD) || (token.kind === "op" && !text.isOp(m, "("))) throw new Unread();
    else return { at: m, missing: false };
  }
}

function skipParens(text, m) {
  const close = text.matchParen(m, text.t.length);
  scan(text, m + 1, close ?? text.t.length);
  if (close === null) throw new Unread();                  // parenthèse oubliée : c'est elle qu'il faut dire
  return close + 1;
}

function skipInterval(text, m) {
  while (text.isWord(m, ...INTERVAL_WORDS) || (text.isOp(m, "(") && text.isOp(m + 2, ")"))) m += text.isOp(m, "(") ? 3 : 1;
  return m;
}

// CASE sans WHEN : Oracle lit une colonne CASE, et le mot suivant comme son alias dans un SELECT.
function withoutWhen(text, k) {
  const hint = `un CASE s'écrit ${FORM}, ou CASE expression WHEN valeur THEN … END`;
  const ends = (m) => m >= text.t.length || text.isOp(m, ",", ")", ";") || text.isWord(m, "FROM");
  const place = enclosing(text, k);
  const named = text.t[k + 1]?.kind === "id" && !RESERVED.has(text.t[k + 1].upper);
  if (ends(k + 1) || (place === "SELECT" && named && ends(k + 2))) fail('ORA-00904: "CASE": invalid identifier', hint, true);
  if (place === "SELECT") fail("ORA-00923: FROM keyword not found where expected", hint, true);
  if (place === "(") fail("ORA-00907: missing right parenthesis", hint, true);
  if (place === "call") fail("ORA-00909: invalid number of arguments", hint, true);
  fail(text.notValid(k + 1), hint, true);
}

// Ce qui contient le jeton k : "SELECT" (liste d'un SELECT), "(" , "call" (arguments d'une fonction) ou "other".
function enclosing(text, k) {
  for (let m = k - 1, depth = 0; m >= 0; m--) {
    if (text.isOp(m, ")")) depth++;
    else if (text.isOp(m, "(")) {
      if (depth === 0) return text.t[m - 1]?.kind === "id" && !RESERVED.has(text.t[m - 1].upper) ? "call" : "(";
      depth--;
    } else if (depth === 0 && text.isWord(m, "SELECT")) return "SELECT";
    else if (depth === 0 && text.isWord(m, "FROM", "WHERE", "BY", "HAVING", "ON", "SET", "VALUES", "WITH")) return "other";
  }
  return "other";
}

const here = (text, m) => text.t[m]?.text ?? "la fin de la requête";
const after = (text, m) => text.t[m - 1].text;

function fail(code, hint, noWhen = false) {
  throw new Malformed(`${code} - ${hint}.`, noWhen);
}
