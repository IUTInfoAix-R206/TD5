// name-words.js - noms de colonnes et de tables qu'Oracle admet et que SQLite réserve (LIMIT,
// USING, CASE…), pour la session (oracle-session.js), seule à pouvoir créer de tels noms.
//
//   quoteNames(statement, names) → { sql, words }
//     Le mot est écrit entre guillemets ("LIMIT") là où l'instruction l'emploie comme nom :
//     c'est le même nom pour Oracle, et toute la simulation sait lire un nom entre guillemets.
//     names : noms (majuscules) des objets et des colonnes de la base. Un mot qui n'y est pas
//     reste tel quel, sauf dans un LDD, qui peut le créer : LIMIT 1 garde son explication.
//     words : mots ainsi récrits, Map(MOT → écriture de l'étudiant).
//   withoutQuotes(text, words) : le texte de l'étudiant (en-têtes, dictionnaire, extraits).
//
// CURRENT_DATE et CURRENT_TIMESTAMP n'y sont pas : sous Oracle aussi, la fonction l'emporte.

import { Rewriter } from "./oracle-compat.js";
import { RESERVED } from "./oracle-functions.js";
import { ALIAS_WORDS } from "./query-reading.js";

const WORDS = new Set([...ALIAS_WORDS, "AUTOINCREMENT", "CASE", "CAST", "COMMIT", "CONSTRAINT", "CURRENT_TIME",
  "DEFERRABLE", "FOREIGN", "JOIN", "NOTHING", "PRIMARY", "RAISE", "REFERENCES", "TRANSACTION", "USING", "WHEN"]);

// Ce qui précède un nom de colonne (ou toute expression), un nom de table.
const BEFORE_COLUMN = ["SELECT", "DISTINCT", "ALL", "WHERE", "AND", "OR", "NOT", "ON", "HAVING", "BY",
  "SET", "BETWEEN", "LIKE", "IN", "CASE", "WHEN", "THEN", "ELSE", "PRIOR", "CONNECT_BY_ROOT", "START", "WITH", "AS"];
const BEFORE_TABLE = ["FROM", "JOIN", "INTO", "UPDATE", "DELETE", "TABLE", "VIEW", "EXISTS", "REFERENCES"];
const BEFORE_DDL = ["ADD", "MODIFY", "COLUMN", "TO"];
const TYPE_WORDS = ["NUMBER", "VARCHAR2", "VARCHAR", "NVARCHAR2", "CHAR", "NCHAR", "CHARACTER", "DATE", "TIMESTAMP",
  "INTEGER", "INT", "SMALLINT", "FLOAT", "REAL", "DOUBLE", "DECIMAL", "NUMERIC", "DEC", "CLOB", "BLOB", "LONG",
  "RAW", "BOOLEAN", "BINARY_FLOAT", "BINARY_DOUBLE"];
const CONSTRAINT_WORDS = ["PRIMARY", "UNIQUE", "CHECK", "FOREIGN", "REFERENCES", "NOT"];
// Ce qui suit un opérande complet : « case » est alors une colonne, pas l'expression CASE … END.
const AFTER_OPERAND = ["FROM", "WHERE", "AND", "OR", "IS", "IN", "NOT", "LIKE", "BETWEEN", "ORDER", "GROUP", "HAVING",
  "ASC", "DESC", "NULLS", "ROWS", "RANGE", "GROUPS", "UNION", "MINUS", "INTERSECT", "EXCEPT", "THEN", "ELSE", "END", "AS", "FETCH", "OFFSET"];

export function quoteNames(statement, names) {
  const r = new Rewriter(statement);
  const { t } = r;
  const word = (m) => (m >= 0 && m < t.length && t[m][0] === "id" ? t[m][1].toUpperCase() : null);
  const first = word(0) ?? word(1);
  const ddl = ["CREATE", "ALTER"].includes(first);
  if (!ddl && !["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "BEGIN", "DROP", "TRUNCATE"].includes(first) && !r.isOp(0, "(")) {
    return { sql: statement, words: new Map() };
  }
  const words = new Map();
  let sql = "", at = 0;
  for (let m = 1; m < t.length; m++) {
    const w = word(m);
    if (!WORDS.has(w) || !(ddl || names.has(w)) || !isName(r, m, w, ddl)) continue;
    sql += `${statement.slice(at, t[m][2])}"${w}"`;
    at = t[m][3];
    if (!words.has(w)) words.set(w, t[m][1]);
  }
  return { sql: sql + statement.slice(at), words };
}

// Le mot w (jeton m) est-il employé comme nom, d'après ses voisins ? Un mot-clé, lui, suit un
// opérande (x LIMIT 1, a JOIN b) ou ouvre une construction (CASE WHEN, CAST(, PRIMARY KEY).
function isName(r, m, w, ddl) {
  const { t } = r;
  const next = (...list) => r.isWord(m + 1, ...list);
  const ends = m + 1 >= t.length;
  if (r.isOp(m - 1, ".")) return true;
  if (!ends && !["id", "qid", "op"].includes(t[m + 1][0])) return false;   // LIMIT 1, ESCAPE '!'
  if (r.isWord(m - 1, ...BEFORE_TABLE)) {
    if (ddl && r.isWord(m - 1, "TABLE", "VIEW")) return false;   // déjà lu tel quel (écriture gardée)
    // FROM CAST(…), FROM CASE WHEN : dans EXTRACT ou TRIM ; JOIN USING (…) : table oubliée.
    return !(r.isWord(m - 1, "FROM", "JOIN") && (r.isOp(m + 1, "(") || (w === "CASE" && next("WHEN"))));
  }
  if (ddl && next(...TYPE_WORDS)) {   // déclaration de colonne : lue telle quelle, sauf ces mots
    if (w === "CONSTRAINT") return !(r.isWord(m + 2, ...CONSTRAINT_WORDS) && !RESERVED.has(t[m + 1][1].toUpperCase()));
    return ["PRIMARY", "FOREIGN", "REFERENCES"].includes(w) &&
      (r.isOp(m - 1, "(") || r.isOp(m - 1, ",") || r.isWord(m - 1, ...BEFORE_DDL));
  }
  // SELECT UNIQUE x, COUNT(UNIQUE x) ; mais a NUMBER UNIQUE REFERENCES t.
  const operand = r.isWord(m - 1, ...BEFORE_COLUMN) ||
    (r.isWord(m - 1, "UNIQUE") && (r.isWord(m - 2, "SELECT") || r.isOp(m - 2, "(")));
  if (!operand && !(ddl && r.isWord(m - 1, ...BEFORE_DDL)) &&
      !(t[m - 1][0] === "op" && !r.isOp(m - 1, ")") && !r.isOp(m - 1, ";"))) return false;
  if (r.isOp(m + 1, "(")) return false;                          // CAST(…), USING (…)
  switch (w) {
    case "CASE":   // colonne : suivie d'un opérateur, d'une clause, ou d'un alias
      return ends || t[m + 1][0] === "op" || next(...AFTER_OPERAND) ||
        (!next("WHEN") && (r.isWord(m + 2, "FROM") || r.isOp(m + 2, ",")));
    case "WHEN": return !r.isWord(m - 1, "CASE", "ALL");
    case "PRIMARY": case "FOREIGN": return !next("KEY");
    case "CONSTRAINT": return !ddl || operand || ends || t[m + 1][0] === "op" || next(...AFTER_OPERAND);
    case "COMMIT": return !(r.isWord(m - 1, "ON") && next("DELETE", "PRESERVE"));
    case "DEFERRABLE": return !r.isWord(m - 1, "NOT");
    case "TRANSACTION": return !next("READ", "ISOLATION", "NAME");
    case "PARTITION": return !next("BY");
    case "UNBOUNDED": return !next("PRECEDING", "FOLLOWING");
    case "FETCH": return !next("FIRST", "NEXT");
    default: return true;
  }
}

// upper : en majuscules, comme un en-tête d'Oracle.
export function withoutQuotes(text, words, upper = false) {
  let out = text;
  for (const [w, written] of words) {
    out = out.replaceAll(`"${w}"`, () => (upper ? w : written));
    // Extrait d'un message coupé au milieu du mot : '...MIT", x FROM t'.
    out = out.replace(/(\.\.\.)(\w*)"/, (all, dots, part) => (w.endsWith(part) ? dots + written.slice(w.length - part.length) : all));
  }
  return out;
}
