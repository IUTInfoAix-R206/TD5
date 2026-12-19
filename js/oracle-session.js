// oracle-session.js - session Oracle simulée sur sql.js : LDD, LMD, transactions,
// dictionnaire de données.
//
// Seule implémentation de la session (docs/adr/0001-simulation-oracle-en-javascript.md) :
// la page l'exécute, le générateur aussi (scripts/session-run.mjs, session-expect.mjs). Le
// comportement attendu est celui d'Oracle, instruction par instruction
// (scripts/verify-oracle-session.py) ; tests sans Oracle : scripts/test-oracle-session.mjs.
//
// SQLite ne sait ni modifier une contrainte ou un type (selon sa version), ni contrôler les
// types, ni tenir un dictionnaire. La session garde donc son propre catalogue Oracle
// (colonnes, types, contraintes nommées, vues) et en déduit le SQLite :
//   - ALTER TABLE : le catalogue change puis la table est recréée avec ses données ;
//   - types, NOT NULL, CHECK : déclencheurs (erreurs ORA, arrondi NUMBER(p,s), fonctions
//     Oracle utilisables dans un CHECK) ;
//   - PRIMARY KEY, UNIQUE, FOREIGN KEY : contraintes SQLite ;
//   - vue simple sur une table : modifiable, WITH CHECK OPTION et READ ONLY respectés ;
//   - User_Tables, User_Tab_Columns, User_Constraints, User_Cons_Columns, User_Objects,
//     User_Views : tables temporaires recalculées après chaque LDD ;
//   - un LDD valide la transaction, même s'il échoue ; un LMD ouvre une transaction ;
//     un bloc BEGIN … END; est annulé en entier à la première erreur.
// Ce qui n'est pas simulé est refusé avec un message explicite, jamais exécuté autrement.
//
// SQLite contrôle l'unicité ligne à ligne, Oracle en fin d'instruction : un UPDATE refusé pour
// un doublon (« SET cle = cle + 1 », échange de deux clés) est rejoué en deux temps (keysAtEnd).
// Une sous-requête d'UPDATE qui relit la table modifiée lit l'état d'avant l'instruction, comme
// sous Oracle (copies figées, frozenTable).
// Limite connue : à travers une vue WITH CHECK OPTION, l'unicité est contrôlée avant la
// condition de la vue.
// Limite connue : un nombre rangé sans TO_CHAR dans une colonne de texte prend le format
// SQLite (« 0.5 », « 1.0 ») et non celui d'Oracle (« .5 », « 1 »).
//
//   const session = new Session(SQL);   // SQL : module renvoyé par initSqlJs
//   session.run(script);                // [{ sql, cols, rows } | { sql, error }]
//   session.state();                    // { TABLE: lignes }
//   session.close();

import {
  Rewriter, sqliteColumns, TOKEN_RE, checkOracle, translateOracle, expandJoinStars, joinStarColumns,
  scalarHeader, scalarMessage, schemaPrefixError, UNTYPED_COLUMN, KEYWORDS, oracleHeaders,
} from "./oracle-compat.js";
import { setupOracle } from "./oracle-install.js";
import { runOracle, viewNames } from "./oracle-run.js";
import { rewriteArguments } from "./oracle-arguments.js";
import { dateItems, rewriteBlankPadded, rewriteDateOperands, rewriteMixedOperands, outputKinds, TYPES } from "./oracle-types.js";
import { deferConversions } from "./oracle-conditions.js";
import { canonCell } from "./canon.js";
import { explainError, explainStrict, schemaOf } from "./error-explain.js";
import { readDml } from "./oracle-dml.js";
import { collect, withoutNational } from "./execute.js";
import { AGGREGATES, RESERVED } from "./oracle-functions.js";
import { readQuery } from "./query-reading.js";
import { quoteNames, withoutQuotes } from "./name-words.js";
import { dateFormatSize, numberFormatSize } from "./text-sizes.js";

const DUAL = { key: "DUAL", name: "DUAL", cols: [{ key: "DUMMY", name: "DUMMY", type: "VARCHAR2", size: 1, precision: null, scale: null }] };
const NOT_SIMULATED = "non simulé : ";
// Type d'une colonne calculée (columnType) : fonctions qui rendent toujours un NUMBER…
const NUMBER_CALLS = ["LENGTH", "INSTR", "SIGN", "TO_NUMBER", "MONTHS_BETWEEN", "EXTRACT", "COUNT", "GROUPING", "GROUPING_ID",
  "ROW_NUMBER", "RANK", "DENSE_RANK", "NTILE", "PERCENT_RANK", "CUME_DIST"];
// … un nombre du type de leur argument (BINARY_FLOAT, BINARY_DOUBLE, sinon NUMBER)…
const SAME_NUMBER_CALLS = ["ABS", "CEIL", "FLOOR", "SQRT", "MOD", "SUM", "AVG", "RATIO_TO_REPORT"];
// … un BINARY_DOUBLE dès qu'un argument est binaire ; une DATE.
const DOUBLE_CALLS = ["POWER", "EXP", "LN", "LOG", "SIN", "COS", "TAN"];
const DATE_RESULT_CALLS = ["TO_DATE", "ADD_MONTHS", "LAST_DAY", "NEXT_DAY"];
// Calculées par Oracle dès la compilation quand leurs arguments sont constants.
const CONSTANT_CALLS = ["UPPER", "LOWER", "INITCAP", "TRIM", "LTRIM", "RTRIM", "SUBSTR", "LPAD", "RPAD", "REPLACE", "CONCAT",
  "TO_CHAR", "LENGTH", "INSTR", "ROUND", "TRUNC", "ABS", "MOD", "POWER", "SIGN", "CEIL", "FLOOR", "SQRT", "TO_NUMBER", "NVL", "COALESCE"];
const DUPLICATE_SET = "ORA-00957: duplicate column name - une colonne ne reçoit qu'une valeur dans SET.";
const NO_VIEW_DEFAULT = "ORA-32575: Explicit column default is not supported for modifying views - DEFAULT ne s'écrit " +
  "pas à travers une vue : ne nommez pas la colonne, ou modifiez la table elle-même.";
const CASE_ONLY = "deux noms qui ne diffèrent que par la casse (un nom entre guillemets et un autre)";

// Options d'ALTER TABLE qu'Oracle connaît (non simulées) ; une autre donne ORA-01735.
const ORACLE_ALTER_TABLE = new Set(`RENAME ENABLE DISABLE MOVE READ SHRINK TRUNCATE COMPRESS NOCOMPRESS
  LOGGING NOLOGGING PARALLEL NOPARALLEL CACHE NOCACHE PCTFREE PCTUSED STORAGE ROW SET INMEMORY NO ALLOCATE
  DEALLOCATE UPGRADE`.split(/\s+/));
// Objets d'ALTER qu'Oracle connaît (non simulés) ; un autre mot donne ORA-00940.
const ORACLE_ALTER = new Set(`VIEW INDEX SEQUENCE USER TRIGGER PROCEDURE FUNCTION PACKAGE SYSTEM DATABASE
  TABLESPACE SYNONYM TYPE MATERIALIZED ROLE PROFILE PLUGGABLE CLUSTER DIMENSION JAVA LIBRARY OPERATOR OUTLINE
  ROLLBACK RESOURCE DISKGROUP AUDIT FLASHBACK INDEXTYPE`.split(/\s+/));

const words = (text) => new Set(text.trim().split(/\s+/));


const INTEGER_TYPES = ["INTEGER", "INT", "SMALLINT"];
const DECIMAL_TYPES = ["NUMBER", "NUMERIC", "DECIMAL", "DEC"];
const FLOAT_TYPES = ["FLOAT", "REAL", "BINARY_FLOAT", "BINARY_DOUBLE"];
const TEXT_TYPES = ["VARCHAR2", "VARCHAR", "NVARCHAR2", "CHAR", "NCHAR"];

// Commandes SQL*Plus : elles se terminent à la fin de la ligne.
const COMMAND = "(?:PROMPT|REM|REMARK|EXIT|QUIT|DESC|DESCRIBE|SHOW|COLUMN|SPOOL|START)(?=[ \\t;\\r\\n]|$)[^\\n]*" +
  "|SET[ \\t]+(?!TRANSACTION\\b|CONSTRAINTS?\\b)[^\\n]*";
const COMMAND_AT = new RegExp(COMMAND, "iy");
const COMMAND_START = new RegExp(`^(?:${COMMAND})`, "i");
const SLASH_AT = /\/[ \t\r]*(?:\n|$)/y;
const IDENT_RE = /^[A-Za-z_À-ɏ][A-Za-z0-9_$#À-ɏ]*$/;

export const DICTIONARY = [
  ["User_Tables", ["table_Name", "tablespace_Name"]],
  ["User_Tab_Columns", ["table_Name", "column_Name", "data_Type", "data_Length",
    "data_Precision", "data_Scale", "nullable", "column_Id", "domain_Owner", "domain_Name"]],
  ["User_Constraints", ["constraint_Name", "constraint_Type", "table_Name", "search_Condition",
    "r_Constraint_Name", "status", "deferrable", "deferred"]],
  // domain_Owner, domain_Name : toujours NULL (pas de domaine), communs aux deux vues comme sous
  // Oracle 23ai : un NATURAL JOIN de User_Cons_Columns et User_Tab_Columns ne rend aucune ligne.
  ["User_Cons_Columns", ["constraint_Name", "table_Name", "column_Name", "position", "domain_Owner", "domain_Name"]],
  ["User_Objects", ["object_Name", "object_Type", "status"]],
  ["User_Indexes", ["index_Name", "index_Type", "table_Name", "table_Type", "uniqueness", "status"]],
  ["User_Ind_Columns", ["index_Name", "table_Name", "column_Name", "column_Position", "descend"]],
  ["User_Views", ["view_Name", "text"]],
  // TAB : tables et vues de l'utilisateur (vue historique d'Oracle).
  ["Tab", ["tname", "tabtype", "clusterid"]],
];
const DICTIONARY_KEYS = DICTIONARY.map(([name]) => name.toUpperCase());
// TAB n'est qu'un synonyme public : l'étudiant peut créer sa table ou sa vue TAB, qui le masque.
const SYNONYMS = ["TAB"];

const [US, RS, GS] = ["\x1f", "\x1e", "\x1d"];   // séparateurs de canon.js

// interrupted : arrêt par les garde-fous d'execute.js (le texte ne sert qu'à l'affichage).
class SessionError extends Error {
  constructor(message, interrupted = false) {
    super(message);
    if (interrupted) this.interrupted = true;
  }
}
const fail = (message, interrupted = false) => { throw new SessionError(message, interrupted); };
// Doublon de clé primaire ou UNIQUE (ORA-00001).
// UPDATE ou DELETE à travers une vue DISTINCT dont le WHERE ne nomme pas toute la clé primaire.
const distinctKeys = (names) => "ORA-01732: data manipulation operation not legal on this view - Oracle 23ai ne " +
  `modifie (UPDATE, DELETE) une vue DISTINCT que si le WHERE nomme toute sa clé primaire (${names.join(", ")}) : ` +
  "ajoutez-la au WHERE, ou modifiez la table elle-même.";
const distinctNested = "ORA-01732: data manipulation operation not legal on this view - Oracle 23ai ne modifie " +
  "(UPDATE, DELETE) jamais une vue DISTINCT qui lit une vue ou une jointure : modifiez la table elle-même.";
const unique = (e) => e instanceof SessionError && !e.interrupted && e.message.startsWith("ORA-00001");

function matchAt(re, text, pos) {
  re.lastIndex = pos;
  return re.exec(text);
}

// Découpe un script SQL*Plus en instructions (sans « ; » final ni « / »).
export function splitScript(text) {
  const out = [];
  let pos = 0;
  const n = text.length;
  const atLineStart = (at) => !text.slice(text.lastIndexOf("\n", at - 1) + 1, at).trim();
  while (pos < n) {
    let m = matchAt(TOKEN_RE, text, pos);
    if (m.groups.ws !== undefined || m.groups.comment !== undefined || m[0] === ";") {
      pos += m[0].length;
      continue;
    }
    if (atLineStart(pos)) {
      const slash = matchAt(SLASH_AT, text, pos);
      if (slash) {
        pos += slash[0].length;
        continue;
      }
    }
    const command = matchAt(COMMAND_AT, text, pos);
    if (command) {
      out.push(command[0].replace(/[\s;]+$/, ""));
      pos += command[0].length;
      continue;
    }
    const block = ["BEGIN", "DECLARE"].includes(m[0].toUpperCase());
    const start = pos;
    let end = pos;
    while (pos < n) {
      m = matchAt(TOKEN_RE, text, pos);
      if (m.groups.ws !== undefined || m.groups.comment !== undefined) {
        pos += m[0].length;
        continue;
      }
      if (!block && m[0] === ";") {
        pos += 1;
        break;
      }
      if (m[0] === "/") {
        const slash = matchAt(SLASH_AT, text, pos);
        if (slash && atLineStart(pos)) {
          pos += slash[0].length;
          break;
        }
      }
      pos += m[0].length;
      end = pos;
    }
    out.push(text.slice(start, end));
  }
  return out;
}

const quote = (name) => `[${name}]`;
const unquote = (text) => text.replace(/^"+|"+$/g, "");
// Nom d'un identifiant tel qu'Oracle le range : entre guillemets tel quel, sinon en majuscules.
const oracleName = ([kind, text]) => (kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : text.toUpperCase());
const clone = (value) => JSON.parse(JSON.stringify(value));
const remove = (list, item) => list.splice(list.indexOf(item), 1);

// Colonnes virtuelles : fonctions qu'Oracle refuse dans l'expression (ORA-54002) et mots d'une
// expression qui ne sont pas des noms de colonnes.
const IMPURE = new Set(["SYSDATE", "SYSTIMESTAMP", "CURRENT_DATE", "CURRENT_TIMESTAMP", "LOCALTIMESTAMP",
  "USER", "UID", "ROWNUM", "ROWID", "SYS_GUID", "DBTIMEZONE", "SESSIONTIMEZONE", "LEVEL"]);
const EXPRESSION_WORDS = new Set(["AND", "OR", "NOT", "NULL", "IS", "IN", "LIKE", "ESCAPE", "BETWEEN", "CASE",
  "WHEN", "THEN", "ELSE", "END", "DATE", "TIMESTAMP", "INTERVAL", "DAY", "MONTH", "YEAR", "HOUR", "MINUTE",
  "SECOND", "TO", "AS", "FROM", "BOTH", "LEADING", "TRAILING", "TRUE", "FALSE"]);

// Clés d'une expression de colonne virtuelle : exacte (jetons en majuscules, parenthèses
// englobantes retirées, opérandes d'un + ou d'un * de premier niveau triés) et lâche (jetons
// triés, sans parenthèses) pour repérer deux écritures qu'on ne sait pas comparer.
function expressionKeys(p, from = 0, to = p.t.length) {
  const word = ([kind, text]) => (kind === "id" ? text.toUpperCase() : text);
  let [a, b] = [from, to];
  while (b - a >= 2 && p.isOp(a, "(") && p.matchParen(a, b) === b - 1) { a++; b--; }
  const parts = [];
  const ops = new Set();
  let start = a;
  for (let k = a; k < b; k++) {
    if (p.isOp(k, "(")) { k = p.matchParen(k, b) ?? b; continue; }
    if (k > start && ["+", "*", "-", "/", "||"].some((op) => p.isOp(k, op))) {
      ops.add(p.t[k][1]);
      parts.push([start, k]);
      start = k + 1;
    }
  }
  parts.push([start, b]);
  const exact = parts.length === 2 && ops.size === 1 && (ops.has("+") || ops.has("*"))
    ? `${[...ops][0]}(${parts.map(([x, y]) => expressionKeys(p, x, y)[0]).sort().join(",")})`
    : p.t.slice(a, b).map(word).join(" ");
  const loose = p.t.slice(from, to).filter((_, i) => !p.isOp(from + i, "(") && !p.isOp(from + i, ")"))
    .map(word).sort().join(" ");
  return [exact, loose];
}
const sortedKey = (list) => JSON.stringify([...list].sort());

function literal(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
}

const raise = (message) => `SELECT RAISE(ABORT, ${literal(message)})`;

// Lecture séquentielle des jetons d'une instruction.
export class Parser extends Rewriter {
  constructor(sql) {
    super(sql);
    this.k = 0;
    this.end = this.t.length;
  }

  done() {
    return this.k >= this.end;
  }

  // Les prochains jetons sont-ils ces mots, dans cet ordre ?
  peek(...list) {
    return list.every((w, i) => this.k + i < this.end && this.isWord(this.k + i, w));
  }

  accept(...list) {
    if (!this.peek(...list)) return false;
    this.k += list.length;
    return true;
  }

  atOp(op) {
    return this.k < this.end && this.isOp(this.k, op);
  }

  expect(...list) {
    if (!this.accept(...list)) fail(`ORA-00905: missing keyword - ${list.join(" ")} attendu`);
  }

  finish() {
    if (!this.done()) {
      fail("ORA-03048: SQL reserved word or symbol is not syntactically valid" +
        ` - « ${this.t[this.k][1]} » inattendu`);
    }
  }

  name(error = "ORA-00904: invalid identifier") {
    if (this.done() || !["id", "qid"].includes(this.t[this.k][0])) fail(error);
    const kind = this.t[this.k][0];
    let text = this.t[this.k][1];
    if (kind === "id" && RESERVED.has(text.toUpperCase())) {
      if (error.includes("ORA-00903")) fail(error);
      const hint = text.toUpperCase() === "COLUMN" ? " - sous Oracle, ADD et MODIFY s'écrivent sans COLUMN" : "";
      fail(`ORA-03050: invalid identifier: "${text.toUpperCase()}" is a reserved word${hint}`);
    }
    if (kind === "qid") {
      // Entre guillemets, Oracle admet tout caractère (espace, tiret, chiffre en tête) sauf le
      // guillemet lui-même ; le nom vide est refusé.
      if (!text.endsWith('"') || text.length < 2) fail(error);
      text = text.slice(1, -1);
      if (text === "") fail("ORA-01741: illegal zero-length identifier");
      if (text.includes('"')) fail('ORA-25716: The identifier contains a double quotation mark (") character');
      // SQLite écrit les noms entre crochets ([d e]) : un crochet fermant ne s'y écrit pas.
      if (text.includes("]")) fail(`${NOT_SIMULATED}nom entre guillemets contenant le caractère ]`);
    }
    // Écriture du nom dans le texte (pour SQLite, donc le panneau du schéma et la complétion) ;
    // le nom rendu est celui d'Oracle : sans guillemets, en majuscules.
    this.spelling = text;
    this.k++;
    return kind === "qid" ? text : text.toUpperCase();
  }

  // Nom de la table ou de la vue d'une instruction LDD ; « schéma.nom » est refusé comme par
  // Oracle (schéma inexistant) : ORA-01918 si l'instruction le crée (created, voir
  // schemaPrefixError), ORA-00942 sinon ; null sans erreur pour DROP … IF EXISTS (ifExists).
  objectName(created = false, ifExists = false) {
    const at = this.k;
    const name = this.name("ORA-00903: invalid table name");
    if (this.atOp(".")) {
      this.k++;
      this.name("ORA-00903: invalid table name");
      if (ifExists) return null;
      fail(schemaPrefixError(this.t[at][1], this.t[at + 2][1], created));
    }
    return name;
  }

  // Bornes [début, fin] du contenu du groupe parenthésé courant.
  parenthesized() {
    if (!this.atOp("(")) fail("ORA-00906: missing left parenthesis");
    const m = this.matchParen(this.k, this.end);
    if (m === null) fail("ORA-00907: missing right parenthesis");
    const bounds = [this.k + 1, m];
    this.k = m + 1;
    return bounds;
  }

  text(a, b) {
    return a < b ? this.src.slice(this.t[a][2], this.t[b - 1][3]) : "";
  }

  names() {
    const [a, b] = this.parenthesized();
    return this.splitTop(a, b).map(([x, y]) => {
      if (y - x !== 1 || !["id", "qid"].includes(this.t[x][0])) fail("ORA-00904: invalid identifier");
      return oracleName(this.t[x]);
    });
  }

  sub(a, b) {
    const part = Object.assign(Object.create(Parser.prototype), this);
    part.k = a;
    part.end = b;
    return part;
  }
}

// Types qu'Oracle accepte mais que la session ne simule pas (hors programme) : refus explicite
// plutôt qu'un ORA-00902 qu'Oracle ne donnerait pas.
const UNSIMULATED_TYPES = words(`RAW LONG BLOB NCLOB BFILE BOOLEAN BOOL JSON XMLTYPE ROWID UROWID VECTOR
  INTERVAL`);

// Type d'une colonne, lu comme Oracle 23ai (vérifié sous Oracle) :
// - nom en plusieurs mots : DOUBLE PRECISION, CHAR[ACTER] VARYING, NCHAR VARYING,
//   NATIONAL CHAR[ACTER] [VARYING], CHARACTER ;
// - type inconnu : ORA-03060 s'il est suivi d'une parenthèse, sinon ORA-00902 (ORA-22858 dans
//   un MODIFY : modify) ; INT(n) : ORA-03061 ; FLOAT(p, s) : ORA-00907 ;
// - TIMESTAMP WITH [LOCAL] TIME ZONE, INTERVAL, LONG, RAW, BLOB… : non simulés.
function parseType(p, modify = false) {
  if (p.done() || p.t[p.k][0] !== "id") fail(UNTYPED_COLUMN);
  const written = p.t[p.k][1].toUpperCase();
  let name = written;
  p.k++;
  if (name === "DOUBLE") {
    if (!p.accept("PRECISION")) fail("ORA-02000: missing PRECISION keyword");
    name = "DOUBLE PRECISION";
  } else if (name === "NATIONAL") {
    if (!p.accept("CHAR") && !p.accept("CHARACTER")) fail(`ORA-00902: invalid datatype - ${name}`);
    name = p.accept("VARYING") ? "NVARCHAR2" : "NCHAR";
  } else if (["CHAR", "CHARACTER", "NCHAR"].includes(name)) {
    if (p.accept("VARYING")) name = name === "NCHAR" ? "NVARCHAR2" : "VARCHAR2";
    else if (name === "CHARACTER") name = "CHAR";
  } else if (name === "TIMESTAMP") {
    const close = p.atOp("(") ? p.matchParen(p.k, p.end) : null;
    const after = close === null ? p.k : close + 1;
    if (after < p.end && p.isWord(after, "WITH")) {
      const local = p.isWord(after + 1, "LOCAL") ? "LOCAL " : "";
      fail(`${NOT_SIMULATED}type TIMESTAMP WITH ${local}TIME ZONE (hors programme)`);
    }
  }
  if (UNSIMULATED_TYPES.has(name)) fail(`${NOT_SIMULATED}type ${name} (hors programme)`);
  const known = name === "DOUBLE PRECISION" || INTEGER_TYPES.includes(name) || DECIMAL_TYPES.includes(name) ||
    FLOAT_TYPES.includes(name) || TEXT_TYPES.includes(name) || ["DATE", "TIMESTAMP", "CLOB"].includes(name);
  if (!known) {
    if (p.atOp("(")) fail(`ORA-03060: Data type ${written} is invalid.`);
    fail(modify ? "ORA-22858: invalid alteration of datatype" : `ORA-00902: invalid datatype - ${written}`);
  }
  const args = [];
  let chars = false;
  if (p.atOp("(")) {
    if (INTEGER_TYPES.includes(name)) fail(`ORA-03061: Precision cannot be specified for data type ${written}.`);
    const [a, b] = p.parenthesized();
    for (const [x, y] of p.splitTop(a, b)) {
      let m = x;
      const sign = p.isOp(m, "-") ? -1 : 1;
      if (sign < 0) m++;
      if (m < y && p.t[m][1] === "*" && sign > 0) args.push(null);
      else if (m < y && /^[0-9]+$/.test(p.t[m][1])) args.push(sign * Number(p.t[m][1]));
      else fail("ORA-02017: integer value required");
      // VARCHAR2(10 CHAR | BYTE) : taille en caractères ou en octets.
      if (m + 1 < y && !(TEXT_TYPES.includes(name) && m + 2 === y && p.isWord(m + 1, "CHAR", "BYTE"))) {
        fail("ORA-00907: missing right parenthesis");
      }
      if (m + 2 === y && p.isWord(m + 1, "CHAR")) chars = true;
    }
    if (FLOAT_TYPES.includes(name) && args.length > 1) fail("ORA-00907: missing right parenthesis");
  }
  const spec = { type: name, size: null, precision: null, scale: null };
  if (INTEGER_TYPES.includes(name)) {
    spec.type = "NUMBER";
    spec.scale = 0;
  } else if (DECIMAL_TYPES.includes(name)) {
    spec.type = "NUMBER";
    if (args.length) {
      if (args[0] !== null && !(args[0] >= 1 && args[0] <= 38)) {
        fail("ORA-01727: numeric precision specifier is out of range (1 to 38)");
      }
      spec.precision = args[0];
      spec.scale = args.length > 1 ? args[1] : args[0] === null ? null : 0;
    } else if (name !== "NUMBER") {
      spec.scale = 0;
    }
  } else if (name === "DOUBLE PRECISION") {
    spec.type = "FLOAT";
    spec.precision = 126;
  } else if (FLOAT_TYPES.includes(name)) {
    if (name === "FLOAT" || name === "REAL") {
      spec.type = "FLOAT";
      spec.precision = args.length ? args[0] : name === "REAL" ? 63 : 126;
    }
  } else if (TEXT_TYPES.includes(name)) {
    if (name === "VARCHAR") spec.type = "VARCHAR2";
    const fixed = name === "CHAR" || name === "NCHAR";
    let size = 1;
    if (args.length) size = args[0] || 0;
    else if (!fixed) fail("ORA-00906: missing left parenthesis - la taille est obligatoire");
    if (size < 1) fail("ORA-01723: zero-length columns are not allowed");
    if (size > (fixed ? 2000 : 4000)) fail("ORA-00910: specified length too long for its datatype");
    spec.size = size;
    if (chars && !name.startsWith("N")) spec.chars = true;
  }
  return spec;
}

// Fin de l'expression d'un DEFAULT : la première contrainte, ou un mot qui suit une valeur
// sans opérateur entre eux (DEFAULT 0 NUMBER, DEFAULT 1 AUTO_INCREMENT).
const DEFAULT_STOPS = ["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "REFERENCES", "COLLATE"];
const CASE_WORDS = ["CASE", "WHEN", "THEN", "ELSE", "END", "AND", "OR", "NOT", "IS", "NULL", "IN", "LIKE", "BETWEEN"];
function defaultEnd(p) {
  let depth = 0;
  let inCase = 0;
  let operand = false;
  for (let m = p.k; m < p.end; m++) {
    const [kind, text] = p.t[m];
    const word = kind === "id" ? text.toUpperCase() : null;
    if (depth === 0) {
      if (DEFAULT_STOPS.includes(word) || (word === "NOT" && p.isWord(m + 1, "NULL") && !inCase) ||
          (word === "NULL" && m > p.k && !inCase)) return m;
      if (operand && !inCase && kind !== "op") return m;
    }
    if (p.isOp(m, "(")) depth++;
    else if (p.isOp(m, ")")) depth--;
    if (word === "CASE") inCase++;
    else if (word === "END" && inCase) inCase--;
    // DATE '…', TIMESTAMP '…', INTERVAL '…' : le mot et la chaîne ne font qu'un littéral.
    const typed = ["DATE", "TIMESTAMP", "INTERVAL"].includes(word) && m + 1 < p.end && p.t[m + 1][0] === "str";
    operand = kind !== "op" ? !CASE_WORDS.includes(word) && !typed : text === ")";
  }
  return p.end;
}

// Élément inattendu dans la définition d'une colonne, à la place d'une contrainte.
// Éléments de colonne valides sous Oracle mais non simulés (état de contrainte, index…).
const COLUMN_OPTIONS = words("DISABLE ENABLE VALIDATE NOVALIDATE RELY NORELY USING VISIBLE INVISIBLE ENCRYPT DECRYPT");
function unexpectedInColumn(p) {
  if (!p.done() && p.t[p.k][0] === "id" && COLUMN_OPTIONS.has(p.t[p.k][1].toUpperCase())) {
    fail(`${NOT_SIMULATED}${p.t[p.k][1].toUpperCase()} dans la définition d'une colonne`);
  }
  if (p.peek("NOT") && !p.peek("NOT", "NULL") && !p.peek("NOT", "DEFERRABLE")) fail("ORA-02000: missing NULL keyword");
  if (p.peek("PRIMARY") || p.peek("UNIQUE") || p.peek("CHECK") || p.peek("REFERENCES") || p.peek("NOT")) return;
  const [kind, text] = p.t[p.k];
  if (kind === "id" && !KEYWORDS.has(text.toUpperCase()) && !RESERVED.has(text.toUpperCase()) &&
      text.toUpperCase() !== "IDENTITY") {
    fail("ORA-03062: missing comma or right parenthesis");
  }
  fail(`ORA-03099: unexpected item ${text.toUpperCase()} in a column definition`);
}

// Clauses physiques après la liste de colonnes d'un CREATE TABLE (stockage, journalisation,
// compression) : sans effet dans la session, acceptées comme par Oracle ; une autre option
// donne ORA-00922 (ENGINE=InnoDB de MySQL, COLLATE…).
const TABLESPACES = ["USERS", "SYSTEM", "SYSAUX"];
// Options de table valides sous Oracle, non simulées.
const TABLE_OPTIONS = words(`ORGANIZATION ENABLE DISABLE READ RESULT_CACHE ROWDEPENDENCIES NOROWDEPENDENCIES PARTITION
  FLASHBACK INMEMORY NO ROW MAXTRANS`);
const FLAGS = words("LOGGING NOLOGGING NOCOMPRESS CACHE NOCACHE NOPARALLEL MONITORING NOMONITORING");
function tableClauses(p, beforeAs = false) {
  const integer = (low, high, error) => {
    if (p.done() || !/^[0-9]+$/.test(p.t[p.k][1]) || Number(p.t[p.k][1]) < low || Number(p.t[p.k][1]) > high) {
      fail(error);
    }
    p.k++;
  };
  while (!p.done() && !(beforeAs && p.peek("AS"))) {
    if (p.accept("TABLESPACE")) {
      if (p.done() || !["id", "qid"].includes(p.t[p.k][0])) fail("ORA-02216: tablespace name expected");
      const name = unquote(p.t[p.k][1]).toUpperCase();
      if (!TABLESPACES.includes(name)) fail(`ORA-00959: tablespace '${name}' does not exist`);
      p.k++;
    } else if (p.accept("PCTFREE")) {
      integer(0, 99, "ORA-02211: invalid value for PCTFREE or PCTUSED");
    } else if (p.accept("PCTUSED")) {
      integer(1, 99, "ORA-02211: invalid value for PCTFREE or PCTUSED");
    } else if (p.accept("INITRANS")) {
      integer(1, 255, "ORA-02207: invalid INITRANS option value");
    } else if (p.accept("STORAGE")) {
      p.parenthesized();
    } else if (p.accept("SEGMENT", "CREATION")) {
      if (!p.accept("IMMEDIATE") && !p.accept("DEFERRED")) fail("ORA-00922: missing or invalid option");
    } else if (p.accept("COMPRESS")) {
      p.accept("BASIC");
      if (p.peek("FOR")) fail(`${NOT_SIMULATED}COMPRESS FOR …`);
    } else if (!p.done() && p.t[p.k][0] === "id" && TABLE_OPTIONS.has(p.t[p.k][1].toUpperCase())) {
      fail(`${NOT_SIMULATED}option de table ${p.t[p.k][1].toUpperCase()}`);
    } else if (p.accept("DEFAULT", "COLLATION")) {
      fail("ORA-43929: Collation cannot be specified if parameter MAX_STRING_SIZE=STANDARD");
    } else if (p.accept("PARALLEL")) {
      if (p.atOp("(")) fail(`${NOT_SIMULATED}PARALLEL (…)`);
      if (!p.done() && /^[0-9]+$/.test(p.t[p.k][1])) p.k++;
    } else if (!p.done() && p.t[p.k][0] === "id" && FLAGS.has(p.t[p.k][1].toUpperCase())) {
      p.k++;
    } else {
      fail("ORA-00922: missing or invalid option");
    }
  }
}

// Une contrainte CHECK de colonne nomme-t-elle autre chose que sa colonne ? Oracle le refuse
// (ORA-02438) avant de chercher ce nom : c.f. CHECK (typeC IN ("SIMPLE", "DOUBLE")).
const CONDITION_WORDS = words(`DATE TIMESTAMP INTERVAL TRUE FALSE LEADING TRAILING BOTH ESCAPE YEAR MONTH DAY
  HOUR MINUTE SECOND CASE WHEN THEN ELSE END NAN INFINITE JSON CURRENT_DATE CURRENT_TIMESTAMP SYSTIMESTAMP
  DBTIMEZONE SESSIONTIMEZONE`);
function otherNames(cond, own) {
  const t = new Rewriter(cond).t;
  return t.some(([kind, text], m) => {
    if (kind !== "id" && kind !== "qid") return false;
    if (m + 1 < t.length && (t[m + 1][1] === "(" || t[m + 1][1] === ".")) return false;   // fonction, table.
    if (m + 1 < t.length && kind === "id" && t[m + 1][0] === "str") return false;          // N'x', q'[x]'
    if (m > 0 && t[m - 1][1] === ".") return false;
    if (m > 0 && t[m - 1][0] === "id" && t[m - 1][1].toUpperCase() === "AS") return false;  // CAST(a AS type)
    const key = kind === "qid" ? text.slice(1, -1) : text.toUpperCase();
    if (kind === "id" && (KEYWORDS.has(key) || RESERVED.has(key) || CONDITION_WORDS.has(key))) return false;
    // La session range les colonnes en majuscules, même entre guillemets (voir #518 n° 11).
    return key.toUpperCase() !== own;
  });
}

function displayType(col) {
  const kind = col.type;
  if (col.size !== null) return `${kind}(${col.size}${col.chars ? " CHAR" : ""})`;
  if (kind === "FLOAT") return `FLOAT(${col.precision})`;
  if (kind === "NUMBER") {
    if (col.precision === null && col.scale === null) return kind;
    const precision = col.precision ?? 38;
    return col.scale ? `NUMBER(${precision},${col.scale})` : `NUMBER(${precision})`;
  }
  return kind === "TIMESTAMP" ? "TIMESTAMP(6)" : kind;
}

function dataLength(col) {
  // Base en AL32UTF8 : 4 octets par caractère pour une taille en caractères (VARCHAR2(10 CHAR)).
  if (col.size !== null) return col.type === "NCHAR" || col.type === "NVARCHAR2" ? col.size * 2 : col.size * (col.chars ? 4 : 1);
  return { DATE: 7, TIMESTAMP: 11, CLOB: 4000, BINARY_FLOAT: 4, BINARY_DOUBLE: 8 }[col.type] ?? 22;
}

export function family(col) {
  if (["NUMBER", "FLOAT", "BINARY_FLOAT", "BINARY_DOUBLE"].includes(col.type)) return "number";
  if (col.type === "DATE" || col.type === "TIMESTAMP") return "date";
  return "text";
}

function find(items, name) {
  const key = name.toUpperCase();
  return items.find((item) => item.key === key) ?? null;
}

// Objet ou colonne désigné par l'utilisateur : nom d'Oracle exact (un nom entre guillemets en
// casse mixte ne se retrouve pas sans ses guillemets, ni un nom sans guillemets par "Nom").
function named(items, name) {
  const item = find(items, name);
  return item && item.name === name ? item : null;
}

function column(table, name) {
  return named(table.cols, name) ?? fail(`ORA-00904: "${name}": invalid identifier`);
}

export function conditionColumns(table, cond) {
  const used = new Rewriter(cond).t
    .filter(([kind]) => kind === "id" || kind === "qid")
    .map(([, text]) => unquote(text).toUpperCase());
  return table.cols.map((c) => c.key).filter((key) => used.includes(key));
}

// Une session : une base vide au départ, puis run(script) ou execute(instruction).
// Requête sans les parenthèses qui l'entourent.
function bareQuery(text) {
  const p = new Parser(text);
  let [a, b] = [0, p.t.length];
  while (p.isOp(a, "(") && p.matchParen(a, b) === b - 1) { a++; b--; }
  return p.text(a, b);
}

// Erreurs levées en lisant une ligne, jamais à l'analyse : conversions, division par zéro, sous-requête
// de plusieurs lignes, texte lu comme un booléen.
const ROW_ERROR = /\bORA-(?:01722|01427|01476|01426|018[3-6]\d|61800)\b/;

export class Session {
  constructor(SQL) {
    this.db = new SQL.Database();
    setupOracle(this.db);
    // Contrôles des déclencheurs des tables (types, NOT NULL, CHECK, arrondi) : suspendus le temps
    // d'une valeur provisoire de clé (keysAtEnd).
    this.controls = true;
    this.db.create_function("ORA__CONTROLES", () => (this.controls ? 1 : 0));
    this.db.create_function("ORA__CONTROLES_SET", (on) => { this.controls = Boolean(on); return on; });
    this.sql("PRAGMA legacy_alter_table = ON");
    this.tables = [];
    this.views = [];
    this.serial = 8000;
    // Noms écrits entre guillemets avec des minuscules ("Tq", "Col") dans un CREATE ou un ALTER
    // réussi : la session les connaît ensuite avec cette casse (checkOracle, known).
    this.quoted = new Set();
    // Compteur des garde-fous (execute.js) partagé par les instructions d'un script, s'il est
    // fixé (runDdlScript) ; sinon chaque instruction a le sien.
    this.spent = undefined;
    this.inTransaction = false;
    for (const [name, cols] of DICTIONARY) {
      this.sql(`CREATE TEMP TABLE ${name} (${cols.map(quote).join(", ")})`);
    }
    this.sql("PRAGMA foreign_keys = ON");
  }

  // ── Accès à SQLite ─────────────────────────────────────────────────────────

  sql(text) {
    let stmt = null;
    try {
      stmt = this.db.prepare(withoutNational(text));
      const rows = collect(stmt, this.spent);
      return [stmt.getColumnNames().map(scalarHeader), rows];
    } catch (e) {
      if (e instanceof SessionError) throw e;
      throw new SessionError(String(e.message ?? e), Boolean(e.interrupted));
    } finally {
      stmt?.free();
    }
  }

  rows(text) {
    return this.sql(text)[1];
  }

  close() {
    this.db.close();
  }

  // ── Point d'entrée ─────────────────────────────────────────────────────────

  // Exécute un script comme SQL*Plus : une erreur n'arrête pas la suite.
  run(script) {
    return splitScript(script).map((statement) => this.execute(statement));
  }

  // Exécute une instruction : { sql, cols, rows } ou { sql, error }.
  execute(statement) {
    const out = { sql: statement };
    // Colonne ou table nommée LIMIT, USING… : écrite "LIMIT", que SQLite admet (name-words.js).
    const { sql, words } = quoteNames(statement, this.names());
    // Mots récrits, à rendre sans guillemets ; un mot que l'étudiant écrit lui-même "LIMIT" les garde.
    this.quotedWords = new Map([...words].filter(([w]) => !statement.includes(`"${w}"`)));
    this.statement = sql;   // pour explain, appelé aussi par les LDD
    try {
      const result = this.dispatch(sql);
      if (result) {
        [out.cols, out.rows] = result;
        if (words.size) out.cols = out.cols.map((c) => withoutQuotes(c, this.quotedWords, true));
      }
    } catch (e) {
      if (!(e instanceof SessionError)) throw e;
      out.error = e.message.replace(/following '[^\n]*?'(?= - |\n|$)/, (text) => withoutQuotes(text, this.quotedWords));
      if (e.interrupted) out.interrupted = true;
    }
    return out;
  }

  // Noms (en majuscules) des tables, des vues et de leurs colonnes, dictionnaire compris.
  names() {
    const out = new Set(["DEFERRABLE"]);   // colonne de User_Constraints
    for (const obj of [...this.tables, ...this.views]) {
      out.add(obj.key);
      for (const c of obj.cols) out.add(c.key);
    }
    return out;
  }

  dispatch(statement) {
    if (COMMAND_START.test(statement)) {
      // Nom entre guillemets : espaces admises ("d e") ; guillemet non fermé : SP2-0312.
      const m = /^DESC(?:RIBE)?\s+("[^"]+"|[^\s"]+?)\s*;?$/i.exec(statement);
      if (m) return this.describe(m[1].startsWith('"') ? unquote(m[1]) : m[1].toUpperCase());
      if (/^DESC(?:RIBE)?\s+"[^"]*$/i.test(statement)) fail('SP2-0312: missing terminating quote (").');
      if (/^DESC/i.test(statement)) fail("SP2-0565: Illegal identifier.");
      // START fichier : lance un fichier de commandes, absent de la page (START TRANSACTION
      // n'existe pas sous Oracle : une transaction commence avec le premier LMD).
      const start = /^START(?:\s+(\S+?))?\s*;?\s*$/i.exec(statement);
      if (start) {
        if (!start[1]) fail("SP2-1506: START, @ or @@ command has no arguments");
        fail(`SP2-0310: unable to open file "${start[1]}${/\.[^./\\]*$/.test(start[1]) ? "" : ".sql"}" - ` +
          "START lance un fichier de commandes SQL*Plus ; une transaction commence d'elle-même avec le " +
          "premier INSERT, UPDATE ou DELETE et se termine par COMMIT ou ROLLBACK.");
      }
      return null;
    }
    const p = new Parser(statement);
    if (p.done()) return null;
    if (p.peek("SELECT") || p.peek("WITH") || p.isOp(0, "(")) return this.query(statement);
    if (p.peek("INSERT") || p.peek("UPDATE") || p.peek("DELETE")) return this.dml(statement);
    if (p.accept("COMMIT")) {
      p.accept("WORK");
      p.finish();
      return this.commit();
    }
    if (p.accept("ROLLBACK")) {
      p.accept("WORK");
      if (p.accept("TO")) {
        p.accept("SAVEPOINT");
        const name = p.name();
        p.finish();
        const never = `ORA-01086: savepoint '${name.toUpperCase()}' never established`;
        if (!this.inTransaction) fail(never);
        try {
          this.sql(`ROLLBACK TO ${quote(name.toUpperCase())}`);
        } catch {
          fail(never);
        }
        this.refreshViews();
        return null;
      }
      p.finish();
      return this.rollback();
    }
    if (p.accept("SAVEPOINT")) {
      const name = p.name();
      p.finish();
      this.begin();
      this.sql(`SAVEPOINT ${quote(name.toUpperCase())}`);
      return null;
    }
    if (p.peek("BEGIN")) return this.block(p);
    if (p.accept("CREATE")) {
      const replace = p.accept("OR", "REPLACE");
      if (p.accept("VIEW")) return this.ddl(() => this.createView(p, replace), p);
      if (p.accept("TABLE") && !replace) return this.ddl(() => this.createTable(p), p);
      if (!replace && (p.peek("INDEX") || p.peek("UNIQUE", "INDEX"))) {
        const unique = p.accept("UNIQUE");
        p.expect("INDEX");
        return this.ddl(() => this.createIndex(p, unique));
      }
      if (!replace && p.peek("BITMAP", "INDEX")) fail(`${NOT_SIMULATED}index BITMAP : écrivez CREATE INDEX`);
    } else if (p.accept("ALTER")) {
      if (p.accept("TABLE")) return this.ddl(() => this.alterTable(p), p);
      if (p.accept("SESSION")) return null;
      if (p.done() || !ORACLE_ALTER.has(p.t[p.k][1].toUpperCase())) fail("ORA-00940: invalid ALTER command");
    } else if (p.accept("DROP")) {
      if (p.accept("TABLE")) return this.ddl(() => this.dropTable(p));
      if (p.accept("VIEW")) return this.ddl(() => this.dropView(p));
      if (p.accept("INDEX")) return this.ddl(() => this.dropIndex(p));
    } else if (p.accept("TRUNCATE")) {
      if (p.accept("TABLE")) return this.ddl(() => this.truncate(p));
    } else if (p.peek("DECLARE")) {
      fail(`${NOT_SIMULATED}bloc PL/SQL avec DECLARE`);
    } else if (p.peek("MERGE")) {
      fail(`${NOT_SIMULATED}MERGE (hors programme) : écrivez un UPDATE des lignes présentes, puis un ` +
        "INSERT … SELECT … WHERE NOT EXISTS (…) des autres");
    } else {
      fail(`SP2-0734: unknown command beginning « ${p.t[0][1]} »`);
    }
    return fail(NOT_SIMULATED + p.t.slice(0, 3).map(([, text]) => text).join(" ").toUpperCase());
  }

  // ── Transactions ───────────────────────────────────────────────────────────

  begin() {
    if (!this.inTransaction) {
      this.sql("BEGIN");
      this.inTransaction = true;
    }
  }

  commit() {
    if (this.inTransaction) {
      try {
        this.sql("COMMIT");
      } catch (e) {
        this.sql("ROLLBACK");
        this.inTransaction = false;
        this.refreshViews();
        if (e.message.includes("FOREIGN KEY constraint failed")) {
          fail("ORA-02091: transaction rolled back - clé étrangère différée violée (ORA-02291)");
        }
        throw e;
      }
      this.inTransaction = false;
    }
    return null;
  }

  rollback() {
    if (this.inTransaction) {
      this.sql("ROLLBACK");
      this.inTransaction = false;
      this.refreshViews();
    }
    return null;
  }

  // Le dictionnaire est une table de la base : une annulation y défait aussi la revalidation
  // d'une vue, qu'Oracle garde. On le réécrit d'après le catalogue.
  refreshViews() {
    if (this.views.length) this.refreshDictionary();
  }

  block(p) {
    p.expect("BEGIN");
    if (!(p.end > 1 && p.isOp(p.end - 1, ";") && p.isWord(p.end - 2, "END"))) {
      fail("ORA-06550: PLS-00103 - un bloc se termine par « END; »");
    }
    const bodyEnd = p.end - 2;
    const body = p.t.slice(p.k, bodyEnd).map(([, text]) => text.toUpperCase()).join(" ");
    // Boucle de nettoyage des scripts du cours : suppression de toutes les vues.
    if (new RegExp("^FOR (\\S+) IN \\( SELECT VIEW_NAME FROM USER_VIEWS \\) LOOP EXECUTE IMMEDIATE" +
        " 'DROP VIEW \"' \\|\\| \\1 \\. VIEW_NAME \\|\\| '\"' ; END LOOP ;$").test(body)) {
      return this.ddl(() => this.dropAllViews());
    }
    const statements = [];
    let start = p.k;
    let depth = 0;
    for (let m = p.k; m < bodyEnd; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      else if (depth === 0 && p.isOp(m, ";")) {
        if (start < m) statements.push([start, m]);
        start = m + 1;
      }
    }
    if (start < bodyEnd) fail("ORA-06550: PLS-00103 - « ; » attendu avant END");
    if (!statements.length) fail("ORA-06550: PLS-00103 - un bloc vide contient au moins NULL;");
    for (const [a] of statements) {
      if (p.isWord(a, "SELECT", "WITH")) {
        fail("ORA-06550: PLS-00428: an INTO clause is expected in this SELECT statement");
      }
      if (p.isWord(a, "CREATE", "ALTER", "DROP", "TRUNCATE", "DESC", "DESCRIBE")) {
        fail("ORA-06550: PLS-00103 - pas de LDD ni de commande SQL*Plus dans un bloc");
      }
      if (!p.isWord(a, "INSERT", "UPDATE", "DELETE", "COMMIT", "ROLLBACK", "SAVEPOINT", "NULL")) {
        fail(`${NOT_SIMULATED}${p.t[a][1].toUpperCase()} dans un bloc PL/SQL` +
          " (seuls LMD et contrôle de transaction le sont)");
      }
    }
    this.begin();
    this.sql("SAVEPOINT ora__block");
    try {
      for (const [a, b] of statements) {
        if (p.isWord(a, "NULL")) continue;
        this.dispatch(p.text(a, b));
        if (!this.inTransaction) {            // COMMIT ou ROLLBACK : le travail suivant repart de là
          this.begin();
          this.sql("SAVEPOINT ora__block");
        }
      }
    } catch (e) {
      if (this.inTransaction) {
        try {
          this.sql("ROLLBACK TO ora__block");
          this.sql("RELEASE ora__block");
          this.refreshViews();
        } catch {
          this.rollback();
        }
      }
      throw e;
    }
    this.sql("RELEASE ora__block");
    return null;
  }

  // ── Interrogation et LMD ───────────────────────────────────────────────────

  // Instruction exécutée comme Oracle (oracle-run.js), avec les noms connus de la session et
  // ses explications ; prepare : réécriture propre à la session, après les contrôles stricts.
  // finish : retouche du SQLite traduit, avant exécution (cible d'un UPDATE, retarget).
  asOracle(statement, prepare, explain, finish = null) {
    const r = runOracle(this.db, statement, {
      known: this.quoted,
      prepare,
      finish,
      // Colonnes d'une table ou d'une vue de la session : leurs noms d'Oracle, du catalogue
      // ("Col" tel quel, les autres en majuscules) ; une table du dictionnaire : en majuscules.
      columns: this.catalogColumns(),
      explain,
      spent: this.spent,
      chars: () => this.charColumns(),
      types: (schema) => this.oracleTypes(schema),
    });
    if (r.error) fail(r.error, r.interrupted);
    this.revalidate(statement);
    return r;
  }

  // Types d'Oracle des tables de la session (SQLite déclare DATE en TEXT) ; vue : inconnus.
  oracleTypes(schema) {
    return Object.fromEntries(Object.entries(schema).map(([name, cols]) => {
      // Vue : type d'une colonne venue d'une colonne de table ; inconnu pour une expression, dont
      // le type n'est que déduit de la première ligne (une date y est du texte).
      const table = find(this.tables, name) ?? find(this.views, name);
      return [name, cols.map((c) => { const col = table ? find(table.cols, c) : null; return col && !col.deduced ? col.type ?? null : null; })];
    }));
  }

  query(statement) {
    const prepare = () => {
      const tokens = new Rewriter(statement);
      let depth = 0;
      for (let m = 0; m < tokens.t.length; m++) {
        if (tokens.isOp(m, "(")) depth++;
        else if (tokens.isOp(m, ")")) depth--;
        // SQLite accepte « WITH … DELETE » : Oracle non, et le LMD échapperait à la transaction.
        if (depth === 0 && tokens.isWord(m, "INSERT", "UPDATE", "DELETE")) {
          fail("ORA-00928: SELECT keyword missing");
        }
      }
      return statement;
    };
    const { cols, rows } = this.asOracle(statement, prepare, (message) => this.explain(message, statement));
    return [cols, rows];
  }

  dml(statement) {
    const form = readDml(statement, (name) => find(this.tables, name)?.cols.map((c) => c.key) ?? null,
      (name) => this.virtualOf(name));
    if (form.error) {
      if (form.table && !find(this.tables, form.table) && !find(this.views, form.table)) fail(this.noTable(form.table));
      fail(form.error);
    }
    if (form.multi) return this.multiInsert(statement, form.multi);
    form.sql = this.withoutUpdateOrder(form.sql);
    const through = this.viewDml(statement, form.sql);
    if (through !== undefined) return through;
    let verb = null, target = null, p = null;
    const prepare = () => {
      p = new Parser(form.sql);
      verb = p.t[0][1].toUpperCase();
      let sql = form.sql;
      p.k = 1;
      if (verb === "INSERT") {
        if (!p.accept("INTO")) fail("ORA-00925: missing INTO keyword");
      } else if (verb === "DELETE") {
        if (!p.accept("FROM")) sql = `DELETE FROM ${sql.slice(p.t[0][3])}`;   // FROM est facultatif sous Oracle
      }
      const named = p.k;
      if (p.atOp("(")) {
        fail(`${NOT_SIMULATED}LMD sur une requête entre parenthèses (vue en ligne, hors programme) : modifiez la ` +
          "table elle-même (DELETE FROM t WHERE …), ou créez une vue (CREATE VIEW) et modifiez-la.");
      }
      target = p.objectName();
      if ((verb === "UPDATE" || verb === "DELETE") && !p.done() && p.t[p.k][0] === "id" &&
          !["SET", "WHERE", "AS", "RETURNING"].includes(p.t[p.k][1].toUpperCase())) {
        // « UPDATE table alias » : SQLite exige AS.
        sql = `${p.src.slice(0, p.t[named][3])} AS ${p.src.slice(p.t[p.k][2])}`;
        if (verb === "DELETE" && named === 1) sql = `DELETE FROM ${sql.slice(p.t[0][3])}`;
      }
      if (this.isDictionary(target)) {
        fail("ORA-01031: insufficient privileges - le dictionnaire ne se modifie pas");
      }
      if (!find(this.tables, target) && !find(this.views, target)) {
        fail(this.noTable(target));
      }
      if (verb !== "INSERT" && find(this.views, target)) sql = this.withoutViewAlias(sql, target) ?? sql;
      if (verb === "INSERT") sql = this.viewDefaults(sql, find(this.views, target)) ?? sql;
      if (verb !== "INSERT") {
        const where = this.clauseEnd(p, p.k, p.t.length);
        if (p.isWord(where, "WHERE")) this.trailingClause(p, where, verb);
      }
      if (verb === "UPDATE") sql = this.updateDefaults(sql, find(this.tables, target));
      this.begin();
      return sql;
    };
    const explain = (message) => this.explain(message, statement, verb, target, p);
    // UPDATE dont une sous-requête relit la table modifiée : Oracle lui donne l'état d'avant
    // l'instruction, SQLite les lignes déjà modifiées. Des copies figées (TEMP, mêmes noms) de la
    // table et des vues qui la lisent les masquent pour ces sous-requêtes ; l'UPDATE vise main.<cible>.
    // Copies créées après les contrôles stricts (dans prepare), retirées après l'instruction.
    const frozen = this.frozenTable(form.sql);
    let made = null;
    const attempt = () => {
      try {
        this.asOracle(statement, frozen ? () => { const sql = prepare(); made = this.freeze(frozen); return sql; } : prepare,
          explain, frozen ? (sql) => this.retarget(sql, (name) => `main.${name}`) : null);
      } finally {
        if (made) this.thaw(made);
        made = null;
      }
    };
    try {
      attempt();
    } catch (e) {
      // SQLite contrôle l'unicité ligne à ligne, Oracle en fin d'instruction : « SET id = id + 1 »
      // ou un échange de deux clés est rejoué en deux temps (updateAtEnd, keysAtEnd).
      if (verb !== "UPDATE" || !unique(e) || p.t.some((_, m) => p.isWord(m, "RETURNING"))) throw e;
      const table = find(this.tables, target);
      if (table) return this.updateAtEnd(table, statement, prepare, explain);
      let through;
      try {
        through = find(this.views, target) ? this.viewDml(statement, form.sql, true) : undefined;
      } catch (f) {
        if (f instanceof SessionError && f.message.startsWith(NOT_SIMULATED)) throw e;
        throw f;
      }
      if (through === undefined) throw e;
    }
    return null;
  }

  // Colonnes virtuelles d'une copie de la table (sans ses déclencheurs), recalculées.
  recompute(table, copy) {
    const virtual = table.cols.filter((c) => c.virtual);
    if (!virtual.length) return;
    this.sql(`UPDATE ${copy} SET ${virtual.map((c) => `${quote(c.name)} = (${this.translate(c.virtual, table)})`).join(", ")}`);
  }

  // Colonnes virtuelles d'une table, ou colonnes d'une vue qui en viennent (readView) :
  // { columns, virtual: Set } pour readDml, ou null.
  virtualOf(name) {
    const table = find(this.tables, name);
    const view = table ? null : find(this.views, name);
    const object = table ?? view;
    if (!object) return null;
    let flags = object.cols.map((c) => Boolean(c.virtual));
    if (view && this.tables.some((t) => t.cols.some((c) => c.virtual))) {
      const origins = this.readView(view.text, view.cols.map((c) => c.key))?.origins ?? [];
      flags = view.cols.map((_, i) => Boolean(origins[i]?.[1]?.virtual));
    }
    if (!flags.some(Boolean)) return null;
    return { columns: object.cols.map((c) => c.key), virtual: new Set(object.cols.filter((_, i) => flags[i]).map((c) => c.key)) };
  }

  // UPDATE (sql) dont une sous-requête relit la table modifiée (table, ou table d'une vue simple),
  // nommée ailleurs que comme cible, directement ou par une vue qui la lit :
  // { table, views : ces vues }, ou null.
  frozenTable(sql) {
    const p = new Parser(sql);
    if (!p.isWord(0, "UPDATE")) return null;
    const k = p.isOp(2, ".") ? 3 : 1;
    if (!p.t[k] || !["id", "qid"].includes(p.t[k][0])) return null;
    const name = unquote(p.t[k][1]);
    const direct = find(this.tables, name);
    const view = direct ? null : find(this.views, name);
    const table = direct ?? (view?.baseTable ? find(this.tables, view.baseTable) : null);
    if (!table) return null;
    const views = this.viewsReading(table);
    const reading = new Set([table.key, ...views.map((v) => v.key)]);
    const reads = p.t.some(([kind, text], m) => m !== k && ["id", "qid"].includes(kind) && !p.isOp(m + 1, ".") &&
      !(m > 0 && p.isOp(m - 1, ".")) && reading.has(unquote(text).toUpperCase()));
    return reads ? { table, views } : null;
  }

  // Vues qui lisent la table, à tout niveau.
  viewsReading(table) {
    const names = (text) => {
      const q = new Parser(text);
      return new Set(q.t.filter(([kind], m) => ["id", "qid"].includes(kind) && !q.isOp(m + 1, ".") && !(m > 0 && q.isOp(m - 1, ".")))
        .map(([, x]) => unquote(x).toUpperCase()));
    };
    const reading = new Set([table.key]);
    for (let grown = true; grown;) {
      grown = false;
      for (const v of this.views) {
        if (reading.has(v.key)) continue;
        const read = names(v.text);
        if ([...reading].some((x) => read.has(x))) { reading.add(v.key); grown = true; }
      }
    }
    return this.views.filter((v) => reading.has(v.key));
  }

  // Copies figées d'une table et des vues qui la lisent (frozenTable), dans le schéma TEMP sous
  // leurs noms : elles les masquent. Rend ce qu'il faudra retirer (thaw).
  freeze({ table, views }) {
    const made = { table, views: [] };
    this.copyTable(table);
    for (const v of views) {
      const [, rows] = this.sql(`SELECT sql FROM main.sqlite_master WHERE type = 'view' AND lower(name) = lower('${v.name.replace(/'/g, "''")}')`);
      if (!rows.length) continue;
      this.sql(String(rows[0][0]).replace(/^CREATE\s+VIEW/i, "CREATE TEMP VIEW"));
      made.views.push(v);
    }
    return made;
  }

  thaw({ table, views }) {
    for (const v of [...views].reverse()) this.sql(`DROP VIEW IF EXISTS temp.${quote(v.name)}`);
    this.sql(`DROP TABLE IF EXISTS temp.${quote(table.name)}`);
  }

  // Copie TEMP d'une table, sans contraintes ni déclencheurs, rowid compris (name : son nom) ;
  // ses clés primaire et UNIQUE deviennent des index simples (sous-requêtes par la clé).
  copyTable(table, name = table.name) {
    const cols = table.cols.map((c) => quote(c.name)).join(", ");
    this.sql(this.tableSql({ ...table, cons: [] }, name).replace(/^CREATE TABLE/, "CREATE TEMP TABLE"));
    this.sql(`INSERT INTO temp.${quote(name)} (rowid, ${cols}) SELECT rowid, ${cols} FROM main.${quote(table.name)}`);
    this.uniqueKeys(table).forEach((c, i) => {
      this.sql(`CREATE INDEX temp.${quote(`ora__i${i}_${name}`)} ON ${quote(name)} (${c.cols.map(quote).join(", ")})`);
    });
  }

  // UPDATE traduit (sql) dont la table cible devient name(texte de la cible) ; sans alias, la
  // cible garde son nom comme alias (colonnes qualifiées « t.col »).
  retarget(sql, name) {
    const p = new Parser(sql);
    const k = p.isOp(2, ".") ? 3 : 1;
    const text = p.t[k][1];
    const alias = p.isWord(k + 1, "AS") || (p.t[k + 1] && ["id", "qid"].includes(p.t[k + 1][0]) && !p.isWord(k + 1, "SET"));
    const replaced = name(text);
    const named = alias || replaced.endsWith(`.${text}`) ? replaced : `${replaced} AS ${text}`;
    return sql.slice(0, p.t[1][2]) + named + sql.slice(p.t[k][3]);
  }

  // UPDATE d'une table refusé par SQLite pour un doublon passager : l'instruction est rejouée sur
  // une copie temporaire sans contraintes (même nom : elle masque la table), qui donne les
  // nouvelles valeurs ; elles sont ensuite écrites dans la table, l'unicité contrôlée en fin
  // d'instruction comme sous Oracle.
  updateAtEnd(table, statement, prepare, explain) {
    const name = quote(table.name);
    const cols = table.cols.map((c) => quote(c.name));
    const work = "temp.ora__work";
    this.atomic(() => {
      // Copie de travail, de nom distinct : la table, et une éventuelle copie figée, gardent
      // l'état d'avant pour les sous-requêtes.
      this.copyTable(table, "ora__work");
      this.asOracle(statement, prepare, explain, (sql) => this.retarget(sql, () => "ora__work"));
      this.recompute(table, work);
      const differs = (c) => `m.${c} IS NOT s.${c}`;
      this.sql(`CREATE TEMP TABLE ora__keys AS SELECT s.rowid AS ora__r, ${cols.map((c) => `s.${c} AS ${c}`).join(", ")}` +
        ` FROM ${work} s JOIN main.${name} m ON m.rowid = s.rowid WHERE ${cols.map(differs).join(" OR ")}`);
      this.sql("CREATE INDEX temp.ora__keys_r ON ora__keys (ora__r)");
      const [, [flags]] = this.sql(`SELECT ${cols.map((c) => `COALESCE(MAX(${differs(c)}), 0)`).join(", ")}` +
        ` FROM ${work} s JOIN main.${name} m ON m.rowid = s.rowid`);
      this.sql(`DROP TABLE ${work}`);
      const changed = table.cols.filter((_, i) => flags[i]);
      if (changed.length) {
        const set = changed.map((c) => `${quote(c.name)} = (SELECT ${quote(c.name)} FROM ora__keys WHERE ora__r = ${name}.rowid)`);
        this.keysAtEnd(table, changed.map((c) => c.key), "SELECT ora__r FROM ora__keys", explain,
          `UPDATE ${name} SET ${set.join(", ")} WHERE rowid IN (SELECT ora__r FROM ora__keys)`);
      }
      this.sql("DROP TABLE temp.ora__keys");
    });
    return null;
  }

  // Écrit les lignes (rows : requête de leurs rowid) d'un UPDATE dont les nouvelles valeurs ne
  // dépendent pas de la ligne en cours (update, SQLite), l'unicité contrôlée en fin d'instruction :
  // les colonnes de clé modifiées (changed) prennent d'abord une valeur provisoire, propre à la
  // ligne (un BLOB, qu'aucune clé ne peut valoir), sans les contrôles des déclencheurs (ORA__CONTROLES) ; puis les nouvelles valeurs,
  // contrôlées. Les deux écritures forment une seule instruction (déclencheur temporaire) : SQLite
  // y contrôle les clés étrangères à la fin, comme Oracle (ORA-02291, ORA-02292).
  keysAtEnd(table, changed, rows, explain, update) {
    const name = quote(table.name);
    const moved = [...new Set(this.uniqueKeys(table).flatMap((c) => c.cols))]
      .filter((k) => changed.includes(k));
    const provisional = moved.length ? `UPDATE ${name} SET ` +
      `${moved.map((k) => `${quote(find(table.cols, k).name)} = CAST('ora__' || rowid AS BLOB)`).join(", ")} WHERE rowid IN (${rows}); ` : "";
    this.sql("CREATE TEMP TABLE ora__go (x)");
    this.sql("CREATE TEMP TRIGGER ora__go AFTER INSERT ON ora__go BEGIN SELECT ORA__CONTROLES_SET(0); " +
      `${provisional}SELECT ORA__CONTROLES_SET(1); ${update}; END`);
    try {
      this.sql("INSERT INTO ora__go VALUES (1)");
    } catch (e) {
      if (!(e instanceof SessionError) || e.interrupted) throw e;
      fail(explain(e.message));
    } finally {
      this.controls = true;
      try {
        this.sql("DROP TABLE temp.ora__go");
      } catch {
        // l'annulation de l'instruction (atomic) la retire
      }
    }
  }

  // UPDATE vue AS a …, DELETE FROM vue AS a … : SQLite ne connaît pas l'alias d'une vue modifiée par
  // ses déclencheurs. L'alias est remplacé par le nom de la vue ; null sans alias, ou si la vue ou
  // l'alias est relu dans une sous-requête (le nom y changerait de sens).
  withoutViewAlias(sql, view) {
    const p = new Parser(sql);
    const as = p.t.findIndex((_, m) => p.isWord(m, "AS"));
    const k = as - 1;
    const same = (m, name) => ["id", "qid"].includes(p.t[m][0]) && unquote(p.t[m][1]).toUpperCase() === name.toUpperCase();
    if (k < 1 || k > 4 || !same(k, view) || !p.t[as + 1]) return null;
    const alias = unquote(p.t[as + 1][1]);
    const edits = [[p.t[as][2], p.t[as + 1][3], ""]];
    for (let m = as + 2; m < p.t.length; m++) {
      if (same(m, view) && !p.isOp(m - 1, ".")) return null;
      if (!same(m, alias) || p.isOp(m - 1, ".")) continue;
      if (!p.isOp(m + 1, ".")) {
        if (p.isWord(m - 1, "FROM", "JOIN", "AS") || ["id", "qid"].includes(p.t[m - 1][0])) return null;
        continue;
      }
      edits.push([p.t[m][2], p.t[m][3], p.t[k][1]]);
    }
    let out = sql;
    for (const [a, b, text] of edits.reverse()) out = out.slice(0, a) + text + out.slice(b);
    return out;
  }

  // UPDATE table SET colonne = DEFAULT : SQLite ne connaît pas ce mot ; la valeur par défaut
  // de la colonne, ou NULL, prend sa place.
  updateDefaults(sql, table) {
    const p = new Parser(sql);
    const set = p.t.findIndex((_, m) => p.isWord(m, "SET"));
    if (set < 0) return sql;
    const parts = p.splitTop(set + 1, this.clauseEnd(p, set + 1, p.t.length));
    const names = parts.filter(([a, b]) => b - a > 2 && !p.isOp(a, "("))
      .map(([a]) => unquote(p.t[p.isOp(a + 1, ".") ? a + 2 : a][1]).toUpperCase());
    if (new Set(names).size < names.length) fail(DUPLICATE_SET);
    if (!table) return sql;
    let out = sql;
    for (const [a, b] of parts.reverse()) {
      if (b - a < 3 || !p.isWord(b - 1, "DEFAULT") || !p.isOp(b - 2, "=")) continue;
      const value = find(table.cols, unquote(p.t[b - 3][1]))?.default ?? null;
      out = `${out.slice(0, p.t[b - 1][2])}${value === null ? "NULL" : `(${value})`}${out.slice(p.t[b - 1][3])}`;
    }
    return out;
  }

  // INSERT INTO vue (colonnes) VALUES (…) sur une vue simple : le déclencheur INSTEAD OF reçoit
  // NULL pour une colonne omise ; celles dont la colonne de base a une valeur par défaut sont
  // ajoutées avec cette valeur, comme Oracle l'applique. Texte réécrit, ou null.
  viewDefaults(sql, view) {
    if (!view?.base) return null;
    const p = new Parser(sql);
    let k = 2;
    if (p.isOp(k + 1, ".")) k += 2;
    k++;
    if (!p.isOp(k, "(")) return null;
    const close = p.matchParen(k, p.t.length);
    if (close === null) return null;
    const query = p.isWord(close + 1, "SELECT", "WITH");
    if (!query && (!p.isWord(close + 1, "VALUES") || !p.isOp(close + 2, "("))) return null;
    const end = query ? p.t.length : p.matchParen(close + 2, p.t.length);
    if (end === null) return null;
    const named = new Set(p.splitTop(k + 1, close).map(([a, b]) => unquote(p.t[b - 1][1]).toUpperCase()));
    // Colonnes de base relues dans le catalogue : la table a pu être recréée depuis la vue.
    const table = find(this.tables, view.baseTable);
    if (!table) return null;
    const added = view.cols.map((c, i) => [c, find(table.cols, view.base[i].key)])
      .filter(([c, b]) => !named.has(c.key) && b && b.default !== null);
    if (!added.length) return null;
    const at = (m) => p.t[m][2];
    const columns = sql.slice(0, at(close)) + added.map(([c]) => `, ${quote(c.name)}`).join("");
    if (query) {
      return `${columns}) SELECT ora__s.*${added.map(([, b]) => `, (${b.default})`).join("")} FROM (${p.text(close + 1, end)}) ora__s`;
    }
    return columns +
      sql.slice(at(close), at(end)) + added.map(([, b]) => `, (${b.default})`).join("") + sql.slice(at(end));
  }

  // LMD à travers une vue : DEFAULT refusé ; autre vue (readView), réécrite sur la
  // table visée. undefined : table, vue simple (déclencheurs) ou forme non lue (message d'explain).
  // force : vue simple, réécrite elle aussi (UPDATE refusé par l'unicité ligne à ligne des déclencheurs).
  viewDml(statement, sql, force = false) {
    const p = new Parser(sql);
    const t = p.t;
    const verb = t[0][1].toUpperCase();
    let k = p.isWord(1, "INTO", "FROM") ? 2 : 1;
    if (p.isOp(k + 1, ".")) k += 2;
    const view = t[k] && ["id", "qid"].includes(t[k][0]) ? find(this.views, unquote(t[k][1])) : null;
    if (!view) return undefined;
    try {
      this.sql(`SELECT * FROM ${quote(view.name)} LIMIT 0`);
    } catch (e) {
      if (!(e instanceof SessionError) || e.interrupted) throw e;
      return undefined;                            // vue invalide : ORA-04063, par explain
    }
    const word = (m) => m < t.length && t[m][0] === "id" && ["SET", "WHERE", "RETURNING", "VALUES", "SELECT", "WITH", "AS"].includes(t[m][1].toUpperCase());
    let at = k + 1, alias = t[k][1];
    if (at < t.length && ["id", "qid"].includes(t[at][0]) && !word(at)) alias = t[at++][1];
    const strict = () => {
      const schema = () => schemaOf(this.db);
      const error = checkOracle(statement, this.quoted, schema);
      if (error) fail(explainStrict(statement, error, schema));
    };
    const isDefault = ([a, b]) => b > a && p.isWord(b - 1, "DEFAULT") && (b === a + 1 || p.isOp(b - 2, "="));
    const values = t.findIndex((_, m) => m >= at && p.isWord(m, "VALUES"));
    const lists = verb === "UPDATE" ? [[at + 1, t.length]] : verb === "INSERT" && values >= 0 && p.isOp(values + 1, "(")
      ? [[values + 2, p.matchParen(values + 1, t.length) ?? t.length]] : [];
    if (lists.some(([a, b]) => p.splitTop(a, this.clauseEnd(p, a, b)).some(isDefault))) {
      strict();
      fail(NO_VIEW_DEFAULT);
    }
    const read = new Parser(view.text);
    const unknown = () => {                        // colonne inconnue du WHERE, d'un SET ou du SELECT : avant tout autre refus
      const exprs = sets.map(([, e]) => `, ${e}`).join("");
      try {
        this.sql(this.translate(selecting ? `SELECT 1 FROM (${bareQuery(p.text(at, t.length))}) ora__s FETCH FIRST 1 ROWS ONLY`
          : `SELECT 1${exprs} FROM ${quote(view.name)} ${alias} ${p.text(where, t.length)} FETCH FIRST 1 ROWS ONLY`));
      } catch (e) {
        if (!(e instanceof SessionError) || e.interrupted) throw e;
        const message = this.explain(scalarMessage(e.message, statement), statement, verb, view.name);
        if (message.startsWith("ORA-00904")) fail(message);
      }
    };
    const refuse = (message) => {
      strict();
      if (verb !== "INSERT" || selecting) unknown();
      fail(message);
    };
    let sets = [];                                 // [colonne de la vue, expression]
    let where = null;
    const source = verb !== "INSERT" ? null
      : p.isOp(at, "(") && !p.isWord(at + 1, "SELECT", "WITH") ? (p.matchParen(at, t.length) ?? at) + 1 : at;
    const selecting = source !== null && (p.isWord(source, "SELECT", "WITH") || p.isOp(source, "("));
    const main = read.isWord(0, "WITH") ? this.withQueries(read, new Map()) : 0;
    const shape = main !== null && read.isWord(main, "SELECT") ? read.selectAt(main) : null;
    const sorted = selecting && shape?.clauses.ORDER !== undefined && !view.locked;
    const noSelect = "ORA-01732: data manipulation operation not legal on this view - Oracle refuse INSERT … SELECT à travers une vue " +
      "ORDER BY (INSERT … VALUES y est permis) : insérez dans la table elle-même.";
    if (view.base && verb !== "INSERT") {
      // Vue DISTINCT d'une table : UPDATE et DELETE si leur WHERE nomme toute sa clé primaire.
      const names = this.distinctKeys(view);
      if (names && !this.keysNamed(p, k + 1, new Set([view.key, unquote(alias).toUpperCase()]), names)) {
        where = t.findIndex((_, m) => m > k && p.isWord(m, "WHERE"));
        if (where < 0) where = t.length;
        return refuse(distinctKeys(names));
      }
    }
    if (view.base) {
      if (sorted) return refuse(noSelect);
      // Les déclencheurs retrouvent la ligne par ses valeurs : sans la clé primaire dans la vue, une
      // ligne déjà modifiée pourrait passer pour une autre.
      const pk = find(this.tables, view.baseTable)?.cons.find((c) => c.type === "P");
      const base = view.base.map((c) => (c.key ?? c).toUpperCase());
      if (verb !== "UPDATE" || view.readOnly || (!force && pk?.cols.every((k) => base.includes(k)))) return undefined;
    }
    const internal = t.find(([kind, x]) => ["id", "qid"].includes(kind) && /^"?ora__/i.test(x));
    if (internal) fail(this.explain(`no such column: ${internal[1]}`, statement, verb, view.name));
    const index = (m) => {
      const i = view.cols.findIndex((c) => c.key === unquote(t[m][1]).toUpperCase());
      if (i < 0) fail(this.explain(`no such column: ${t[m][1]}`, statement, verb, view.name));
      return i;
    };
    const named = ([a, b]) => {                    // colonnes de « c », « v.c » ou « (c, d) »
      if (p.isOp(a, "(")) return p.splitTop(a + 1, b - 1).map((part) => index(part[1] - 1));
      return [index(b - 1)];
    };
    const ident = (name) => `"${name}"`;
    if (verb !== "INSERT" && t.some((_, m) => p.isWord(m, "RETURNING"))) {
      if (view.base || view.readOnly) return undefined;
      fail(`${NOT_SIMULATED}RETURNING à travers cette vue : modifiez la table qu'elle lit.`);
    }
    // Colonnes visées, et la suite de l'instruction : VALUES ou SELECT, SET, WHERE.
    let cols = view.cols.map((_, i) => i), end = null;
    if (verb === "INSERT") {
      if (p.isOp(at, "(") && !p.isWord(at + 1, "SELECT", "WITH")) {
        const close = p.matchParen(at, t.length);
        if (close === null || p.splitTop(at + 1, close).some(([a, b]) => b - a !== 1 && !(b - a === 3 && p.isOp(a + 1, ".")))) return undefined;
        cols = p.splitTop(at + 1, close).map(([, b]) => index(b - 1));
        at = close + 1;
      }
      end = p.isWord(at, "VALUES") && p.isOp(at + 1, "(") ? p.matchParen(at + 1, t.length) : null;
      if (end !== t.length - 1) end = null;
    } else {
      where = at;
      if (verb === "UPDATE") {
        if (!p.isWord(at, "SET")) return undefined;
        where = this.clauseEnd(p, at + 1, t.length);
        for (const [a, b] of p.splitTop(at + 1, where)) {
          let eq = a;
          for (let depth = 0; eq < b && !(depth === 0 && p.isOp(eq, "=")); eq++) depth += (p.isOp(eq, "(") ? 1 : 0) - (p.isOp(eq, ")") ? 1 : 0);
          if (eq === a || eq >= b - 1) return undefined;
          const into = named([a, eq]);
          const exprs = p.isOp(a, "(") ? this.rowItems(p, eq + 1, b, into.length) : [p.text(eq + 1, b)];
          if (!exprs) return undefined;
          into.forEach((col, i) => sets.push([col, exprs[i]]));
        }
      }
      cols = sets.map(([i]) => i);
      if (new Set(cols).size < cols.length) fail(DUPLICATE_SET);
      if (where < t.length) this.trailingClause(p, where, verb);
      if (where < t.length && !p.isWord(where, "WHERE")) return undefined;
    }
    if (verb === "INSERT") {
      strict();
      const count = end !== null ? p.splitTop(at + 2, end).length : selecting ? this.selected(p.text(at, t.length)) : null;
      if (count !== null && count !== cols.length) {
        fail(`${count < cols.length ? "ORA-00947: not enough values" : "ORA-00913: too many values"} - ${count} valeur(s) pour ` +
          `${cols.length} colonne(s) de la vue ${view.spelling ?? view.name} : ${cols.map((i) => view.cols[i].name).join(", ")}.`);
      }
      if (new Set(cols).size < cols.length) fail("ORA-00957: duplicate column name - une même colonne est nommée deux fois");
    }
    if (sorted) return refuse(noSelect);
    const join = this.readView(view.text, view.cols.map((c) => c.key));
    if (join?.offset) {
      return refuse(`${verb === "DELETE" ? "ORA-01752: cannot delete from view without exactly one key-preserved table"
        : "ORA-01733: virtual column not allowed here"} - une vue OFFSET ne se modifie pas : modifiez la table elle-même.`);
    }
    if (join?.closed) {
      return refuse(view.locked ? this.explain("because it is a view", statement, verb, view.name)
        : "ORA-01732: data manipulation operation not legal on this view - une vue avec un agrégat, une fonction " +
          "analytique, FETCH FIRST ou CONNECT BY ne se modifie pas : modifiez la table elle-même.");
    }
    if (!join || join.origins.length !== view.cols.length) {
      return refuse(`${NOT_SIMULATED}LMD à travers cette vue, qu'Oracle peut accepter : modifiez la table qu'elle lit.`);
    }
    if (join.distinct && verb !== "INSERT") {
      if (!join.distinctKeys.length) return refuse(distinctNested);
      const names = join.distinctKeys.map((i) => view.cols[i].key);
      if (!this.keysNamed(p, k + 1, new Set([view.key, unquote(alias).toUpperCase()]), names)) return refuse(distinctKeys(names));
    }
    if (view.readOnly) for (const leaf of join.tables) leaf.readOnly = true;
    const refusal = () => {
      const error = this.joinMessage(view, join, verb, cols, selecting);
      if (error) refuse(error);
    };
    if (verb === "INSERT") {
      refusal();
      const rank = join.origins[cols[0]][0];
      const { table } = join.tables[rank];
      const checks = [...join.tables[rank].checks];
      if (view.check) checks.push({ view, rows: join.rows, width: view.cols.length + rank, size: view.cols.length + join.tables.length });
      // Deux colonnes de la vue pour une même colonne de la table : Oracle garde la dernière nommée.
      const kept = cols.filter((i, n) => !cols.some((j, m) => m > n && join.origins[j][1] === join.origins[i][1]));
      let given = p.text(at, t.length);
      if (kept.length < cols.length) {
        const places = kept.map((i) => cols.indexOf(i));
        if (end !== null) {
          const values = p.splitTop(at + 2, end);
          given = `VALUES (${places.map((n) => p.text(...values[n])).join(", ")})`;
        } else {
          given = `WITH ora__s (${cols.map((_, n) => `ora__c${n}`).join(", ")}) AS (${bareQuery(given)}) SELECT ${places.map((n) => `ora__c${n}`).join(", ")} FROM ora__s`;
        }
      }
      const insert = `INSERT INTO ${ident(table.name)} (${kept.map((i) => ident(join.origins[i][1].name)).join(", ")}) ${given}`;
      if (!checks.length) return this.dml(insert);
      this.atomic(() => {
        const [[before]] = this.rows(`SELECT COALESCE(MAX(rowid), 0) FROM ${quote(table.name)}`);
        this.dml(insert);
        this.verifyChecks(checks, `SELECT rowid FROM ${quote(table.name)} WHERE rowid > ${before}`);
      });
      return null;
    }
    strict();
    refusal();
    // Deux colonnes de la vue pour une même colonne de la table : la dernière affectée.
    sets = sets.filter(([i], n) => !sets.some(([j], m) => m > n && join.origins[j][0] === join.origins[i][0] && join.origins[j][1] === join.origins[i][1]));
    const rank = verb === "DELETE" ? join.preserved.find((i) => join.tables[i].table) : join.origins[sets[0][0]][0];
    const { table } = join.tables[rank];
    const schema = schemaOf(this.db);
    schema[TYPES] = this.oracleTypes(schema);
    const run = (text) => {
      try {
        return this.sql(this.translate(text, null, schema));
      } catch (e) {
        if (!(e instanceof SessionError) || e.interrupted) throw e;
        const changed = new Parser(`UPDATE t SET ${sets.map(([i]) => `${join.origins[i][1].key} = 0`).join(", ")}`);
        return fail(this.explain(scalarMessage(e.message, statement), statement, verb, table.name, changed));
      }
    };
    // Lignes de la vue avec le rowid de leurs tables.
    const rows = `WITH ora__j (${view.cols.map((c) => ident(c.name)).join(", ")}, ${join.tables.map((_, i) => `ora__r${i}`).join(", ")}) AS (${join.rows}) `;
    // Constante : écrite telle quelle dans l'UPDATE de la table (conversions implicites d'Oracle).
    const constant = (e) => new Parser(e).t.every(([kind, x]) => !["id", "qid"].includes(kind) || x.toUpperCase() === "NULL");
    const computed = sets.filter(([, e]) => !constant(e));
    this.atomic(() => {
      const picked = [`ora__r${rank} AS ora__r`, ...computed.map(([, e], i) => `(${e}) AS ora__v${i}`)].join(", ");
      const picks = `${rows}SELECT ${picked} FROM ora__j ${alias} ${p.text(where, t.length)}`;
      let source;
      try {
        source = this.translate(picks, null, schema);
        this.sql(`CREATE TEMP TABLE ora__upd AS ${source}`);
        this.sql("CREATE INDEX temp.ora__upd_r ON ora__upd (ora__r)");
      } catch (e) {
        if (!(e instanceof SessionError) || e.interrupted) throw e;
        fail(this.explain(scalarMessage(e.message, statement), statement, verb, view.name));
      }
      if (verb === "DELETE") run(`DELETE FROM ${quote(table.name)} WHERE rowid IN (SELECT ora__r FROM ora__upd)`);
      else {
        const [, [[twice]]] = this.sql("SELECT COUNT(*) > COUNT(DISTINCT ora__r) FROM ora__upd");
        if (twice) {
          fail(`ORA-30926: The operation attempted to update the same row twice - une ligne de ${table.key} apparaît ` +
            "plusieurs fois parmi les lignes choisies de la vue : modifiez la table elle-même, ou précisez le WHERE.");
        }
        const assigned = sets.map(([i, e]) => {
          const at = computed.findIndex(([c]) => c === i);
          return `${quote(join.origins[i][1].name)} = ${at < 0 ? e
            : `(SELECT ora__v${at} FROM ora__upd WHERE ora__r = ${quote(table.name)}.rowid)`}`;
        });
        const update = `UPDATE ${quote(table.name)} SET ${assigned.join(", ")} WHERE rowid IN (SELECT ora__r FROM ora__upd)`;
        const checks = [...join.tables[rank].checks, ...(view.check ? [{ view, rows: join.rows, width: view.cols.length + rank, size: view.cols.length + join.tables.length }] : [])];
        try {
          run(update);
        } catch (e) {
          if (!unique(e)) throw e;
          if (checks.length) this.checksInOrder(table, checks, () => run(update), (message) => this.explain(message, statement, verb,
            table.name, new Parser(`UPDATE t SET ${sets.map(([i]) => `${join.origins[i][1].key} = 0`).join(", ")}`)), e.message);
          // Doublon passager (SET id = id + 1, échange) : unicité contrôlée en fin d'instruction.
          const keys = sets.map(([i]) => join.origins[i][1].key);
          this.keysAtEnd(table, keys, "SELECT ora__r FROM ora__upd", (message) => this.explain(message, statement, verb, table.name,
            new Parser(`UPDATE t SET ${keys.map((k) => `${k} = 0`).join(", ")}`)), this.translate(update, null, schema));
        }
        this.verifyChecks(checks, "SELECT ora__r FROM ora__upd");
      }
      this.sql("DROP TABLE temp.ora__upd");
    });
    this.revalidate(statement);
    return null;
  }

  // Colonnes de la vue (simple, DISTINCT) qui reprennent la clé primaire de sa table ; null si la
  // vue n'est pas DISTINCT.
  distinctKeys(view) {
    const p = new Parser(bareQuery(view.text));
    if (!p.isWord(0, "SELECT") || !p.isWord(1, "DISTINCT", "UNIQUE")) return null;
    const pk = find(this.tables, view.baseTable)?.cons.find((c) => c.type === "P");
    if (!pk) return null;
    const base = view.base.map((c) => (c.key ?? c).toUpperCase());
    return pk.cols.map((key) => view.cols[base.indexOf(key)]?.key).filter(Boolean);
  }

  // Le WHERE de l'instruction (cherché à partir de from) nomme-t-il toutes ces colonnes (names) de
  // la vue : sans préfixe hors sous-requête, ou préfixées par la vue ou son alias (labels) ?
  keysNamed(p, from, labels, names) {
    let where = -1;
    for (let m = from, depth = 0; m < p.t.length && where < 0; m++) {
      depth += (p.isOp(m, "(") ? 1 : 0) - (p.isOp(m, ")") ? 1 : 0);
      if (depth === 0 && p.isWord(m, "WHERE")) where = m;
    }
    if (where < 0) return false;
    const found = new Set();
    // Pour chaque parenthèse ouverte : sous-requête ? et noms qu'elle déclare (relation ou alias
    // écrits sans préfixe ni point), qui masquent ceux de l'instruction.
    const inner = [];
    const declared = (m) => {
      const names = new Set();
      for (let j = m + 1, depth = 0; j < p.t.length && depth >= 0; j++) {
        depth += (p.isOp(j, "(") ? 1 : 0) - (p.isOp(j, ")") ? 1 : 0);
        if (["id", "qid"].includes(p.t[j][0]) && !p.isOp(j + 1, ".") && !p.isOp(j - 1, ".")) {
          names.add(unquote(p.t[j][1]).toUpperCase());
        }
      }
      return names;
    };
    for (let m = where + 1; m < p.t.length; m++) {
      if (p.isOp(m, "(")) {
        const query = p.isWord(m + 1, "SELECT", "WITH");
        inner.push({ query, names: query ? declared(m) : new Set() });
        continue;
      }
      if (p.isOp(m, ")")) { inner.pop(); continue; }
      if (!["id", "qid"].includes(p.t[m][0])) continue;
      const name = unquote(p.t[m][1]).toUpperCase();
      if (!names.includes(name) || p.isOp(m + 1, ".") || p.isOp(m + 1, "(")) continue;
      if (m >= 2 && p.isOp(m - 1, ".")) {
        const label = unquote(p.t[m - 2][1]).toUpperCase();
        if (labels.has(label) && !inner.some((o) => o.names.has(label))) found.add(name);
      } else if (!inner.some((o) => o.query)) found.add(name);
    }
    return names.every((name) => found.has(name));
  }

  // Vues WITH CHECK OPTION traversées par un LMD (checks : { view, rows, width, size }, rows rendant size
  // colonnes, celle de rang width étant le rowid de la table) : chaque ligne écrite
  // (written : requête de leurs rowid) doit y rester visible.
  // UPDATE à travers une vue WITH CHECK OPTION refusé par SQLite pour un doublon (lignes : ora__upd ;
  // first : son message). Relevé sous Oracle 23ai, lignes dans l'ordre : une ligne dont la nouvelle
  // clé est celle qu'une ligne déjà traitée vient d'écrire : ORA-00001 aussitôt ; puis ses
  // contraintes de colonne (NOT NULL, CHECK…). En fin d'instruction : la condition des vues
  // (ORA-01402), puis les doublons envers les autres lignes (ORA-00001). L'UPDATE (write) est
  // rejoué sur des copies sans unicité, qui masquent la table et les vues qui la lisent : elles
  // donnent l'état final et les lignes qui sortiraient des vues. S'il y en a, les lignes sont
  // écrites une à une dans l'ordre (clés modifiées d'abord mises à une valeur provisoire), pour
  // trouver la première erreur ; sinon, rien : l'appelant contrôle l'unicité en fin d'instruction
  // (keysAtEnd), comme avant.
  checksInOrder(table, checks, write, explain, first) {
    const name = quote(table.name);
    const column = (k) => quote(find(table.cols, k).name);
    const cols = table.cols.map((c) => quote(c.name));
    const made = this.freeze({ table, views: this.viewsReading(table) });
    let lost;
    try {
      write();
      this.recompute(table, `temp.${name}`);
      this.sql(`CREATE TEMP TABLE ora__final AS SELECT rowid AS ora__r, ${cols.join(", ")} FROM temp.${name}` +
        " WHERE rowid IN (SELECT ora__r FROM ora__upd)");
      lost = this.checkViolations(checks, "SELECT ora__r FROM ora__upd", 1);
    } finally {
      this.thaw(made);
    }
    if (!lost.length) {
      this.sql("DROP TABLE temp.ora__final");
      return;
    }
    const keyed = this.uniqueKeys(table);
    const moved = [...new Set(keyed.flatMap((c) => c.cols))].map(column);
    const toggle = (on, action) => {
      this.controls = on;
      try {
        return action();
      } finally {
        this.controls = true;
      }
    };
    if (moved.length) {
      toggle(false, () => this.sql(`UPDATE ${name} SET ${moved.map((c) => `${c} = CAST('ora__' || rowid AS BLOB)`).join(", ")}` +
        " WHERE rowid IN (SELECT ora__r FROM ora__final)"));
    }
    // Doublon envers une ligne déjà traitée : mêmes valeurs non toutes NULL d'une clé.
    const twin = (r) => keyed.some((c) => this.rows(`SELECT 1 FROM ora__final a JOIN ora__final b ON b.ora__r = ${r}` +
      ` WHERE a.ora__r < ${r} AND (${c.cols.map((k) => `b.${column(k)} IS NOT NULL`).join(" OR ")})` +
      ` AND ${c.cols.map((k) => `a.${column(k)} IS b.${column(k)}`).join(" AND ")} LIMIT 1`).length > 0);
    for (const [r] of this.rows("SELECT ora__r FROM ora__final ORDER BY ora__r")) {
      const set = cols.map((c) => `${c} = (SELECT ${c} FROM ora__final WHERE ora__r = ${r})`).join(", ");
      const update = () => this.sql(`UPDATE ${name} SET ${set} WHERE rowid = ${r}`);
      const message = (e) => {
        if (!(e instanceof SessionError) || e.interrupted) throw e;
        return explain(e.message);
      };
      if (twin(r)) {
        // Message de l'erreur de SQLite pour cette ligne, sans les contrôles de colonne.
        try {
          toggle(false, update);
        } catch (e) {
          fail(message(e));
        }
        fail(first);
      }
      try {
        update();
      } catch (e) {
        const text = message(e);
        if (!text.startsWith("ORA-00001")) fail(text);
        // Doublon envers une autre ligne : vu en fin d'instruction, après la condition des vues.
      }
    }
    fail(lost[0].message);
  }

  verifyChecks(checks, written) {
    const [lost] = this.checkViolations(checks, written, 1);
    if (lost) fail(lost.message);
  }

  // Lignes écrites (written : requête de leurs rowid) qui sortiraient d'une vue WITH CHECK OPTION
  // (checks, dans l'ordre) : [{ rowid, message }] ; au plus limit lignes.
  checkViolations(checks, written, limit = Infinity) {
    const out = [];
    const seen = new Set();
    for (const { view, rows, width, size } of checks) {
      const schema = schemaOf(this.db);
      schema[TYPES] = this.oracleTypes(schema);
      const names = Array.from({ length: size }, (_, i) => `ora__c${i}`);
      const visible = this.translate(`WITH ora__v (${names.join(", ")}) AS (${rows}) SELECT ora__c${width} FROM ora__v`, null, schema);
      const message = "ORA-01402: view WITH CHECK OPTION where-clause violation - la ligne écrite " +
        `ne vérifierait pas la condition de la vue ${view.spelling ?? view.name} (WITH CHECK OPTION) : elle n'y serait plus visible.`;
      const found = this.rows(`WITH ora__n (ora__k) AS (${written}) SELECT ora__k FROM ora__n WHERE ora__k NOT IN (${visible})` +
        (Number.isFinite(limit) ? ` LIMIT ${limit}` : ""));
      for (const [rowid] of found) {
        if (seen.has(rowid)) continue;
        seen.add(rowid);
        out.push({ rowid, message });
      }
      if (out.length >= limit) return out.slice(0, limit);
    }
    return out;
  }

  // Nombre de colonnes de la requête d'un INSERT … SELECT ; null avec * ou une forme non lue.
  selected(text) {
    const p = new Parser(bareQuery(text));
    const main = p.isWord(0, "WITH") ? this.withQueries(p, new Map()) : 0;
    const sel = main !== null && p.isWord(main, "SELECT") ? p.selectAt(main) : null;
    return !sel || sel.items.some(([, b]) => p.isOp(b - 1, "*")) ? null : sel.items.length;
  }

  // Fin, dans [a, b[, des éléments d'un SET ou d'un VALUES : WHERE ou RETURNING de premier niveau.
  clauseEnd(p, a, b) {
    for (let m = a, depth = 0; m < b; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      else if (depth === 0 && p.isWord(m, "WHERE", "RETURNING")) return m;
    }
    return b;
  }

  // UPDATE … ORDER BY : Oracle 23ai l'admet, sans effet.
  withoutUpdateOrder(sql) {
    const p = new Parser(sql);
    if (!p.isWord(0, "UPDATE")) return sql;
    for (let m = 1, depth = 0; m < p.t.length; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      else if (depth === 0 && p.isWord(m, "ORDER") && p.isWord(m + 1, "BY") && m + 2 < p.t.length) return p.text(0, m);
    }
    return sql;
  }

  // Clause qu'un UPDATE ou un DELETE n'admet pas après son WHERE (à partir de where) : refus d'Oracle.
  trailingClause(p, where, verb) {
    for (let m = where, depth = 0; m < p.t.length; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      if (depth > 0) continue;
      const reserved = p.isWord(m, "GROUP", "HAVING", "ORDER", "UNION", "INTERSECT", "MINUS", "EXCEPT", "CONNECT", "START");
      // LIMIT et OFFSET peuvent nommer une colonne : une clause suit un opérande.
      const [kind, before] = p.t[m - 1];
      if (!reserved && !(p.isWord(m, "FETCH", "LIMIT", "OFFSET") && (["num", "str", "qid"].includes(kind) ||
          before === ")" || (kind === "id" && !KEYWORDS.has(before.toUpperCase()))))) continue;
      fail(`${reserved ? "ORA-03048: SQL reserved word" : "ORA-03049: SQL keyword"} '${p.t[m][1].toUpperCase()}' is not syntactically ` +
        `valid following '${p.before(m)}' - ${verb} s'arrête à son WHERE : pour choisir les lignes autrement, utilisez une sous-requête.`);
    }
  }

  // Valeurs d'un SET (c, d) = (x, y), ou (SELECT x, y FROM …) : une sous-requête par élément, null si la
  // forme n'est pas lue (opération ensembliste, DISTINCT, *, nombre d'éléments différent).
  rowItems(p, a, b, count) {
    if (!p.isOp(a, "(") || p.matchParen(a, b) !== b - 1 || p.isWord(a + 1, "WITH")) return null;
    if (!p.isWord(a + 1, "SELECT")) {
      const parts = p.splitTop(a + 1, b - 1);
      if (parts.length < count) fail("ORA-00947: not enough values - il faut une valeur par colonne de la liste.");
      if (parts.length > count) fail("ORA-00913: too many values - il faut une valeur par colonne de la liste.");
      return parts.map(([x, y]) => p.text(x, y));
    }
    if (        p.isWord(a + 2, "DISTINCT", "UNIQUE", "ALL") || this.setOperation(p.sub(a + 1, b - 1))) return null;
    const sel = p.selectAt(a + 1);
    if (!sel || sel.items.length !== count || sel.items.some(([, e]) => p.isOp(e - 1, "*"))) return null;
    return sel.items.map(([x, y]) => `(SELECT ${p.text(x, y)} ${p.text(sel.clauses.FROM, b - 1)})`);
  }

  // INSERT ALL | FIRST (plan de readDml) : la requête source est lue une fois, dans une table
  // temporaire, puis chaque INTO devient INSERT INTO … SELECT <VALUES> FROM la source, filtré
  // par sa condition (FIRST : première condition vraie ; ELSE : aucune). Tout ou rien.
  multiInsert(statement, { first, branches, source }) {
    const schema = () => schemaOf(this.db);
    const strict = checkOracle(statement, this.quoted, schema);
    if (strict) fail(explainStrict(statement, strict, schema));
    for (const { intos } of branches) {
      for (const { table } of intos) {
        const name = unquote(table.replace(/^.*\./, ""));
        if (this.isDictionary(name)) {
          fail("ORA-01031: insufficient privileges - le dictionnaire ne se modifie pas");
        }
        if (find(this.views, name)) {
          fail(`ORA-01702: a view is not appropriate here - INSERT ALL et INSERT FIRST n'écrivent que dans des tables : ${name} est une vue.`);
        }
        if (!find(this.tables, name)) fail(this.noTable(name));
      }
    }
    const conditions = branches.filter((b) => b.when !== null && b.when !== "ELSE").map((b) => b.when);
    const chosen = () => `CASE ${conditions.map((c, j) => `WHEN ${c} THEN ${first ? j + 1 : 1}`).join(" ")} ELSE 0 END`;
    const run = (sql, target) => {
      try {
        this.sql(sql);
      } catch (e) {
        if (!(e instanceof SessionError) || e.interrupted) throw e;
        fail(this.explain(scalarMessage(e.message, statement), statement, "INSERT", target));
      }
    };
    this.atomic(() => {
      const typed = schemaOf(this.db);
      typed[TYPES] = this.oracleTypes(typed);
      const rows = this.translate(source, null, typed);
      run(`CREATE TEMP TABLE ora__src AS ${rows}`, null);
      // Types des lignes lues, pour les conversions implicites des WHEN et des VALUES.
      const cols = this.db.exec("PRAGMA temp.table_info(ora__src)")[0].values.map((c) => c[1]);
      typed.ORA__SRC = cols;
      typed[TYPES].ORA__SRC = outputKinds(rows, typed, cols).map((kind) => (kind === "CHAR" ? "VARCHAR2" : kind));
      let index = 0;
      for (const { when, intos } of branches) {
        let where = "";
        if (when === "ELSE") where = ` WHERE ${chosen()} = 0`;
        else if (when !== null) where = first ? ` WHERE ${chosen()} = ${++index}` : ` WHERE ${when}`;
        for (const { table, columns, values } of intos) {
          const given = values === null ? "*" : this.multiDefaults(table, columns, values);
          const select = this.translate(`SELECT ${given} FROM ora__src${where}`, null, typed);
          run(`INSERT INTO ${table}${columns === null ? "" : ` (${columns})`} ${select}`, table);
        }
      }
      this.sql("DROP TABLE temp.ora__src");
    });
    this.revalidate(statement);
    return null;
  }

  // Plusieurs instructions SQLite pour une seule d'Oracle : tout ou rien, dans la transaction.
  atomic(work) {
    this.begin();
    this.sql("SAVEPOINT ora__multi");
    try {
      work();
    } catch (e) {
      if (this.inTransaction) {
        try {
          this.sql("ROLLBACK TO ora__multi");
          this.sql("RELEASE ora__multi");
          this.refreshViews();
        } catch {
          this.rollback();
        }
      }
      throw e;
    }
    this.sql("RELEASE ora__multi");
  }

  // VALUES d'un INTO d'INSERT ALL | FIRST, DEFAULT remplacé par la valeur par défaut de la colonne.
  // Oracle 23ai décale les valeurs qui suivent un DEFAULT donné à une colonne sans valeur par
  // défaut (NULL ou ORA-01722 selon les autres INTO) : non simulé.
  multiDefaults(table, columns, values) {
    const p = new Parser(values);
    const parts = p.splitTop(0, p.t.length);
    const isDefault = ([a, b]) => b === a + 1 && p.isWord(a, "DEFAULT");
    if (!parts.some(isDefault)) return values;
    const target = find(this.tables, unquote(table.replace(/^.*\./, "")));
    if (!target) fail(NO_VIEW_DEFAULT);
    const named = columns === null ? target.cols.map((c) => c.key) : columns.split(",").map((c) => unquote(c.trim()).toUpperCase());
    return parts.map((part, i) => {
      if (!isDefault(part)) return p.text(...part);
      const value = find(target.cols, named[i] ?? "")?.default ?? null;
      if (value === null && parts.slice(i + 1).some((x) => !isDefault(x))) {
        fail(`${NOT_SIMULATED}DEFAULT dans INSERT ALL ou FIRST pour une colonne sans valeur par défaut, suivi d'une ` +
          "autre valeur - Oracle 23ai y décale les valeurs suivantes : écrivez NULL, ou ne nommez pas la colonne.");
      }
      return value === null ? "NULL" : `(${value})`;
    }).join(", ");
  }

  // Message SQLite → erreur Oracle, avec une explication en français (error-explain.js pour
  // tout ce qui ne dépend pas du catalogue de la session). statement : instruction d'origine.
  explain(message, statement = null, verb = null, target = null, p = null) {
    if (/^(ORA|SP2|PLS)-/.test(message)) return message;
    // Appel direct (panneau des objets, LDD) : le message peut nommer l'enveloppe d'une vue.
    message = scalarMessage(message, statement ?? this.statement ?? "");
    let table = target ? find(this.tables, target) : null;
    let m = /^UNIQUE constraint failed: (.+)$/.exec(message);
    if (m) {
      const parts = m[1].split(",").map((x) => x.trim().split("."));
      const owner = find(this.tables, parts[0][0]);
      const cols = parts.map((x) => x[x.length - 1].toUpperCase());
      const keys = sortedKey(cols);
      // Clé primaire, UNIQUE ou index unique (CREATE UNIQUE INDEX), d'après ses colonnes.
      const constraint = (owner ? this.uniqueKeys(owner) : []).find((c) => sortedKey(c.cols) === keys);
      const what = constraint?.index === true ? "un index UNIQUE" : constraint?.type === "U" ? "une contrainte UNIQUE" : "une contrainte de clé primaire";
      return `ORA-00001: unique constraint${constraint ? ` (${constraint.name ?? constraint.key})` : ""} violated - ` +
        `une ligne de ${owner ? owner.name : parts[0][0].toUpperCase()} a déjà cette valeur de ` +
        `(${cols.map((k) => (owner ? find(owner.cols, k)?.name : null) ?? k).join(", ")}) : ${what} n'admet pas de doublon.`;
    }
    if (message.includes("FOREIGN KEY constraint failed")) {
      let parent = verb === "DELETE";
      // Vue simple : les clés sont celles de sa table, sous les noms de ses colonnes.
      const view = target && !table ? find(this.views, target) : null;
      const base = view?.baseTable ? find(this.tables, view.baseTable) : null;
      if (base) table = base;
      if (verb === "UPDATE" && table) {
        const referenced = this.referencing(table).flatMap(([, c]) => c.refcols);
        const real = (key) => (base ? view.base[view.cols.findIndex((c) => c.key === key)]?.key : null) ?? key;
        const list = p.t.slice(p.k).map(([kind, text]) => (kind === "qid" ? unquote(text) : text).toUpperCase()).map(real);
        const where = list.indexOf("WHERE");
        const set = where >= 0 ? list.slice(0, where) : list;
        // Une clé virtuelle change avec les colonnes qu'elle lit.
        const changed = [...set, ...set.flatMap((k) => this.readers(table, k).map((c) => c.key))];
        parent = referenced.some((k) => changed.includes(k));
      }
      if (parent) {
        const children = table ? this.referencing(table).map(([t, c]) => `${t.name} (${this.colNames(t, c.cols)})`) : [];
        return "ORA-02292: integrity constraint violated - child record found - " +
          (children.length ? `des lignes de ${[...new Set(children)].join(" ou de ")} référencent` : "des lignes référencent") +
          " encore cette ligne : supprimez-les ou modifiez-les d'abord (ou déclarez la clé étrangère ON DELETE CASCADE).";
      }
      const refName = (c) => find(this.tables, c.ref)?.name ?? c.ref;
      const keys = table ? table.cons.filter((c) => c.type === "R").map((c) => `${this.colNames(table, c.cols)} → ${refName(c)}`) : [];
      return "ORA-02291: integrity constraint violated - parent key not found - " +
        (keys.length === 1 ? `la valeur de la clé étrangère ${keys[0]} ne correspond à aucune ligne de ` +
          `${refName(table.cons.find((c) => c.type === "R"))}`
          : keys.length ? `l'une des clés étrangères (${keys.join(" ; ")}) désigne une ligne absente`
            : "la clé étrangère désigne une ligne absente") +
        " : insérez d'abord la ligne référencée.";
    }
    m = /has ([0-9]+) columns but ([0-9]+) values/.exec(message) ||
      /^([0-9]+) values for ([0-9]+) columns/.exec(message);
    if (m) {
      const [first, second] = [Number(m[1]), Number(m[2])];
      const [values, cols] = message.includes("values for") ? [first, second] : [second, first];
      const head = values > cols ? "ORA-00913: too many values" : "ORA-00947: not enough values";
      if (message.includes("values for")) {
        return `${head} - la liste de colonnes en nomme ${cols} et VALUES fournit ${values} valeur(s) : ` +
          "il en faut autant, dans le même ordre.";
      }
      const names = table ? table.cols.map((c) => c.key) : [];
      const what = `${head} - ${table ? table.key : "la table"} a ${cols} colonnes` +
        (names.length ? ` (${names.join(", ")})` : "") + ` et VALUES fournit ${values} valeur(s) : `;
      if (values > cols) return `${what}une valeur par colonne, pas davantage.`;
      return `${what}donnez une valeur par colonne, dans l'ordre, ou nommez les colonnes remplies, ` +
        `INSERT INTO ${table ? table.key : "T"} (${names.slice(0, values || 1).join(", ") || "…"}) VALUES (…).`;
    }
    if (message.includes("because it is a view")) {
      const view = target ? find(this.views, target) : null;
      // Motif d'Oracle quand il est connu (DISTINCT sans la clé primaire, opération ensembliste) ;
      // sinon, la page ne simule que la vue simple d'une table.
      const simulated = " La page ne simule la modification qu'à travers une vue SELECT colonnes FROM table " +
        "[WHERE …] (DISTINCT permis si la clé primaire est dans la liste) : modifiez la table elle-même.";
      if (view?.locked) {
        return "ORA-01732: data manipulation operation not legal on this view - une ligne de cette vue " +
          "(DISTINCT sans la clé primaire, ou UNION, INTERSECT, MINUS) ne désigne pas une ligne précise d'une table.";
      }
      if (verb === "INSERT" && view?.virtual) return `ORA-01733: virtual column not allowed here -${simulated}`;
      return `ORA-01732: data manipulation operation not legal on this view -${simulated}`;
    }
    const invalid = this.invalidView(message, statement ?? this.statement ?? "");
    if (invalid) return invalid;
    // "LIMIT" écrit par la page (quoteNames) : l'explication ne reproche pas de guillemets à l'étudiant.
    const text = statement ?? this.statement ?? null;
    const missing = /^no such column: (?:.*\.)?"?(\w+)"?(?: - should .*)?$/.exec(message)?.[1].toUpperCase();
    return explainError(text && this.quotedWords?.has(missing) ? withoutQuotes(text, this.quotedWords) : text,
      message, () => schemaOf(this.db));
  }

  // ── Vues invalides (ORA-04063) ─────────────────────────────────────────────
  // Une vue est invalide quand SQLite ne peut plus la compiler (table ou colonne disparue). Comme
  // Oracle : le LDD qui la casse la marque INVALID (invalid) ; toute instruction qui la lit est
  // refusée (ORA-04063, avant toute autre erreur), et cette lecture manquée fait passer ses
  // colonnes au type UNDEFINED dans le dictionnaire (undefined) ; seule une lecture réussie la
  // revalide, même si un LDD l'a réparée entre-temps ; un ROLLBACK ne défait pas ces changements.

  // Message de SQLite si la vue ne se compile plus, sinon null.
  compileError(view) {
    try {
      this.db.prepare(`SELECT * FROM ${quote(view.name)} LIMIT 0`).free();
      return null;
    } catch (e) {
      return String(e.message ?? e);
    }
  }

  // Relations lues par text (en majuscules) : identifiants (jetons id, qid) en place de table,
  // après FROM, JOIN, une virgule d'une liste FROM, INTO, UPDATE ou DELETE en tête d'instruction ;
  // jamais une chaîne, un commentaire, un alias, un CTE ou le FROM d'une fonction (EXTRACT(YEAR FROM d)).
  relationsRead(text) {
    const r = new Rewriter(text);
    const q = readQuery(r);
    const name = (k) => {
      const [kind, tok] = r.t[k];
      return (kind === "qid" ? tok.slice(1, -1).replace(/""/g, '"') : tok).toUpperCase();
    };
    const heads = new Set(q.statements.map((s) => s.start));
    const statementAt = (k) => q.statements.findIndex((s) => s.start <= k && k <= s.end);
    // Un CTE masque la vue homonyme, dans l'instruction qui le déclare seulement.
    const masked = new Set(q.ctes.map((c) => `${statementAt(c.name)}\x1f${name(c.name)}`));
    const found = new Set();
    for (let k = 1; k < r.t.length; k++) {
      const kind = r.t[k][0];
      if ((kind === "id" || kind === "qid") && !r.isOp(k + 1, ".") &&
        ((q.clauseAt(k) === "from" && (r.isWord(k - 1, "FROM", "JOIN") || r.isOp(k - 1, ","))) ||
         r.isWord(k - 1, "INTO", "UPDATE") || (r.isWord(k - 1, "DELETE") && heads.has(k - 1) && !r.isWord(k, "FROM"))) &&
        !masked.has(`${statementAt(k)}\x1f${name(k)}`)) {
        found.add(name(k));
      }
    }
    return found;
  }

  // Vues nommées par text, puis, de proche en proche, les vues qu'elles lisent.
  viewsRead(text) {
    const out = [];
    const visit = (where) => {
      const read = this.relationsRead(where);
      for (const v of this.views) {
        if (!out.includes(v) && read.has(v.name.toUpperCase())) { out.push(v); visit(v.text); }
      }
    };
    visit(text);
    return out;
  }

  // Lecture réussie de text : ses vues invalides redeviennent valides.
  revalidate(text) {
    const repaired = this.viewsRead(text).filter((v) => v.invalid || v.undefined);
    for (const v of repaired) v.invalid = v.undefined = false;
    if (repaired.length) this.refreshDictionary();
  }

  // ORA-04063 : l'instruction text lit une vue qui ne se compile plus (directement, ou par une
  // vue qu'elle lit) ; message : erreur de SQLite. Une table disparue nommée par l'instruction
  // elle-même reste ORA-00942. S'il y a plusieurs vues fautives, le message reste générique.
  invalidView(message, text) {
    const read = this.relationsRead(text);
    const m = /no such table: (?:main\.|temp\.)?(\S+)/.exec(message);
    if (m && read.has(m[1].replace(/^\[|\]$/g, "").toUpperCase())) return null;
    const broken = this.views.filter((v) => read.has(v.name.toUpperCase()) && this.compileError(v));
    if (!broken.length) return null;
    // Lecture manquée : Oracle a tenté de recompiler ces vues et celles qu'elles lisent.
    const failed = this.viewsRead(text).filter((v) => !v.undefined && this.compileError(v));
    for (const v of failed) v.invalid = v.undefined = true;
    if (failed.length) this.refreshDictionary();
    if (broken.length === 1) return `ORA-04063: view "${broken[0].name}" has errors - ${this.whyInvalid(broken[0])}`;
    return "ORA-04063: view has errors - " + (m
      ? `une vue lue par la requête lit ${m[1].toUpperCase()}, qui n'existe plus : recréez-la ou supprimez la vue (DROP VIEW).`
      : "des vues lues par la requête ne sont plus valides : réparez leurs tables, ou recréez-les (CREATE OR REPLACE VIEW).");
  }

  // Pourquoi la vue ne se compile plus, pour l'étudiant.
  whyInvalid(view) {
    const read = this.relationsRead(view.text);
    const inner = this.views.find((v) => v !== view && read.has(v.name.toUpperCase()) && this.compileError(v));
    if (inner) {
      return `elle lit la vue ${inner.name}, qui n'est plus valide : réparez ${inner.name}, ou supprimez ${view.name} (DROP VIEW).`;
    }
    const message = this.compileError(view) ?? "";
    let m = /no such table: (?:main\.|temp\.)?(\S+)/.exec(message);
    if (m) return `elle lit ${m[1].replace(/^\[|\]$/g, "").toUpperCase()}, qui n'existe plus : recréez-la ou supprimez ${view.name} (DROP VIEW).`;
    m = /no such column: (\S+)/.exec(message);
    if (m) {
      const col = m[1].split(".").pop().replace(/^\[|\]$/g, "").toUpperCase();
      return `elle lit la colonne ${col}, qui n'existe plus : rajoutez-la à sa table (ALTER TABLE … ADD), ` +
        "recréez la vue sans elle (CREATE OR REPLACE VIEW) ou supprimez-la (DROP VIEW).";
    }
    return "elle ne se compile plus : recréez-la (CREATE OR REPLACE VIEW) ou supprimez-la (DROP VIEW).";
  }

  // Tables puis vues, pour le panneau des bacs à sable : nom, colonnes, clés, nombre de lignes (null :
  // vue de plus de limit lignes, non comptée) et
  // au plus limit premières lignes ; error (message d'Oracle) pour une vue devenue invalide.
  objects(limit = 200) {
    const describe = (obj, kind) => {
      // Noms écrits comme à leur création (panneau du schéma), pas leur nom d'Oracle.
      const cols = obj.cols.map((c) => c.spelling ?? c.name ?? c.key);
      const keyed = (type) => {
        const keys = new Set((obj.cons ?? []).filter((c) => c.type === type).flatMap((c) => c.cols));
        return cols.filter((_, i) => keys.has(obj.cols[i].key));
      };
      const info = { name: obj.spelling ?? obj.name, kind, cols, primary: keyed("P"), foreign: keyed("R") };
      try {
        if (kind === "view") {
          // Une vue peut être sans fin (récursive) ou très longue, et COUNT(*) ne produit qu'une
          // ligne : il échapperait aux garde-fous d'execute.js. On lit au plus limit + 1 lignes ;
          // count vaut null quand il y en a davantage (total inconnu). LIMIT ne protège que les
          // vues qui ne trient ni n'agrègent : sous un ORDER BY, un GROUP BY ou un agrégat, SQLite
          // lit tout avant la première ligne, et une vue sans fin n'est arrêtée qu'avec
          // l'exécutant (interruptible.js), comme toute requête qui ne rend pas la main.
          const rows = this.rows(`SELECT * FROM ${quote(obj.name)} LIMIT ${Number(limit) + 1}`);
          return rows.length > limit ? { ...info, count: null, rows: rows.slice(0, limit) } : { ...info, count: rows.length, rows };
        }
        const count = Number(this.rows(`SELECT COUNT(*) FROM ${quote(obj.name)}`)[0][0]);
        const rows = this.rows(`SELECT * FROM ${quote(obj.name)} LIMIT ${Number(limit)}`);
        return { ...info, count, rows };
      } catch (e) {
        if (!(e instanceof SessionError)) throw e;
        // Le panneau n'est pas une lecture de l'étudiant : il ne touche pas au dictionnaire.
        const error = kind === "view" && this.compileError(obj)
          ? `ORA-04063: view "${obj.name}" has errors - ${this.whyInvalid(obj)}`
          : this.explain(e.message, `SELECT * FROM ${obj.name}`);
        return { ...info, count: 0, rows: [], error };
      }
    };
    return [...this.tables.map((t) => describe(t, "table")), ...this.views.map((v) => describe(v, "view"))];
  }

  // ORA-00942, avec le nom le plus proche parmi les tables et vues de la session.
  noTable(name) {
    return explainError(null, `no such table: ${name}`, () => schemaOf(this.db));
  }

  // ── LDD : validation implicite, atomicité ──────────────────────────────────

  // created : jetons de l'instruction (CREATE, ALTER), dont les noms entre guillemets sont
  // retenus si elle réussit.
  ddl(action, created = null) {
    this.commit();
    const saved = clone([this.tables, this.views, this.serial]);
    this.sql("PRAGMA foreign_keys = OFF");
    this.sql("BEGIN");
    try {
      action();
      for (const v of this.views) if (!v.invalid && this.compileError(v)) v.invalid = true;
      this.refreshDictionary();
      this.sql("COMMIT");
      // Seuls les noms créés (table, vue et leurs colonnes) : pas un alias ou un WITH du corps.
      // Un nom supprimé (DROP TABLE, DROP VIEW, DROP COLUMN, RENAME) n'est plus connu.
      const names = new Set([...this.tables, ...this.views].flatMap((o) => [o.name, ...o.cols.map((c) => c.name)]));
      for (const text of this.quoted) if (!names.has(text.slice(1, -1))) this.quoted.delete(text);
      for (const [kind, text] of created?.t ?? []) {
        const inner = text.slice(1, -1);
        if (kind === "qid" && text.startsWith('"') && inner !== inner.toUpperCase() && names.has(inner)) this.quoted.add(text);
      }
    } catch (e) {
      this.sql("ROLLBACK");
      [this.tables, this.views, this.serial] = saved;
      if (!(e instanceof SessionError)) throw e;
      fail(this.explain(e.message), e.interrupted);
    } finally {
      this.sql("PRAGMA foreign_keys = ON");
    }
    return null;
  }

  systemName() {
    this.serial++;
    return `SYS_C00${this.serial}`;
  }

  table(name) {
    return named(this.tables, name) ?? fail(this.noTable(name));
  }

  // Noms d'Oracle des colonnes (clés) d'une table, pour les messages.
  colNames(table, keys) {
    return keys.map((k) => find(table.cols, k)?.name ?? k).join(", ");
  }

  // Colonnes CHAR/NCHAR de chaque table et vue, par nom d'Oracle, pour les comparaisons complétées
  // par des blancs (rewriteBlankPadded). Pour une condition CHECK, seule sa table (objects).
  charColumns(objects = [...this.tables, ...this.views]) {
    return new Map(objects.map((obj) => [obj.name, new Map(obj.cols.map((c) => [c.name, ["CHAR", "NCHAR"].includes(c.type)]))]));
  }

  // Traduction d'un texte Oracle écrit par l'étudiant (CHECK, vue, CREATE TABLE … AS SELECT…),
  // valeurs CHAR comparées comme Oracle.
  // schema (avec ses TYPES) : conversions implicites des dates et des textes comparés à un nombre
  // aussi (rewriteDateOperands, rewriteMixedOperands), arguments et conditions typés (rewriteArguments).
  translate(sql, table = null, schema = null) {
    const oracle = translateOracle(expandJoinStars(sql, this.catalogColumns()), { views: viewNames(this.db, sql) });
    let translated = schema
      ? deferConversions(rewriteMixedOperands(rewriteDateOperands(oracle, schema), schema), schema) : oracle;
    if (schema) {
      const typed = rewriteArguments(translated, schema);
      if (typed.error && this.prepares(translated)) fail(typed.error);
      translated = typed.sql ?? translated;
    }
    return rewriteBlankPadded(translated, this.charColumns(table ? [table] : undefined));
  }

  // SQLite lit-il le texte (noms connus) ? Sinon, son erreur passe avant un refus de types, comme sous Oracle.
  prepares(sql) {
    try {
      this.db.prepare(sql).free();
      return true;
    } catch {
      return false;
    }
  }

  // Condition CHECK d'une table : un texte comparé à un nombre y est converti comme dans une requête.
  // Elle n'a pas de FROM : on lui prête celui de sa table, le temps de lire les types.
  translateCheck(cond, table) {
    const schema = { ORA__CHECK: table.cols.map((c) => c.name) };
    schema[TYPES] = { ORA__CHECK: table.cols.map((c) => c.type) };
    const select = "SELECT 1 FROM ORA__CHECK WHERE ";
    return rewriteMixedOperands(select + this.translate(cond, table), schema).slice(select.length);
  }

  // Noms des colonnes d'une table ou d'une vue, pour développer * dans les en-têtes (oracleHeaders).
  catalogColumns() {
    const fallback = sqliteColumns(this.db, { quoted: false });
    return (name) => {
      const obj = find(this.tables, String(name)) ?? find(this.views, String(name));
      return obj ? obj.cols.map((c) => c.name) : fallback(name);
    };
  }

  // Vue du dictionnaire (lecture seule), sauf un synonyme que masque un objet de l'étudiant.
  isDictionary(name) {
    const key = name.toUpperCase();
    return DICTIONARY_KEYS.includes(key) && !this.ownSynonym(key);
  }

  ownSynonym(key) {
    return SYNONYMS.includes(key) && Boolean(find(this.tables, key) || find(this.views, key));
  }

  checkFreeName(name) {
    const key = name.toUpperCase();
    if (key === "DUAL" || (DICTIONARY_KEYS.includes(key) && !SYNONYMS.includes(key)) || key.startsWith("ORA__") || key.startsWith("SQLITE_") ||
        named(this.tables, name) || named(this.views, name)) {
      fail("ORA-00955: name is already used by an existing object");
    }
    if (find(this.tables, name) || find(this.views, name)) fail(`${NOT_SIMULATED}${CASE_ONLY}`);
    // Synonyme masqué par l'objet créé : retiré tout de suite (dans la transaction du LDD), sinon
    // SQLite lirait encore la table temporaire en lisant le nouvel objet.
    const synonym = DICTIONARY.find(([n]) => n.toUpperCase() === key && SYNONYMS.includes(key));
    if (synonym) this.sql(`DROP TABLE IF EXISTS temp.${synonym[0]}`);
  }

  referencing(table, key = null) {
    return this.tables.flatMap((t) => t.cons
      .filter((c) => c.type === "R" && c.ref === table.key &&
        (key === null || sortedKey(c.refcols) === sortedKey(key.cols)))
      .map((c) => [t, c]));
  }

  // ── Colonnes et contraintes ────────────────────────────────────────────────

  // Corps d'une contrainte (de colonne si col est fourni, sinon de table).
  constraintBody(p, col, name) {
    const c = {
      key: name ? name.toUpperCase() : null, name: name ?? null, cols: [], cond: null, notnull: false,
      ref: null, refcols: [], action: null, deferrable: false, deferred: false,
    };
    const own = () => {
      if (col) return [col];
      c.names = p.names();
      return c.names.map((x) => x.toUpperCase());
    };
    if (col && p.accept("NOT", "NULL")) {
      Object.assign(c, { type: "C", cols: [col], notnull: true });
    } else if (p.accept("PRIMARY", "KEY")) {
      Object.assign(c, { type: "P", cols: own() });
    } else if (p.accept("UNIQUE")) {
      Object.assign(c, { type: "U", cols: own() });
    } else if (p.accept("CHECK")) {
      if (!p.atOp("(")) fail('ORA-03050: invalid identifier: "CHECK" is a reserved word - la condition s\'écrit entre parenthèses : CHECK (…)');
      const [a, b] = p.parenthesized();
      for (let m = a; m < b; m++) {
        if (p.isWord(m, "SELECT")) fail("ORA-02251: subquery not allowed here");
        if (p.isWord(m, "SYSDATE")) {
          fail("ORA-02436: date or system variable wrongly specified in CHECK constraint");
        }
      }
      if (a === b) fail("ORA-00936: missing expression");
      // Oracle n'admet pas table.colonne dans un CHECK (ORA-00904 "T"."A").
      for (let m = a; m + 2 < b; m++) {
        if (["id", "qid"].includes(p.t[m][0]) && p.isOp(m + 1, ".") && ["id", "qid"].includes(p.t[m + 2][0]) &&
            !(m > a && p.isOp(m - 1, "."))) {
          const part = (k) => (p.t[k][0] === "qid" ? p.t[k][1].slice(1, -1) : p.t[k][1].toUpperCase());
          if (col) fail("ORA-02438: Column check constraint cannot reference other columns");
          fail(`ORA-00904: "${part(m)}"."${part(m + 2)}": invalid identifier - dans un CHECK, la colonne s'écrit sans le nom de la table`);
        }
      }
      Object.assign(c, { type: "C", cond: p.text(a, b), shown: withoutQuotes(p.text(a, b), this.quotedWords ?? new Map()), column: col });
    } else if ((col && p.peek("REFERENCES")) || (!col && p.accept("FOREIGN", "KEY"))) {
      Object.assign(c, { type: "R", cols: own() });
      p.expect("REFERENCES");
      c.refName = p.objectName();
      c.ref = c.refName.toUpperCase();
      if (p.atOp("(")) {
        c.refNames = p.names();
        c.refcols = c.refNames.map((x) => x.toUpperCase());
      }
      if (p.accept("ON", "DELETE")) {
        if (p.accept("CASCADE")) c.action = "CASCADE";
        else if (p.accept("SET", "NULL")) c.action = "SET NULL";
        else fail("ORA-00905: missing keyword - CASCADE ou SET NULL attendu");
      }
    } else {
      fail("ORA-00904: invalid identifier - contrainte attendue");
    }
    for (;;) {
      if (p.accept("NOT", "DEFERRABLE")) c.deferrable = false;
      else if (p.accept("DEFERRABLE")) c.deferrable = true;
      else if (p.accept("INITIALLY", "DEFERRED")) c.deferrable = c.deferred = true;
      else if (p.accept("INITIALLY", "IMMEDIATE")) c.deferred = false;
      else if (!p.accept("ENABLE")) break;
    }
    // État de la contrainte (DISABLE, RELY, USING INDEX…) : valide sous Oracle, non simulé.
    if (!p.done() && p.t[p.k][0] === "id" && COLUMN_OPTIONS.has(p.t[p.k][1].toUpperCase())) {
      fail(`${NOT_SIMULATED}état de contrainte ${p.t[p.k][1].toUpperCase()}`);
    }
    if (c.deferrable && c.type !== "R") fail(`${NOT_SIMULATED}DEFERRABLE ailleurs que sur une clé étrangère`);
    return c;
  }

  // DEFAULT et contraintes qui suivent un nom de colonne et son type, dans l'ordre qu'impose
  // Oracle 23ai : DEFAULT avant les contraintes (sinon ORA-03076), une seule fois et pas après
  // NULL (ORA-03099) ; un identifiant inattendu (AUTO_INCREMENT, UNSIGNED…) donne ORA-03062,
  // un autre élément (mot clé, nombre) ORA-03099 ; COLLATE : ORA-43929 (MAX_STRING_SIZE=STANDARD).
  columnTail(p, col, constraints) {
    let nullable = null;
    let defaulted = false;
    let constrained = false;
    while (!p.done()) {
      if (p.accept("DEFAULT")) {
        if (col.virtual) fail("ORA-02254: DEFAULT <expression> not allowed here");
        if (constrained) fail("ORA-03076: unexpected item DEFAULT in a column definition or inline constraint");
        if (defaulted || nullable !== null) fail("ORA-03099: unexpected item DEFAULT in a column definition");
        defaulted = true;
        if (p.peek("ON", "NULL")) fail(`${NOT_SIMULATED}DEFAULT ON NULL : écrivez DEFAULT valeur NOT NULL`);
        const start = p.k;
        p.k = defaultEnd(p);
        if (start === p.k) fail("ORA-00936: missing expression");
        const text = p.text(start, p.k);
        col.default = text.toUpperCase() === "NULL" ? null : text;
      } else if (p.accept("NULL")) {
        nullable = true;
      } else if (p.peek("COLLATE")) {
        fail("ORA-43929: Collation cannot be specified if parameter MAX_STRING_SIZE=STANDARD");
      } else if (((p.peek("GENERATED", "ALWAYS", "AS") && p.isOp(p.k + 3, "(")) || (p.peek("AS") && p.isOp(p.k + 1, "("))) &&
          !constrained && !col.virtual) {
        // Colonne virtuelle : [GENERATED ALWAYS] AS (expression) [VIRTUAL], contrôlée par virtualColumns.
        if (defaulted) fail("ORA-03099: unexpected item AS in a column definition");
        p.accept("GENERATED", "ALWAYS");
        p.expect("AS");
        const [x, y] = p.parenthesized();
        if (x === y) fail("ORA-00936: missing expression");
        col.virtual = p.text(x, y);
        p.accept("VIRTUAL");
      } else if (p.peek("GENERATED") || p.peek("AS")) {
        fail(`${NOT_SIMULATED}colonne ${p.text(p.k, p.end).toUpperCase().includes("IDENTITY")
          ? "identité : déclarez une colonne ordinaire" : "virtuelle : écrivez nom [type] AS (expression)"}`);
      } else {
        const name = p.accept("CONSTRAINT") ? p.name() : null;
        if (!name) unexpectedInColumn(p);
        const c = this.constraintBody(p, col.key, name);
        if (c.notnull) nullable = false;
        constrained = true;
        constraints.push(c);
      }
    }
    return nullable;
  }

  // Colonnes sans type d'une liste de CREATE TABLE ou d'ALTER TABLE … ADD, lue de gauche à
  // droite comme Oracle : une erreur de syntaxe d'une colonne précédente (nom, ORA-00906…)
  // passe avant ORA-02263, qui passe avant un type inconnu (ORA-00902, laissé à element). Une colonne qu'Oracle admet sans type, en lui donnant celui de la colonne
  // référencée (clé étrangère) ou de son expression (virtuelle), est refusée explicitement.
  typedColumns(parts) {
    const kinds = parts.length ? parts[0].columnKinds(parts.map((q) => [q.k, q.end])) : [];
    let invalid = null;   // premier type inconnu (ORA-00902), signalé avant un type non simulé
    for (const [i, q] of parts.entries()) {
      if (kinds[i] === "constraint") continue;
      if (kinds[i] === "empty") break;
      const probe = q.sub(q.k, q.end);
      try {
        probe.name();
        if (kinds[i] === "typed") parseType(probe);
      } catch (e) {
        // Erreur de syntaxe : la première qu'Oracle signale (une colonne « inherited » qui
        // précède est valide sous Oracle) ; un type inconnu (ORA-00902) passe après ORA-02263.
        // Un type non simulé attend aussi : Oracle signalerait d'abord une erreur plus à droite.
        if (!(e instanceof SessionError) || !(e.message.startsWith("ORA-00902") ||
            e.message.startsWith(`${NOT_SIMULATED}type `))) throw e;
        if (e.message.startsWith("ORA-00902")) invalid ??= e;
      }
      if (kinds[i] === "untyped") {
        // a DEFAULT 0 NUMBER : Oracle lit le DEFAULT, puis bute sur le mot qui suit.
        if (q.isWord(q.k + 1, "DEFAULT")) {
          const tail = q.sub(q.k + 2, q.end);
          const end = defaultEnd(tail);
          if (end > tail.k && end < q.end && q.t[end][0] === "id" &&
              !DEFAULT_STOPS.includes(q.t[end][1].toUpperCase()) && !q.isWord(end, "NOT", "NULL")) {
            fail("ORA-03062: missing comma or right parenthesis - le type s'écrit juste après le nom de la colonne");
          }
        }
        fail(UNTYPED_COLUMN);
      }
    }
    if (invalid) throw invalid;
  }

  // Élément de CREATE TABLE ou de ALTER TABLE … ADD.
  element(p, cols, constraints) {
    if (p.done()) fail("ORA-00931: missing identifier - élément vide (virgule en trop ?)");
    if (p.accept("CONSTRAINT")) {
      const name = p.name();
      constraints.push(this.constraintBody(p, null, name));
    } else if (p.peek("PRIMARY") || p.peek("UNIQUE") || p.peek("CHECK") || p.peek("FOREIGN")) {
      constraints.push(this.constraintBody(p, null, null));
    } else {
      const name = p.name();
      const spelling = p.spelling;
      // Sans type (typedColumns l'a admis : clé étrangère) : celui de la colonne référencée,
      // fixé par inheritTypes une fois toute la liste lue.
      const untyped = p.done() || !["id"].includes(p.t[p.k][0]) || ["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK",
        "NOT", "NULL", "DEFAULT", "REFERENCES", "VISIBLE", "INVISIBLE", "AS", "GENERATED"].some((w) => p.peek(w));
      const col = { key: name.toUpperCase(), name, spelling, default: null,
        ...(untyped ? { type: null, size: null, precision: null, scale: null } : parseType(p)) };
      cols.push(col);
      this.columnTail(p, col, constraints);
    }
    p.finish();
  }

  // Colonnes sans type d'une clé étrangère : Oracle leur donne le type de la colonne
  // référencée (REFERENCES en ligne ou FOREIGN KEY (col) de la liste ; vérifié sous Oracle).
  inheritTypes(table, cols, constraints) {
    for (const col of cols.filter((c) => c.type === null && !c.virtual)) {
      const c = constraints.find((x) => x.type === "R" && x.cols.includes(col.key));
      if (!c) fail(UNTYPED_COLUMN);
      const refName = c.refName ?? c.ref;
      const own = refName === table.name;
      const parent = own ? null : this.table(refName);
      const pool = own ? [...table.cols, ...cols] : parent.cols;
      let refKey = c.refcols[c.cols.indexOf(col.key)];
      if (!refKey) {
        // Clé primaire de la même instruction, ou déjà sur la table (ALTER TABLE … ADD).
        const keys = own ? [...constraints, ...(table.cons ?? [])].find((x) => x.type === "P")?.cols ?? []
          : parent.cons.find((x) => x.type === "P")?.cols ?? [];
        refKey = keys[c.cols.indexOf(col.key)];
      }
      const ref = refKey ? pool.find((x) => x.key === refKey.toUpperCase()) : null;
      if (!ref || ref.type === null) {
        fail(own || !refKey ? "ORA-02268: referenced table does not have a primary key"
          : `ORA-00904: "${refKey.toUpperCase()}": invalid identifier`);
      }
      const { type, size, precision, scale, chars } = ref;
      Object.assign(col, { type, size, precision, scale, ...(chars ? { chars } : {}) });
    }
  }

  // Colonnes virtuelles ajoutées (col.virtual : texte de l'expression), contrôlées comme Oracle 23ai :
  // sous-requête (ORA-54016), fonction non déterministe (ORA-54002), agrégat (ORA-00934), colonne
  // inconnue (ORA-00904) ou virtuelle (ORA-54012), même expression qu'une autre colonne virtuelle
  // (ORA-54015 ; casse, espaces, parenthèses et ordre des opérandes de + ou * ignorés ; deux
  // expressions faites des mêmes éléments autrement : non simulé). Type : déclaré, ou celui de
  // l'expression (columnType, comme un CREATE TABLE … AS SELECT) ; texte plus long que la taille
  // déclarée : ORA-12899. table.cols contient déjà les colonnes ajoutées.
  virtualColumns(table, added) {
    const virtual = added.filter((c) => c.virtual);
    if (!virtual.length) return;
    // t.a : Oracle admet le nom de la table en préfixe ; il est retiré du texte gardé.
    for (const col of virtual) {
      const q = new Parser(col.virtual);
      let text = col.virtual;
      for (let k = q.t.length - 2; k >= 0; k--) {
        const [kind, word] = q.t[k];
        const name = kind === "qid" ? word.slice(1, -1) : kind === "id" ? word.toUpperCase() : null;
        if (name === table.name && q.isOp(k + 1, ".") && !q.isOp(k - 1, ".")) {
          text = text.slice(0, q.t[k][2]) + text.slice(q.t[k + 1][3]);
        }
      }
      col.virtual = text;
    }
    const keys = new Map();
    for (const col of table.cols.filter((c) => c.virtual)) {
      const q = new Parser(col.virtual);
      for (let k = 0; k < q.t.length; k++) {
        const [kind, text] = q.t[k];
        if (kind !== "id" && kind !== "qid") continue;
        const word = kind === "id" ? text.toUpperCase() : null;
        if (!virtual.includes(col)) continue;
        if (word === "SELECT" || word === "WITH") fail("ORA-54016: Invalid column expression was specified");
        if (word && IMPURE.has(word)) {
          fail("ORA-54002: only pure functions can be specified in a virtual column expression");
        }
        if (q.isOp(k + 1, "(")) {
          if (word && AGGREGATES.has(word)) fail("ORA-00934: group function is not allowed here");
          continue;
        }
        if (word && EXPRESSION_WORDS.has(word)) continue;
        // Nom d'Oracle : "Aa" tel quel, aa en majuscules (aa ne désigne pas "Aa").
        const key = kind === "qid" ? text.slice(1, -1) : word;
        if (q.isOp(k + 1, ".")) {
          // Colonne qualifiée par sa table (t.a), admise par Oracle ; le préfixe est retiré.
          if (key !== table.name) fail(`ORA-00904: ${kind === "qid" ? text : `"${key}"`}: invalid identifier`);
          continue;
        }
        const ref = table.cols.find((c) => c.name === key);
        if (!ref) fail(`ORA-00904: ${kind === "qid" ? text : `"${key}"`}: invalid identifier`);
        if (ref.virtual) fail("ORA-54012: virtual column is referenced in a column expression");
      }
      const [exact, loose] = expressionKeys(q);
      if (keys.has(exact)) fail("ORA-54015: Duplicate column expression was specified.");
      if ([...keys.values()].includes(loose)) {
        fail(`${NOT_SIMULATED}deux colonnes virtuelles faites des mêmes éléments (${col.virtual}) : ` +
          "Oracle refuse deux expressions équivalentes (ORA-54015)");
      }
      keys.set(exact, loose);
    }
    for (const col of virtual) {
      const listed = this.tables.includes(table);
      if (!listed) this.tables.push(table);
      let spec;
      try {
        const name = IDENT_RE.test(table.name) && table.name === table.name.toUpperCase() ? table.name : `"${table.name}"`;
        const q = new Parser(`SELECT ${col.virtual} FROM ${name}`);
        q.k = 0;
        const items = this.selectItems(q);
        spec = items ? this.columnType(q, items[0], items.sources) : null;
      } finally {
        if (!listed) remove(this.tables, table);
      }
      // Constante : Oracle donne à la colonne la longueur de sa valeur (AS (1) : 2 octets).
      if (!conditionColumns(table, col.virtual).length) {
        fail(`${NOT_SIMULATED}colonne virtuelle constante (${col.key}) : déclarez une colonne ordinaire avec DEFAULT`);
      }
      if (col.type === null) {
        if (!spec) fail(`${NOT_SIMULATED}type de la colonne virtuelle ${col.key} : déclarez-le (nom type AS (…))`);
        const { type, size, precision, scale, chars } = spec;
        Object.assign(col, { type, size, precision, scale, ...(chars ? { chars } : {}) });
      } else if (spec && col.size !== null && family(col) === "text" && family(spec) === "text" &&
          spec.size !== null && spec.size > col.size) {
        fail(`ORA-12899: value too large for column "${col.key}" (actual: ${spec.size}, maximum: ${col.size})`);
      }
    }
  }

  addColumns(table, cols) {
    for (const col of cols) {
      const same = find(table.cols, col.key);
      if (same && same.name !== col.name) fail(`${NOT_SIMULATED}${CASE_ONLY}`);
      if (same) {
        if (table.created) fail("ORA-01430: column being added already exists in table");
        fail("ORA-00957: duplicate column name");
      }
      table.cols.push(col);
    }
  }

  addConstraints(table, constraints) {
    // Clés d'abord : une clé étrangère peut viser une clé de la même instruction.
    const ordered = [...constraints.filter((x) => x.type !== "R"), ...constraints.filter((x) => x.type === "R")];
    for (const c of ordered) {
      if (c.key) {
        if ([...this.tables, table].some((t) => t.cons.some((x) => x.key === c.key))) {
          fail("ORA-02264: name already used by an existing constraint");
        }
      } else {
        c.key = this.systemName();
      }
      const cols = c.names ? c.names.map((n) => column(table, n)) : c.cols.map((k) => find(table.cols, k));
      if (new Set(c.cols).size !== c.cols.length) fail("ORA-00957: duplicate column name");
      if (c.notnull) {
        if (table.cons.some((x) => x.notnull && sortedKey(x.cols) === sortedKey(c.cols))) {
          fail("ORA-01442: column to be modified to NOT NULL is already NOT NULL");
        }
      } else if (c.type === "P" || c.type === "U") {
        if (c.type === "P" && table.cons.some((x) => x.type === "P")) {
          fail("ORA-02260: table can have only one primary key");
        }
        if (table.cons.some((x) => (x.type === "P" || x.type === "U") && sortedKey(x.cols) === sortedKey(c.cols))) {
          fail("ORA-02261: such unique or primary key already exists in the table");
        }
        // Index existant dont les premières colonnes sont celles de la clé : Oracle le reprend ;
        // sinon il crée un index du nom de la contrainte (ORA-00955 si un index a ce nom).
        const reused = (table.indexes ?? []).find((ix) => ix.cols.length >= c.cols.length &&
          sortedKey(ix.cols.slice(0, c.cols.length)) === sortedKey(c.cols));
        if (reused) c.index = reused.key;
        else this.checkIndexName(c.name ?? c.key);
      } else if (c.type === "R") {
        const refName = c.refName ?? c.ref;
        const parent = refName === table.name ? table : this.table(refName);
        const keys = parent.cons.filter((x) => x.type === "P" || x.type === "U");
        if (!c.refcols.length) {
          const primary = keys.find((x) => x.type === "P") ??
            fail("ORA-02268: referenced table does not have a primary key");
          c.refcols = [...primary.cols];
        }
        if (c.refcols.length !== c.cols.length) {
          fail("ORA-02256: number of referencing columns must match referenced columns");
        }
        const refs = c.refNames ? c.refNames.map((n) => column(parent, n)) : c.refcols.map((k) => column(parent, find(parent.cols, k)?.name ?? k));
        // Oracle compare les types avant de chercher la clé (ORA-02267 avant ORA-02270).
        if (cols.some((a, i) => family(a) !== family(refs[i]))) {
          fail("ORA-02267: column type incompatible with referenced column type");
        }
        if (!keys.some((x) => sortedKey(x.cols) === sortedKey(c.refcols))) {
          fail("ORA-02270: no matching unique or primary key for this column-list");
        }
      } else {
        c.cols = conditionColumns(table, c.cond);
        if (c.column && (otherNames(c.cond, c.column) || !(c.cols.length === 1 && c.cols[0] === c.column))) {
          fail("ORA-02438: column check constraint cannot reference other columns");
        }
      }
      table.cons.push(c);
    }
  }

  // ── Catalogue → SQLite ─────────────────────────────────────────────────────

  tableSql(table, name) {
    const items = table.cols.map((col) => {
      const affinity = family(col) === "number" ? "NUMERIC" : "TEXT";
      const value = col.default ? ` DEFAULT (${translateOracle(col.default)})` : "";
      return `${quote(col.spelling ?? col.name)} ${affinity}${value}`;
    });
    for (const c of table.cons) {
      const cols = c.cols.map(quote).join(", ");
      if (c.type === "P") items.push(`PRIMARY KEY (${cols})`);
      else if (c.type === "U") items.push(`UNIQUE (${cols})`);
      else if (c.type === "R") {
        let item = `FOREIGN KEY (${cols}) REFERENCES ${quote(c.ref)} (${c.refcols.map(quote).join(", ")})`;
        if (c.action) item += ` ON DELETE ${c.action}`;
        if (c.deferred) item += " DEFERRABLE INITIALLY DEFERRED";
        items.push(item);
      }
    }
    return `CREATE TABLE ${quote(name)} (${items.join(", ")})`;
  }

  triggerName(obj, event) {
    return quote(`ora__${obj.key}_${event}`);
  }

  // Contrôles d'une ligne, dans l'ordre d'Oracle : type, taille, NOT NULL et CHECK passent
  // avant l'unicité. Ils vont dans un déclencheur BEFORE (SQLite vérifie ses clés primaires et
  // UNIQUE avant un déclencheur AFTER), sur la valeur que la ligne aura (arrondie, complétée) ;
  // l'arrondi, le remplissage des CHAR et l'unicité de plusieurs colonnes restent en AFTER.
  tableTriggers(table) {
    const name = quote(table.name);
    // CHAR(n) (en octets) : complété jusqu'à n octets, comme Oracle ('é' remplit un CHAR(2)) ;
    // NCHAR et CHAR(n CHAR) : jusqu'à n caractères. [taille actuelle, longueur visée en caractères]
    const padding = (col, value) => (col.type === "CHAR" && !col.chars
      ? [`length(CAST(${value} AS BLOB))`, `length(${value}) + ${col.size} - length(CAST(${value} AS BLOB))`]
      : [`length(${value})`, `${col.size}`]);
    // Valeur stockée d'une colonne (value : son expression SQL, NEW.col par défaut) : NUMBER(p, s)
    // arrondi, CHAR complété par des espaces.
    const storedAs = (col, value) => {
      if (family(col) === "number" && col.type === "NUMBER" && col.scale !== null) {
        return `CASE WHEN typeof(${value}) IN ('integer', 'real') THEN ORA_ROUND(${value}, ${col.scale}) ELSE ${value} END`;
      }
      if (col.size !== null && (col.type === "CHAR" || col.type === "NCHAR")) {
        const [length, target] = padding(col, value);
        return `CASE WHEN ${length} < ${col.size} THEN ORA_RPAD(${value}, ${target}, ' ') ELSE ${value} END`;
      }
      return value;
    };
    // Colonne virtuelle : son expression, calculée sur les valeurs stockées de la nouvelle ligne
    // (contrôles BEFORE) ; les autres colonnes : NEW.col.
    const base = table.cols.filter((col) => !col.virtual);
    const newRow = `(SELECT ${base.map((col) => `${storedAs(col, `NEW.${quote(col.name)}`)} AS ${quote(col.name)}`).join(", ")}) AS ${name}`;
    const valueOf = (col) => (col.virtual
      ? `(SELECT ${this.translate(col.virtual, table)} FROM ${newRow})`
      : `NEW.${quote(col.name)}`);
    const stored = (col) => storedAs(col, valueOf(col));
    // Aliasée du nom de la table : un CHECK peut écrire t.col.
    const row = `(SELECT ${table.cols.map((col) => `${stored(col)} AS ${quote(col.name)}`).join(", ")}) AS ${name}`;
    for (const event of ["INSERT", "UPDATE"]) {
      const trigger = this.triggerName(table, event);
      const checker = this.triggerName(table, `${event}_CONTROLES`);
      const self = "rowid = NEW.rowid";
      const early = [];
      const body = [];
      // Type et taille d'une colonne virtuelle : contrôlés après NOT NULL et CHECK (relevé sous Oracle).
      const late = [];
      for (const col of table.cols) {
        const c = quote(col.name);
        const kind = col.type;
        const value = valueOf(col);
        const checks = col.virtual ? late : early;
        if (family(col) === "number") {
          checks.push(`${raise(`ORA-01722: invalid number - la colonne ${col.key} est numérique : ` +
            "la valeur doit être un nombre, pas un texte")} WHERE typeof(${value}) = 'text'`);
          if (kind === "NUMBER" && col.scale !== null && !col.virtual) {
            const rounded = `ORA_ROUND(${c}, ${col.scale})`;
            body.push(`UPDATE ${name} SET ${c} = ${rounded} WHERE ${self} AND ${c} <> ${rounded}`);
          }
          if (kind === "NUMBER" && col.precision !== null) {
            const message = raise("ORA-01438: value larger than specified precision allowed for this column - " +
              `la colonne ${col.key} est ${kind}(${col.precision}${col.scale ? `, ${col.scale}` : ""}) : ` +
              `au plus ${col.precision - col.scale} chiffre(s) avant la virgule`);
            checks.push(`${message} WHERE abs(${stored(col)}) >= 1e${col.precision - col.scale}`);
          }
        } else if (family(col) === "date") {
          checks.push(`${raise(`ORA-01861: literal does not match format string - la colonne ${col.key} est ` +
            "de type DATE : écrivez TO_DATE('texte', 'format') ou DATE 'AAAA-MM-JJ'")} WHERE ${value} IS NOT NULL AND NOT` +
            ` (${value} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*')`);
        } else if (col.size !== null) {
          const length = kind.startsWith("N") || col.chars ? `length(${value})` : `length(CAST(${value} AS BLOB))`;
          const message = raise(`ORA-12899: value too large for column "${table.key}"."${col.key}"` +
            ` (maximum: ${col.size})`);
          checks.push(`${message} WHERE ${length} > ${col.size}`);
          if ((kind === "CHAR" || kind === "NCHAR") && !col.virtual) {
            const [now, target] = padding(col, c);
            body.push(`UPDATE ${name} SET ${c} = ORA_RPAD(${c}, ${target}, ' ')` +
              ` WHERE ${self} AND ${now} < ${col.size}`);
          }
        }
      }
      const checks = early;
      const required = [];
      for (const c of table.cons) {
        if (c.type === "P" || c.notnull) for (const k of c.cols) if (!required.includes(k)) required.push(k);
      }
      for (const key of required) {
        const where = `("${table.key}"."${key}")`;
        const message = event === "INSERT"
          ? `ORA-01400: cannot insert NULL into ${where} - la colonne ${key} est obligatoire ` +
            "(NOT NULL ou clé primaire) : donnez-lui une valeur, ou nommez les colonnes de l'INSERT"
          : `ORA-01407: cannot update ${where} to NULL - la colonne ${key} est obligatoire ` +
            "(NOT NULL ou clé primaire)";
        checks.push(`${raise(message)} WHERE ${valueOf(find(table.cols, key))} IS NULL`);
      }
      for (const c of table.cons) {
        if (c.type === "C" && !c.notnull) {
          checks.push(`${raise(`ORA-02290: check constraint (${c.name ?? c.key}) violated - la ligne ne vérifie ` +
            `pas la condition CHECK (${c.shown ?? c.cond})`)} WHERE EXISTS` +
            ` (SELECT 1 FROM ${row} WHERE NOT (${this.translateCheck(c.cond, table)}))`);
        }
      }
      for (const c of this.uniqueKeys(table)) {
        if (c.type === "U" && c.cols.length > 1) {
          // Oracle : (A, NULL) deux fois viole l'unicité ; SQLite l'accepte.
          const same = c.cols.map((k) => `${quote(k)} IS ${valueOf(find(table.cols, k))}`).join(" AND ");
          const some = c.cols.map((k) => `${valueOf(find(table.cols, k))} IS NOT NULL`).join(" OR ");
          body.push(`${raise(`ORA-00001: unique constraint (${c.name ?? c.key}) violated - une ligne de ${table.name} ` +
            `a déjà ces valeurs de (${c.cols.map((k) => find(table.cols, k)?.name ?? k).join(", ")}) : ${c.index === true ? "un index" : "une contrainte"} UNIQUE n'admet pas de doublon`)} WHERE (${some}) AND EXISTS` +
            ` (SELECT 1 FROM ${name} WHERE rowid <> NEW.rowid AND ${same})`);
        }
      }
      checks.push(...late);
      // Valeur des colonnes virtuelles, recalculée sur la ligne écrite (arrondie, complétée).
      const virtual = table.cols.filter((col) => col.virtual);
      if (virtual.length) {
        body.push(`UPDATE ${name} SET ${virtual.map((col) => `${quote(col.name)} = ` +
          `${storedAs(col, `(${this.translate(col.virtual, table)})`)}`).join(", ")} WHERE ${self}`);
      }
      this.sql(`DROP TRIGGER IF EXISTS ${checker}`);
      if (checks.length) this.sql(`CREATE TRIGGER ${checker} BEFORE ${event} ON ${name} WHEN ORA__CONTROLES() BEGIN ${checks.join("; ")}; END`);
      this.sql(`DROP TRIGGER IF EXISTS ${trigger}`);
      if (body.length) this.sql(`CREATE TRIGGER ${trigger} AFTER ${event} ON ${name} WHEN ORA__CONTROLES() BEGIN ${body.join("; ")}; END`);
    }
  }

  exists(table, where) {
    return this.rows(`SELECT 1 FROM ${quote(table.name)} WHERE ${where} LIMIT 1`).length > 0;
  }

  duplicates(table, c) {
    const cols = c.cols.map(quote).join(", ");
    const some = c.cols.map((k) => `${quote(k)} IS NOT NULL`).join(" OR ");
    return this.rows(`SELECT 1 FROM ${quote(table.name)} WHERE ${some}` +
      ` GROUP BY ${cols} HAVING COUNT(*) > 1 LIMIT 1`).length > 0;
  }

  // Recrée la table d'après le catalogue ; valide les contraintes ajoutées sur les données.
  rebuild(table, before, added) {
    for (const c of added) {
      // Avant recréation : contrôles qui, sinon, échoueraient à la copie des données.
      if ((c.type === "P" || c.type === "U") && c.cols.every((k) => find(before.cols, k)) &&
          this.duplicates(before, c)) {
        fail(c.type === "P" ? "ORA-02437: cannot validate primary key - duplicates"
          : "ORA-02299: cannot validate - duplicate keys found");
      }
    }
    const kept = before.cols.filter((x) => find(table.cols, x.key));
    const name = quote(table.name);
    const temp = quote("ora__new");
    this.sql(this.tableSql(table, "ora__new"));
    if (kept.length) {
      const cols = kept.map((x) => quote(x.name)).join(", ");
      this.sql(`INSERT INTO ${temp} (${cols}) SELECT ${cols} FROM ${name} ORDER BY rowid`);
    }
    this.sql(`DROP TABLE ${name}`);
    this.sql(`ALTER TABLE ${temp} RENAME TO ${quote(table.spelling ?? table.name)}`);
    for (const ix of table.indexes ?? []) this.sql(this.indexSql(table, ix));
    for (const c of added) {
      if (c.notnull || c.type === "P") {
        for (const key of c.cols) {
          // Colonne virtuelle ajoutée : calculée après (alterTable), contrôlée par les déclencheurs.
          if (find(table.cols, key)?.virtual && !find(before.cols, key)) continue;
          if (this.exists(table, `${quote(key)} IS NULL`)) {
            if (!find(before.cols, key)) fail("ORA-01758: table must be empty to add mandatory (NOT NULL) column");
            fail(c.type === "P" ? "ORA-01449: column contains NULL values; cannot alter to NOT NULL"
              : "ORA-02296: cannot enable - null values found");
          }
        }
      } else if (c.type === "C") {
        if (this.exists(table, `NOT (${this.translateCheck(c.cond, table)})`)) {
          fail(`ORA-02293: cannot validate (${c.name ?? c.key}) - check constraint violated`);
        }
      } else if (c.type === "R") {
        if (this.rows(`PRAGMA foreign_key_check(${name})`).length) {
          fail(`ORA-02298: cannot validate (${c.key}) - parent keys not found`);
        }
      }
    }
    this.tableTriggers(table);
  }

  // ── Instructions LDD ───────────────────────────────────────────────────────

  createTable(p) {
    const ifMissing = p.accept("IF", "NOT", "EXISTS");
    const name = p.objectName("user");
    const spelling = p.spelling;
    if (ifMissing && named(this.tables, name)) return;
    this.checkFreeName(name);
    const list = p.atOp("(") ? p.parenthesized() : null;
    tableClauses(p, true);
    if (p.accept("AS")) return this.createTableAs(p, name, list, spelling);
    if (!list) p.parenthesized();
    const [a, b] = list;
    const cols = [];
    const constraints = [];
    this.typedColumns(p.splitTop(a, b).map(([x, y]) => p.sub(x, y)));
    for (const [x, y] of p.splitTop(a, b)) this.element(p.sub(x, y), cols, constraints);
    if (!cols.length) fail("ORA-00904: invalid identifier - aucune colonne");
    const table = { key: name.toUpperCase(), name, spelling, cols: [], cons: [], created: false };
    this.inheritTypes(table, cols, constraints);
    this.addColumns(table, cols);
    if (cols.every((c) => c.virtual)) fail("ORA-54037: table must have at least 1 column that is not virtual");
    this.virtualColumns(table, cols);
    this.addConstraints(table, constraints);
    table.created = true;
    this.tables.push(table);
    this.sql(this.tableSql(table, spelling));
    for (const c of table.cons) {
      // colonne ou fonction inconnue : erreur dès le LDD
      if (c.type === "C" && !c.notnull) this.exists(table, `NOT (${this.translateCheck(c.cond, table)})`);
    }
    this.tableTriggers(table);
  }

  // CREATE TABLE t [(colonnes [contraintes])] [clauses] AS requête : chaque colonne prend le
  // type que lui donne Oracle (vérifié sous Oracle 23ai, voir columnType) ; un NOT NULL d'une
  // colonne recopiée telle quelle est recopié aussi. Un type qu'on ne sait pas déduire comme
  // Oracle (SUBSTR, TO_CHAR, UNION…) : non simulé plutôt qu'un type faux.
  createTableAs(p, name, list, spelling = name) {
    const start = p.k;
    let [a, b] = [start, p.end];
    if (a >= b) fail("ORA-00928: missing SELECT keyword");
    while (p.isOp(a, "(") && p.matchParen(a, b) === b - 1) { a++; b--; }
    const query = p.text(start, p.end);
    const elements = list ? p.splitTop(...list).map(([x, y]) => p.sub(x, y)) : [];
    const kinds = elements.length ? elements[0].columnKinds(elements.map((q) => [q.k, q.end])) : [];
    if (kinds.includes("empty")) fail("ORA-00931: missing identifier");
    if (kinds.includes("typed")) fail("ORA-01773: may not specify column datatypes in this CREATE TABLE");
    const r = this.asOracle(query, () => query, (message) => this.explain(message, query));
    const q = p.sub(a, b);
    const items = this.selectItems(q);
    const named = elements.filter((_, i) => kinds[i] !== "constraint");
    if (named.length && named.length !== r.cols.length) fail("ORA-01730: invalid number of column names specified");
    // Doublon dans une table dérivée : Oracle répond autre chose (ORA-00918), type non simulé ci-dessous.
    const derived = q.selectAt(q.k)?.from.some((rel) => rel.open !== null && p.isWord(rel.open + 1, "SELECT", "WITH"));
    if (!items && !named.length && !derived && new Set(r.cols).size < r.cols.length) fail("ORA-00957: duplicate column name");
    const cols = [];
    const constraints = [];
    const notNull = [];
    for (let i = 0; i < r.cols.length; i++) {
      const item = items?.[i] ?? null;
      let colName;
      let spelling = null;
      if (named.length) {
        colName = named[i].name();
        spelling = named[i].spelling;
      } else if (item?.alias) {
        // Alias entre guillemets ("Nom", "a b") : nom d'Oracle tel quel, écrit ainsi pour SQLite.
        colName = item.alias;
        if (item.alias !== item.alias.toUpperCase() || !IDENT_RE.test(item.alias)) spelling = item.alias;
      } else if (item?.column) {
        colName = item.column.name;
        spelling = item.column.spelling ?? null;
      } else if (item?.name) {
        colName = r.cols[i];   // colonne que la session ne sait pas lire : non simulé ci-dessous
      } else if (item) {
        fail("ORA-00998: must name this expression with a column alias");
      } else {
        colName = r.cols[i];
      }
      const key = colName.toUpperCase();
      const twin = cols.find((c) => c.key === key);
      // "e f" et "E F" : deux colonnes sous Oracle, une seule pour SQLite.
      if (twin) fail(twin.name === colName ? "ORA-00957: duplicate column name" : `${NOT_SIMULATED}${CASE_ONLY}`);
      const spec = item ? this.columnType(q, item, items.sources) : null;
      if (!spec) {
        fail(`${NOT_SIMULATED}CREATE TABLE … AS SELECT : type de la colonne ${key} (déclarez la table, ` +
          "puis faites INSERT INTO … SELECT)");
      }
      if (spec.size === 0) fail("ORA-01723: zero-length columns are not allowed");
      const { notNull: required, ...type } = spec;
      const col = { key, name: colName, ...(spelling ? { spelling } : {}), default: null, ...type };
      cols.push(col);
      if (required) notNull.push(key);
      if (named.length) this.columnTail(named[i], col, constraints);
    }
    for (const [i, e] of elements.entries()) if (kinds[i] === "constraint") this.element(e, [], constraints);
    for (const key of notNull) {
      if (!constraints.some((c) => c.notnull && c.cols[0] === key)) {
        constraints.unshift({ key: null, type: "C", cols: [key], cond: null, notnull: true, ref: null,
          refcols: [], action: null, deferrable: false, deferred: false });
      }
    }
    const table = { key: name.toUpperCase(), name, spelling, cols: [], cons: [], created: false };
    this.addColumns(table, cols);
    this.addConstraints(table, constraints);
    table.created = true;
    this.tables.push(table);
    this.sql(this.tableSql(table, spelling));
    this.tableTriggers(table);
    // Conversions implicites des dates (oracle-types.js), comme une requête de la session.
    const schema = schemaOf(this.db);
    schema[TYPES] = this.oracleTypes(schema);
    this.sql(`INSERT INTO ${quote(name)} SELECT * FROM (${this.translate(query, null, schema)})`);
  }

  // Éléments de la liste d'un SELECT simple (sans opérateur ensembliste) : { start, end, alias,
  // origin, column } ; origin : [table, colonne, côté complété] quand l'élément n'est qu'une
  // colonne d'une table ou d'une vue du FROM ; côté complété : la table est du côté que complète
  // une jointure externe (ses NOT NULL ne passent pas, relevé sous Oracle). null (non simulé)
  // pour une requête composée (UNION…), un FROM avec une table dérivée, une table hors de la
  // session (dictionnaire) ou une jointure USING ou NATURAL que joinStarColumns ne lit pas ;
  // sources.joined : colonnes de * de cette jointure, dont les colonnes communes (joinedAt).
  selectItems(p) {
    const select = p.k;
    if (!p.isWord(select, "SELECT")) return null;
    for (let m = select, depth = 0; m < p.end; m++) {
      depth += (p.isOp(m, "(") ? 1 : 0) - (p.isOp(m, ")") ? 1 : 0);
      if (depth === 0 && p.isWord(m, "UNION", "INTERSECT", "MINUS", "EXCEPT")) return null;
    }
    const query = p.selectAt(select);
    let first = select + 1;
    if (p.isWord(first, "DISTINCT", "ALL", "UNIQUE")) first++;
    const region = query.region("FROM");
    if (!region) return null;
    let joined = null;
    for (let m = region[0], depth = 0; m < region[1]; m++) {
      depth += (p.isOp(m, "(") ? 1 : 0) - (p.isOp(m, ")") ? 1 : 0);
      if (depth === 0 && p.isWord(m, "USING", "NATURAL")) {
        joined = joinStarColumns(p.text(select, p.end), this.catalogColumns());
        if (!joined) return null;
        break;
      }
    }
    const sources = [];   // [nom dans la requête, table, côté complété], dans l'ordre du FROM
    for (const rel of query.from) {
      if (rel.table === null || rel.schema !== null) return null;
      const name = unquote(p.t[rel.table][1]);
      const table = find(this.tables, name) ?? find(this.views, name) ?? (name.toUpperCase() === "DUAL" ? DUAL : null);
      if (!table) return null;
      // Mot de jointure devant la relation : LEFT / RIGHT / FULL [OUTER] JOIN.
      let w = rel.start - 1;
      if (p.isWord(w, "JOIN")) {
        w--;
        if (p.isWord(w, "OUTER")) w--;
        // a, b RIGHT JOIN c : Oracle lit a, (b RIGHT JOIN c), SQLite (a, b) RIGHT JOIN c ; non simulé.
        if (p.isWord(w, "RIGHT", "FULL") && query.from.some((x) => x.start < rel.start && p.isOp(x.start - 1, ","))) return null;
        if (p.isWord(w, "RIGHT", "FULL")) for (const s of sources) s[2] = true;
      }
      const outer = p.isWord(rel.start - 1, "JOIN") && (p.isWord(rel.start - 2, "LEFT", "FULL") ||
        (p.isWord(rel.start - 2, "OUTER") && p.isWord(rel.start - 3, "LEFT", "FULL")));
      const alias = rel.alias === null ? table.key : unquote(p.t[rel.alias][1]).toUpperCase();
      sources.push([alias, table, outer]);
    }
    sources.joined = joined;
    const items = [];
    const expand = (list) => {
      for (const s of list) {
        for (const col of s[1].cols) items.push({ origin: [s[1], col, s[2]], column: col, alias: null });
      }
    };
    for (const [x, y] of p.splitTop(first, query.first)) {
      if (y - x === 1 && p.isOp(x, "*")) {
        if (!joined) { expand(sources); continue; }
        for (const c of joined) {
          const origin = this.joinedAt(c, sources);
          if (!origin) return null;
          items.push({ origin, column: origin[1], alias: null });
        }
        continue;
      }
      if (y - x === 3 && p.isOp(x + 1, ".") && p.isOp(x + 2, "*")) {
        const named = sources.filter(([n]) => n === unquote(p.t[x][1]).toUpperCase());
        if (named.length !== 1) return null;
        expand(named);
        continue;
      }
      let end = y;
      let alias = null;
      const last = p.t[y - 1];
      if (y - x >= 2 && ["id", "qid"].includes(last[0]) &&
          !(last[0] === "id" && KEYWORDS.has(last[1].toUpperCase()) && !p.isWord(y - 2, "AS")) &&
          (p.isWord(y - 2, "AS") || (["id", "qid", "num", "str"].includes(p.t[y - 2][0]) || p.isOp(y - 2, ")")))) {
        alias = last[0] === "qid" ? last[1].slice(1, -1) : last[1].toUpperCase();
        end = p.isWord(y - 2, "AS") ? y - 2 : y - 1;
      }
      const origin = this.columnAt(p, x, end, sources);
      items.push({ start: x, end, alias, origin, column: origin?.[1] ?? null,
        name: (end - x === 1 && ["id", "qid"].includes(p.t[x][0])) || (end - x === 3 && p.isOp(x + 1, ".")) });
    }
    items.sources = sources;
    return items;
  }

  // [table, colonne, côté complété] si [x, y) n'est qu'une colonne (col ou alias.col) d'une
  // source du FROM (le nom de la table n'est plus utilisable quand elle a un alias).
  columnAt(p, x, y, sources) {
    let qualifier = null;
    if (y - x === 3 && p.isOp(x + 1, ".")) {
      qualifier = unquote(p.t[x][1]).toUpperCase();
      x += 2;
    }
    if (y - x !== 1 || !["id", "qid"].includes(p.t[x][0])) return null;
    const merged = qualifier === null && sources.joined?.find((c) => c.merged && c.name.toUpperCase() === unquote(p.t[x][1]).toUpperCase());
    if (merged) return this.joinedAt(merged, sources);
    for (const [alias, table, outer] of sources) {
      const col = find(table.cols, unquote(p.t[x][1]));
      if (col && (qualifier === null || qualifier === alias)) return [table, col, outer];
    }
    return null;
  }

  // [table, colonne, côté complété] d'une colonne de joinStarColumns, null si sa relation manque.
  // Fusionnée par FULL JOIN, elle est calculée : un nombre perd sa précision, un texte est un
  // VARCHAR2 de la plus grande taille, sauf deux CHAR de même taille ; jamais NOT NULL.
  joinedAt({ name, source, full }, sources) {
    const at = (relation) => {
      const found = sources.find(([alias]) => alias === relation.toUpperCase());
      const col = found && find(found[1].cols, name);
      return col ? [found[1], col, found[2]] : null;
    };
    const origin = at(source);
    if (!origin || !full) return origin;
    const left = at(full)?.[1], [table, col] = origin;
    if (!left) return null;
    if (col.type === "NUMBER") return [table, { ...col, precision: null, scale: null }, true];
    if (col.size === null || (col.type === left.type && col.size === left.size)) return [table, col, true];
    return [table, { ...col, type: "VARCHAR2", size: Math.max(col.size, left.size ?? 0) }, true];
  }

  // Type que donne Oracle 23ai à une colonne de CREATE TABLE … AS (relevé sous Oracle) : une
  // colonne recopie son type (et son NOT NULL déclaré, pas celui d'une clé primaire ni du côté
  // complété d'une jointure externe) ; CAST donne son type ; un nombre : NUMBER ; 'abc' :
  // CHAR de sa taille en octets ; SYSDATE, TO_DATE, date ± nombre : DATE ; COUNT, SUM, AVG,
  // calcul sur des nombres : NUMBER ; MAX, MIN, UPPER, LOWER : le type de leur argument ; NVL,
  // COALESCE sur des textes : VARCHAR2 de la plus grande taille (NULL ignoré) ; a || b : CHAR
  // si tout est CHAR, sinon VARCHAR2, de la somme des tailles ('' : CHAR(0) ; NULL : rien, mais VARCHAR2). NULL seul : ORA-01723. Une
  // fonction ne garde pas le NOT NULL. Fonctions numériques, de date, de texte, analytiques, TO_CHAR
  // avec un format : test-session-types-calcules.mjs. Autre chose : null (non simulé).
  columnType(p, item, sources) {
    const plain = (spec) => ({ type: spec.type, size: spec.size ?? null, precision: spec.precision ?? null,
      scale: spec.scale ?? null, ...(spec.chars ? { chars: true } : {}) });
    // Seul un NOT NULL déclaré est recopié, pas celui d'une clé primaire (relevé sous Oracle).
    // Vue : son dictionnaire confond NOT NULL déclaré et clé primaire de la table de base : null.
    const required = ([table, col, outer]) => {
      if (outer) return false;
      if (table.cons) return table.cons.some((c) => c.notnull && c.cols[0] === col.key);
      return col.notNull ? null : false;
    };
    const isText = (t) => t && family(t) === "text" && t.size !== null && !t.chars &&
      ["CHAR", "VARCHAR2"].includes(t.type);
    const NUMBER = { type: "NUMBER", size: null, precision: null, scale: null };
    const DATE = { type: "DATE", size: null, precision: null, scale: null };
    // NULL (entre parenthèses ou non), opérande d'une concaténation.
    const nullWord = (x, y) => {
      while (y - x >= 2 && p.isOp(x, "(") && p.matchParen(x, y) === y - 1) { x++; y--; }
      return y - x === 1 && p.isWord(x, "NULL");
    };
    // a || b, CONCAT(a, b) : CHAR si tout est CHAR, sinon VARCHAR2, de la somme des tailles ('' est
    // un CHAR(0)) ; NULL n'ajoute rien mais rend le résultat VARCHAR2 (s || '' reste CHAR(3),
    // s || NULL est VARCHAR2(3), relevé sous Oracle) ; que des NULL : ORA-01723.
    const concatenation = (parts, limit = Infinity) => {
      const kept = parts.filter(([u, v]) => !nullWord(u, v));
      if (!kept.length) fail("ORA-01723: zero-length columns are not allowed");
      const types = kept.map(([u, v]) => infer(u, v));
      // N'…' (NCHAR) || CHAR : NCHAR de la somme des longueurs (relevé sous Oracle 23ai) ;
      // autre mélange avec un type national : non simulé.
      const national = (t) => t?.type === "NCHAR" && t.size !== null;
      if (types.some(national) && kept.length === parts.length &&
          types.every((t) => national(t) || (isText(t) && t.type === "CHAR"))) {
        return { type: "NCHAR", size: Math.min(types.reduce((n, t) => n + t.size, 0), limit), precision: null, scale: null };
      }
      const sizes = kept.map(([u, v], i) => (isText(types[i]) ? types[i].size : textSize(u, v)));
      if (sizes.includes(null)) return null;
      const size = Math.min(sizes.reduce((n, t) => n + t, 0), limit);
      const char = kept.length === parts.length && types.every((t) => t?.type === "CHAR");
      return { type: char ? "CHAR" : "VARCHAR2", size, precision: null, scale: null };
    };
    // Taille calculée : au plus 4000 octets (relevé sous Oracle 23ai ; 0 : refusé par CREATE
    // TABLE … AS SELECT, admis dans une vue).
    const varchar = (size) => ({ type: "VARCHAR2", size: Math.min(size, 4000), precision: null, scale: null });
    // Expression constante (littéraux et CONSTANT_CALLS) : sa valeur en texte (null pour NULL),
    // qu'Oracle calcule à la compilation ; undefined si elle ne l'est pas.
    // Type et valeur d'une même portion : lus une fois (sinon, le coût double à chaque NVL imbriqué).
    const once = (read) => {
      const known = new Map();
      return (x, y) => {
        const key = `${x},${y}`;
        if (!known.has(key)) known.set(key, read(x, y));
        return known.get(key);
      };
    };
    const constant = once((x, y) => {
      for (let m = x; m < y; m++) {
        if (p.t[m][0] === "qid") return undefined;
        if (p.t[m][0] !== "id" || p.isWord(m, "NULL")) continue;
        if (p.isWord(m, "DATE") && p.t[m + 1]?.[0] === "str") continue;
        if (p.isWord(m, "FROM", "LEADING", "TRAILING", "BOTH")) continue;
        if (!p.isOp(m + 1, "(") || !CONSTANT_CALLS.includes(p.t[m][1].toUpperCase())) return undefined;
      }
      const query = `SELECT '' || (${p.text(x, y)}) FROM dual`;
      try {
        const value = this.asOracle(query, () => query, (message) => message).rows[0][0];
        return value === null || value === "" ? null : String(value);
      } catch (e) {
        if (e instanceof SessionError && !e.interrupted) return undefined;
        throw e;
      }
    });
    // Taille d'un opérande lu comme un texte : NUMBER 40, DATE 18 (DD-MON-RR) ; null si inconnue.
    const textSize = (u, v) => {
      const value = constant(u, v);
      if (value !== undefined) {
        // Quotient sans fin (1/3) : 40 sous Oracle, qui en garde tous les chiffres.
        if (value !== null && /^-?\d*\.\d{14,}$/.test(value)) return 40;
        return value === null ? 0 : new TextEncoder().encode(value).length;
      }
      const t = infer(u, v);
      if (isText(t)) return t.size;
      return !t ? null : family(t) === "number" ? 40 : t.type === "DATE" ? 18 : null;
    };
    // Type d'un calcul sur des nombres (un texte y est converti) : préséance d'Oracle.
    const number = (types, double = false) => {
      if (types.some((t) => !t || !["number", "text"].includes(family(t)))) return null;
      const top = ["BINARY_DOUBLE", "BINARY_FLOAT"].map((type) => types.find((t) => t.type === type)).find(Boolean);
      if (top && double) return { type: "BINARY_DOUBLE", size: null, precision: null, scale: null };
      return top ? plain(top) : NUMBER;
    };
    // NVL, NVL2, GREATEST, LEAST, LAG… : la famille de la première valeur qui n'est pas NULL ; un
    // texte a la plus grande des tailles.
    const byFirst = (ranges) => {
      const kept = ranges.filter(([u, v]) => !nullWord(u, v));
      if (!kept.length) return varchar(0);
      const first = infer(...kept[0]);
      if (!first) return null;
      if (first.type === "DATE") return DATE;
      if (family(first) === "number") {
        return number([first, ...kept.slice(1).map((r) => infer(...r)).filter((t) => t && family(t) === "number")]);
      }
      if (!isText(first)) return null;
      const sizes = kept.map((r) => textSize(...r));
      return sizes.includes(null) ? null : varchar(Math.max(...sizes));
    };
    const infer = once((x, y) => {
      while (y - x >= 2 && p.isOp(x, "(") && p.matchParen(x, y) === y - 1) { x++; y--; }
      if (x >= y) return null;
      const origin = this.columnAt(p, x, y, sources);
      if (origin) {
        const notNull = required(origin);
        return notNull === null ? null : { ...plain(origin[1]), notNull };
      }
      // a || b
      const parts = [];
      for (let m = x, from = x, depth = 0; m <= y; m++) {
        if (m === y || (depth === 0 && p.isOp(m, "||"))) { parts.push([from, m]); from = m + 1; continue; }
        depth += (p.isOp(m, "(") ? 1 : 0) - (p.isOp(m, ")") ? 1 : 0);
      }
      if (parts.length > 1) return concatenation(parts);
      // calcul : + - * / au premier niveau (hors signe en tête)
      const operands = [];
      const ops = [];
      for (let m = x, from = x, depth = 0; m <= y; m++) {
        if (m === y) { operands.push([from, m]); break; }
        if (depth === 0 && m > from && p.isOp(m, "+", "-", "*", "/")) {
          operands.push([from, m]); ops.push(p.t[m][1]); from = m + 1; continue;
        }
        depth += (p.isOp(m, "(") ? 1 : 0) - (p.isOp(m, ")") ? 1 : 0);
      }
      if (operands.length > 1) {
        const kept = operands.filter(([u, v]) => !nullWord(u, v));
        if (!kept.length || constant(x, y) === null) fail("ORA-01723: zero-length columns are not allowed");
        // Un opérande NULL ne change pas le type : n + NULL est un NUMBER, d + NULL une DATE.
        const types = operands.map(([u, v]) => (nullWord(u, v) ? NUMBER : infer(u, v)));
        if (types.some((t) => !t)) return null;
        const families = types.map((t) => family(t));
        if (families.every((f) => f === "number" || f === "text")) return number(types);
        if (operands.length === 2 && families[0] === "date" && ["number", "text"].includes(families[1]) && ops[0] !== "*" && ops[0] !== "/") return DATE;
        if (operands.length === 2 && families[0] === "number" && families[1] === "date" && ops[0] === "+") return DATE;
        if (operands.length === 2 && families.every((f) => f === "date") && ops[0] === "-") return NUMBER;
        return null;
      }
      // -x : un calcul, NUMBER sans précision ni NOT NULL ; +x : le type de x (relevé sous Oracle).
      if (y - x >= 2 && p.isOp(x, "-")) return number([infer(x + 1, y)]);
      if (y - x >= 2 && p.isOp(x, "+")) return infer(x + 1, y);
      if (y - x === 2 && p.isWord(x, "DATE") && p.t[x + 1][0] === "str") return DATE;
      const [kind, text] = p.t[x];
      if (y - x === 1) {
        if (kind === "num") return NUMBER;
        if (kind === "str") {
          // N'…' : NCHAR de sa longueur en caractères (2 octets chacun dans le dictionnaire).
          const national = /^[Nn]/.test(text), value = text.slice(national ? 2 : 1, -1).replace(/''/g, "'");
          const length = national ? [...value].length : new TextEncoder().encode(value).length;
          // '' : CHAR(0), refusé (ORA-01723) seulement comme colonne d'une table (createTableAs).
          return { type: national ? "NCHAR" : "CHAR", size: length, precision: null, scale: null };
        }
        if (p.isWord(x, "NULL")) fail("ORA-01723: zero-length columns are not allowed");
        if (p.isWord(x, "SYSDATE", "CURRENT_DATE")) return DATE;
        return null;
      }
      // Sous-requête scalaire : le type de sa colonne.
      if (p.isWord(x, "SELECT")) {
        const sub = p.sub(x, y);
        const inner = this.selectItems(sub);
        if (!inner || inner.length !== 1) return null;
        const t = this.columnType(sub, inner[0], inner.sources);
        return t ? plain(t) : null;
      }
      // Valeur d'un CASE ou d'un DECODE : texte de la plus grande taille ; CASE : CHAR si toutes
      // sont des CHAR de même taille (littéraux compris) ; nombres d'un même type : ce type, NUMBER
      // de précisions différentes : NUMBER ; NULL ignoré (relevé sous Oracle 23ai).
      const results = (ranges, chars) => {
        const types = ranges.filter(([u, v]) => !(v - u === 1 && p.isWord(u, "NULL"))).map(([u, v]) => infer(u, v));
        if (!types.length || types.some((t) => !t)) return null;
        if (types.every((t) => family(t) === "number")) {
          const same = (t) => t.type === types[0].type && (t.precision ?? null) === (types[0].precision ?? null) &&
            (t.scale ?? null) === (types[0].scale ?? null);
          if (types.every(same)) return plain(types[0]);
          // Mélange : préséance d'Oracle (BINARY_DOUBLE, puis BINARY_FLOAT, puis NUMBER).
          const top = ["BINARY_DOUBLE", "BINARY_FLOAT"].map((type) => types.find((t) => t.type === type)).find(Boolean);
          if (top) return plain(top);
          return types.every((t) => t.type === "NUMBER") ? NUMBER : null;
        }
        if (types.every((t) => family(t) === "date" && t.type === "DATE")) return DATE;
        if (!types.every(isText)) return null;
        const size = Math.max(...types.map((t) => t.size));
        const fixed = chars && types.every((t) => t.type === "CHAR" && t.size === size);
        return { type: fixed ? "CHAR" : "VARCHAR2", size, precision: null, scale: null };
      };
      if (p.isWord(x, "CASE") && p.isWord(y - 1, "END")) {
        const ranges = [];
        let from = null;
        for (let m = x + 1, depth = 0, cases = 0; m < y; m++) {
          depth += (p.isOp(m, "(") ? 1 : 0) - (p.isOp(m, ")") ? 1 : 0);
          if (depth) continue;
          if (p.isWord(m, "CASE")) { cases++; continue; }
          if (p.isWord(m, "END") && cases) { cases--; continue; }
          if (cases) continue;
          if (p.isWord(m, "WHEN", "ELSE", "END")) {
            if (from !== null) ranges.push([from, m]);
            from = p.isWord(m, "ELSE") ? m + 1 : null;
          } else if (p.isWord(m, "THEN")) from = m + 1;
        }
        return results(ranges, true);
      }
      const close = kind === "id" && p.isOp(x + 1, "(") ? p.matchParen(x + 1, y) : null;
      if (close === null || close < 0) return null;
      const fn = text.toUpperCase();
      // f(…) [IGNORE | RESPECT NULLS] OVER (…) : le type de f.
      const over = p.isWord(close + 1, "IGNORE", "RESPECT") ? close + 3 : close + 1;
      const windowed = over < y && p.isWord(over, "OVER") && p.isOp(over + 1, "(") && p.matchParen(over + 1, y) === y - 1;
      if (close !== y - 1 && !windowed) return null;
      const args = p.splitTop(x + 2, close);
      if (fn === "CAST") {
        const [u, v] = args.length === 1 ? args[0] : [0, 0];
        let as = -1;
        for (let m = u, depth = 0; m < v; m++) {
          depth += (p.isOp(m, "(") ? 1 : 0) - (p.isOp(m, ")") ? 1 : 0);
          if (depth === 0 && p.isWord(m, "AS")) as = m;
        }
        if (as < 0) return null;
        const typed = p.sub(as + 1, v);
        const spec = parseType(typed);
        if (!typed.done()) return null;
        return plain(spec);
      }
      if (DATE_RESULT_CALLS.includes(fn)) return DATE;
      const isNull = ([u, v]) => nullWord(u, v) || constant(u, v) === null;
      if (NUMBER_CALLS.includes(fn)) {
        if (["LENGTH", "INSTR", "SIGN", "TO_NUMBER"].includes(fn) && args.length && isNull(args[0])) {
          fail("ORA-01723: zero-length columns are not allowed");
        }
        return NUMBER;
      }
      if (SAME_NUMBER_CALLS.includes(fn) || DOUBLE_CALLS.includes(fn)) {
        if (!args.length) return null;
        const ranges = args.map(([u, v]) => [p.isWord(u, "DISTINCT", "ALL") ? u + 1 : u, v]);
        if (ranges.some((r) => isNull(r))) {
          if (fn === "SUM" || fn === "AVG") return NUMBER;
          if (ranges.every(([u, v]) => constant(u, v) !== undefined)) fail("ORA-01723: zero-length columns are not allowed");
        }
        return number(ranges.map(([u, v]) => (nullWord(u, v) ? NUMBER : infer(u, v))), DOUBLE_CALLS.includes(fn));
      }
      // ROUND et TRUNC d'une date : DATE ; d'un nombre avec des décimales : NUMBER.
      if ((fn === "ROUND" || fn === "TRUNC") && args.length) {
        if (isNull(args[0])) fail("ORA-01723: zero-length columns are not allowed");
        const t = infer(...args[0]);
        if (t?.type === "DATE") return DATE;
        return args.length === 1 ? number([t]) : number([t]) && NUMBER;
      }
      if (fn === "MEDIAN" && args.length === 1) {
        const t = infer(...args[0]);
        return t?.type === "DATE" ? DATE : number([t]);
      }
      if (fn === "NVL" && args.length === 2) {
        const t = byFirst(args);
        return t?.type === "VARCHAR2" && constant(x, y) !== undefined ? varchar(textSize(x, y)) : t;
      }
      if (fn === "NVL2" && args.length === 3) return byFirst(args.slice(1));
      if ((fn === "GREATEST" || fn === "LEAST") && args.length) return byFirst(args);
      if (windowed && (fn === "LAG" || fn === "LEAD") && args.length) return byFirst([args[0], ...args.slice(2)]);
      if (windowed && ["FIRST_VALUE", "LAST_VALUE", "NTH_VALUE"].includes(fn) && args.length) {
        let [u, v] = args[0];
        if (p.isWord(v - 1, "NULLS") && p.isWord(v - 2, "IGNORE", "RESPECT")) v -= 2;
        const t = infer(u, v);
        return t && family(t) === "number" ? number([t]) : t && plain(t);
      }
      // COALESCE : CHAR si tout est CHAR de même taille ; sinon comme NVL.
      if (fn === "COALESCE" && args.length >= 2) {
        const kept = args.filter(([u, v]) => !nullWord(u, v)).map((r) => infer(...r));
        if (kept.length && kept.every((t) => isText(t) && t.type === "CHAR" && t.size === kept[0].size)) return plain(kept[0]);
        const value = constant(x, y);
        return typeof value === "string" && isText(kept[0]) ? varchar(textSize(x, y)) : byFirst(args);
      }
      // NULLIF : le type de la première valeur.
      if (fn === "NULLIF" && args.length === 2 && !nullWord(...args[0])) {
        const t = infer(...args[0]);
        return t && family(t) === "number" ? number([t]) : t && plain(t);
      }
      if (["MAX", "MIN", "UPPER", "LOWER"].includes(fn) && args.length === 1) {
        let [u, v] = args[0];
        if ((fn === "MAX" || fn === "MIN") && p.isWord(u, "DISTINCT")) u++;
        if (nullWord(u, v)) return varchar(0);
        const t = infer(u, v);
        // UPPER et LOWER d'un nombre ou d'une date : VARCHAR2 de leur taille en texte.
        if (fn === "UPPER" || fn === "LOWER") {
          if (t && family(t) === "text") return plain(t);
          const size = textSize(u, v);
          return size === null ? null : varchar(size);
        }
        // MAX et MIN d'un NUMBER ou d'un FLOAT : NUMBER sans précision ni échelle ; d'un BINARY_FLOAT
        // ou d'un BINARY_DOUBLE : ce type (relevé sous Oracle 23ai).
        if (t && ["NUMBER", "FLOAT"].includes(t.type)) return NUMBER;
        return t ? plain(t) : null;
      }
      // Relevés sous Oracle 23ai (AL32UTF8 : jusqu'à 4 octets par caractère).
      // Tout est constant : la longueur du résultat.
      const folds = ["INITCAP", "TRIM", "LTRIM", "RTRIM", "SUBSTR", "LPAD", "RPAD", "REPLACE"].includes(fn) ||
        (fn === "TO_CHAR" && !(args.length === 1 && isText(nullWord(...args[0]) ? null : infer(...args[0]))));
      // TO_CHAR d'un nombre avec un format : toujours la taille du format.
      const formatted = fn === "TO_CHAR" && args.length > 1 && (isNull(args[0]) || infer(...args[0])?.type !== "DATE");
      if (folds && !formatted && constant(x, y) !== undefined) return varchar(textSize(x, y));
      // Entier constant ; null : inconnu à la compilation.
      const integer = ([u, v]) => {
        const value = constant(u, v);
        return value === undefined || value === null || !Number.isFinite(Number(value)) ? null : Math.trunc(Number(value));
      };
      const sized = (size) => (size === null ? null : varchar(size));
      if (fn === "INITCAP" && args.length === 1) return sized(textSize(...args[0]));
      if (fn === "TRIM" && args.length === 1) {
        let [u, v] = args[0];
        for (let m = u, depth = 0; m < v; m++) {
          depth += (p.isOp(m, "(") ? 1 : 0) - (p.isOp(m, ")") ? 1 : 0);
          if (depth === 0 && p.isWord(m, "FROM")) { u = m + 1; break; }
        }
        return sized(textSize(u, v));
      }
      if ((fn === "LTRIM" || fn === "RTRIM") && args.length <= 2 && args.length) return sized(textSize(...args[0]));
      if (fn === "SUBSTR" && (args.length === 2 || args.length === 3)) {
        const size = textSize(...args[0]), from = integer(args[1]);
        const length = args.length === 3 ? integer(args[2]) : null;
        if (size === null) return null;
        const left = from === null || from === 0 ? size : from > 0 ? size - from + 1 : -from > size ? 0 : -from;
        return varchar(4 * Math.max(0, Math.min(left, length ?? Infinity)));
      }
      if ((fn === "RPAD" || fn === "LPAD") && (args.length === 2 || args.length === 3)) {
        const width = integer(args[1]);
        return textSize(...args[0]) === null ? null : varchar(width === null ? 4000 : 4 * Math.max(0, width));
      }
      // REPLACE : chaque octet du texte peut devenir le remplacement.
      if (fn === "REPLACE" && (args.length === 2 || args.length === 3)) {
        const size = textSize(...args[0]), by = args.length === 3 ? textSize(...args[2]) : 0;
        return size === null || by === null ? null : varchar(size * Math.max(by, 1));
      }
      if (fn === "TO_CHAR" && args.length) {
        const t = nullWord(...args[0]) ? NUMBER : infer(...args[0]);
        if (args.length === 1) return isText(t) ? plain(t) : sized(textSize(...args[0]));
        if (!t || (t.type !== "DATE" && !["number", "text"].includes(family(t)))) return null;
        const date = t.type === "DATE", format = constant(...args[1]);
        if (format === undefined) return varchar(date ? 75 : 4000);
        if (format === null) return varchar(date ? 18 : 1);
        return sized(date ? dateFormatSize(format) : numberFormatSize(format));
      }
      if (fn === "CONCAT" && args.length === 2) return concatenation(args, 4000);
      if (fn === "DECODE" && args.length >= 3) {
        const ranges = args.slice(1).filter((_, i, all) => i % 2 === 1 || i === all.length - 1);
        return results(ranges, false) ?? byFirst(ranges);
      }
      return null;
    });
    if (item.origin) {
      const notNull = required(item.origin);
      return notNull === null ? null : { ...plain(item.origin[1]), notNull };
    }
    return infer(item.start, item.end);
  }

  // « ( a, b ) » ou un seul élément : liste de sous-analyseurs.
  items(p) {
    if (p.atOp("(")) {
      const [a, b] = p.parenthesized();
      p.finish();
      return p.splitTop(a, b).map(([x, y]) => p.sub(x, y));
    }
    const part = p.sub(p.k, p.end);
    p.k = p.end;
    return [part];
  }

  alterTable(p) {
    const name = p.objectName();
    if (p.atOp(",")) fail("ORA-01735: invalid ALTER TABLE option - une instruction ALTER TABLE par table");
    const table = this.table(name);
    const before = clone(table);
    const added = [];
    if (p.accept("ADD")) {
      const cols = [];
      const parts = this.items(p);
      this.typedColumns(parts);
      for (const part of parts) this.element(part, cols, added);
      this.inheritTypes(table, cols, added);
      this.addColumns(table, cols);
      this.virtualColumns(table, cols);
      this.addConstraints(table, added);
    } else if (p.accept("MODIFY")) {
      if (p.peek("COLUMN")) fail("ORA-00905: missing keyword - sous Oracle, MODIFY s'écrit sans COLUMN");
      if (p.peek("CONSTRAINT") || p.peek("PRIMARY")) {
        fail(`${NOT_SIMULATED}MODIFY CONSTRAINT : supprimez puis recréez la contrainte`);
      }
      for (const part of this.items(p)) this.modifyColumn(table, part, added);
      this.addConstraints(table, added);
    } else if (p.accept("DROP")) {
      this.alterDrop(table, p);
    } else if (p.accept("DEFAULT", "COLLATION")) {
      fail("ORA-43929: Collation cannot be specified if parameter MAX_STRING_SIZE=STANDARD");
    } else if (!p.done() && ORACLE_ALTER_TABLE.has(p.t[p.k][1].toUpperCase())) {
      fail(`${NOT_SIMULATED}ALTER TABLE … ${p.t[p.k][1].toUpperCase()}`);
    } else {
      fail("ORA-01735: invalid ALTER TABLE option" + (p.peek("ALTER")
        ? " - sous Oracle, un type se change par MODIFY (colonne nouveau_type)" : ""));
    }
    this.rebuild(table, before, added);
    // Colonne virtuelle ajoutée : calculée pour les lignes déjà là (déclencheurs de la table).
    const fresh = table.cols.filter((c) => c.virtual && !find(before.cols, c.key));
    const first = table.cols.find((c) => !c.virtual);
    if (fresh.length) this.sql(`UPDATE ${quote(table.name)} SET ${quote(first.name)} = ${quote(first.name)}`);
  }

  // Colonnes virtuelles de la table qui lisent la colonne key.
  readers(table, key) {
    return table.cols.filter((c) => c.virtual && conditionColumns(table, c.virtual).includes(key));
  }

  modifyColumn(table, p, added) {
    const col = column(table, p.name());
    if (col.virtual) fail(`${NOT_SIMULATED}MODIFY d'une colonne virtuelle : supprimez-la puis recréez-la`);
    const constraintFirst = ["DEFAULT", "NULL", "NOT", "CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "REFERENCES"]
      .some((w) => p.peek(w));
    if (!p.done() && !constraintFirst) {
      if (this.readers(table, col.key).length) {
        fail("ORA-54033: column to be modified is used in a virtual column expression");
      }
      const { chars, ...kept } = col;   // la sémantique de taille vient du nouveau type
      const changed = { ...kept, ...parseType(p, true) };
      this.checkTypeChange(table, col, changed);
      delete col.chars;
      Object.assign(col, changed);
    }
    if (this.columnTail(p, col, added) === true) {
      const existing = table.cons.find((c) => c.notnull && c.cols.length === 1 && c.cols[0] === col.key) ??
        fail("ORA-01451: column to be modified to NULL cannot be modified to NULL");
      remove(table.cons, existing);
    }
  }

  checkTypeChange(table, old, changed) {
    const name = quote(old.name);
    if (!this.exists(table, `${name} IS NOT NULL`)) return;
    if (old.type !== changed.type) fail("ORA-01439: column to be modified must be empty to change datatype");
    if (changed.size !== null && changed.size < old.size &&
        this.exists(table, `length(CAST(${name} AS BLOB)) > ${changed.size}`)) {
      fail("ORA-01441: cannot decrease column length because some value is too big");
    }
    if (changed.type === "NUMBER") {
      const { precision: p0, scale: s0 } = old;
      const { precision: p1, scale: s1 } = changed;
      const smaller = (s1 !== null && (s0 === null || s1 < s0)) ||
        (p1 !== null && (p0 === null || p1 - s1 < p0 - s0));
      if (smaller) fail("ORA-01440: column to be modified must be empty to decrease precision or scale");
    }
  }

  alterDrop(table, p) {
    if (p.accept("COLUMN") || p.atOp("(")) {
      const names = p.atOp("(") ? p.names() : [p.name()];
      const cascade = p.accept("CASCADE", "CONSTRAINTS");
      p.finish();
      const keys = names.map((n) => column(table, n).key);
      if (keys.length >= table.cols.length) fail("ORA-12983: cannot drop all columns in a table");
      if (keys.some((k) => this.readers(table, k).some((c) => !keys.includes(c.key)))) {
        fail("ORA-54031: column to be dropped or modified is used in a virtual column expression");
      }
      if (table.cols.every((c) => c.virtual || keys.includes(c.key))) {
        fail("ORA-54037: table must have at least 1 column that is not virtual");
      }
      for (const c of [...table.cons]) {
        if (!c.cols.some((k) => keys.includes(k))) continue;
        if (c.type === "P" || c.type === "U") {
          const children = this.referencing(table, c);
          if (children.length && !cascade) fail("ORA-12992: cannot drop parent key column");
          this.dropReferences(table, children);
        }
        if (!c.cols.every((k) => keys.includes(k)) && !cascade) {
          fail("ORA-12991: column is referenced in a multi-column constraint");
        }
        if (table.cons.includes(c)) remove(table.cons, c);
      }
      // Oracle supprime les index qui contiennent une colonne supprimée, sauf celui qu'une
      // contrainte gardée reprend (ORA-02429, même avec CASCADE CONSTRAINTS).
      const lost = (table.indexes ?? []).filter((ix) => ix.cols.some((k) => keys.includes(k)));
      if (table.cons.some((c) => lost.some((ix) => ix.key === c.index))) {
        fail("ORA-02429: cannot drop index used for enforcement of unique/primary key");
      }
      table.cols = table.cols.filter((c) => !keys.includes(c.key));
      table.indexes = (table.indexes ?? []).filter((ix) => !lost.includes(ix));
      return;
    }
    let found;
    let missing;
    if (p.accept("CONSTRAINT")) {
      const key = p.name().toUpperCase();
      found = table.cons.filter((c) => c.key === key);
      missing = "ORA-02443: Cannot drop constraint - nonexistent constraint";
    } else if (p.accept("PRIMARY", "KEY")) {
      found = table.cons.filter((c) => c.type === "P");
      missing = "ORA-02441: Cannot drop nonexistent primary key";
    } else if (p.accept("UNIQUE")) {
      const keys = sortedKey(p.names().map((x) => x.toUpperCase()));
      found = table.cons.filter((c) => c.type === "U" && sortedKey(c.cols) === keys);
      missing = "ORA-02442: Cannot drop nonexistent unique key";
    } else {
      fail("ORA-00905: missing keyword - COLUMN, CONSTRAINT, PRIMARY KEY ou UNIQUE attendu");
    }
    const cascade = p.accept("CASCADE");
    p.finish();
    if (!found.length) fail(missing);
    const c = found[0];
    if (c.type === "P" || c.type === "U") {
      const children = this.referencing(table, c);
      if (children.length && !cascade) {
        fail("ORA-02273: this unique/primary key is referenced by some foreign keys");
      }
      this.dropReferences(table, children);
    }
    remove(table.cons, c);
  }

  dropReferences(table, children) {
    for (const [child, c] of children) {
      const before = clone(child);
      if (child.cons.includes(c)) remove(child.cons, c);
      if (child !== table) this.rebuild(child, before, []);
    }
  }

  dropTable(p) {
    const ifExists = p.accept("IF", "EXISTS");
    const name = p.objectName(false, ifExists);
    const cascade = p.accept("CASCADE", "CONSTRAINTS");
    p.accept("PURGE");
    p.finish();
    if (ifExists && (name === null || !named(this.tables, name))) return;
    const table = this.table(name);
    const children = this.referencing(table).filter(([t]) => t !== table);
    if (children.length && !cascade) {
      fail("ORA-02449: unique/primary keys in table referenced by foreign keys");
    }
    this.dropReferences(table, children);
    this.sql(`DROP TABLE ${quote(table.name)}`);
    remove(this.tables, table);
  }

  truncate(p) {
    const table = this.table(p.objectName());
    p.finish();
    if (this.referencing(table).some(([t]) => t !== table)) {
      fail("ORA-02266: unique/primary keys in table referenced by enabled foreign keys");
    }
    this.sql(`DELETE FROM ${quote(table.name)}`);
  }

  // ── Index ──────────────────────────────────────────────────────────────────

  // Index d'une table (table.indexes : { key, name, cols, unique }), et ceux des clés primaires et
  // UNIQUE qui n'en reprennent pas un (nommés comme leur contrainte) : { key, cols, unique, cons }.
  allIndexes(table) {
    return [...(table.indexes ?? []).map((ix) => ({ ...ix, cons: null })),
      ...table.cons.filter((c) => (c.type === "P" || c.type === "U") && !c.index)
        .map((c) => ({ key: c.key, name: c.name ?? c.key, cols: c.cols, unique: true, cons: c }))];
  }

  // Clés contrôlées en fin d'instruction : clés primaires, UNIQUE et index uniques (sans les
  // index d'une contrainte, déjà comptés par elle) ; { type, cols, name }.
  uniqueKeys(table) {
    return [...table.cons.filter((c) => c.type === "P" || c.type === "U"),
      ...(table.indexes ?? []).filter((ix) => ix.unique).map((ix) => ({ type: "U", cols: ix.cols, key: ix.key, name: ix.name, index: true }))];
  }

  // Nom d'index déjà pris (espace de noms des index, distinct de celui des tables) : ORA-00955 ;
  // un nom qui ne diffère que par la casse ("Ix" et IX) : non simulé (SQLite les confondrait).
  checkIndexName(name) {
    const names = this.tables.flatMap((t) => this.allIndexes(t).map((ix) => ix.name));
    if (names.includes(name)) fail("ORA-00955: name is already used by an existing object");
    if (names.some((n) => n.toUpperCase() === name.toUpperCase())) fail(`${NOT_SIMULATED}${CASE_ONLY}`);
  }

  indexSql(table, ix) {
    const cols = ix.cols.map((k) => quote(find(table.cols, k).spelling ?? find(table.cols, k).name)).join(", ");
    return `CREATE ${ix.unique ? "UNIQUE " : ""}INDEX ${quote(`ora__ix_${ix.key}`)} ON ${quote(table.spelling ?? table.name)} (${cols})`;
  }

  // CREATE [UNIQUE] INDEX [IF NOT EXISTS] nom ON table (col [ASC], …), comme Oracle 23ai : nom
  // libre parmi les index (ORA-00955), liste de colonnes pas déjà indexée dans cet ordre (ORA-01408,
  // index des clés compris), doublons refusés pour un index unique (ORA-01452). IF NOT EXISTS ne
  // fait rien, sans erreur, si le nom est pris ou la liste déjà indexée, après les contrôles de la
  // table et des colonnes. Index sur une expression, DESC, options de stockage : non simulés.
  createIndex(p, unique) {
    const ifMissing = p.accept("IF", "NOT", "EXISTS");
    const name = p.objectName(true);
    p.expect("ON");
    const target = p.objectName();
    if (named(this.views, target)) fail("ORA-01702: a view is not appropriate here");
    const table = this.table(target);
    const [a, b] = p.parenthesized();
    const cols = p.splitTop(a, b).map(([x, y]) => {
      if (y - x >= 2 && p.isWord(y - 1, "DESC")) {
        fail(`${NOT_SIMULATED}index en ordre décroissant (DESC) : écrivez la colonne sans DESC`);
      }
      const end = y - x === 2 && p.isWord(y - 1, "ASC") ? y - 1 : y;
      if (end - x !== 1 || !["id", "qid"].includes(p.t[x][0])) {
        fail(`${NOT_SIMULATED}index sur une expression : indexez des colonnes`);
      }
      return column(table, p.sub(x, end).name()).key;
    });
    if (!p.done()) fail(`${NOT_SIMULATED}options de CREATE INDEX (${p.t[p.k][1].toUpperCase()} …)`);
    if (new Set(cols).size !== cols.length) fail("ORA-00957: duplicate column name");
    const key = name.toUpperCase();
    if (ifMissing && this.tables.some((t) => this.allIndexes(t).some((ix) => ix.name === name))) return;
    this.checkIndexName(name);
    if (this.allIndexes(table).some((ix) => JSON.stringify(ix.cols) === JSON.stringify(cols))) {
      if (ifMissing) return;
      fail("ORA-01408: such column list already indexed");
    }
    const ix = { key, name, cols, unique };
    if (unique) {
      const list = cols.map((k) => quote(find(table.cols, k).name)).join(", ");
      const some = cols.map((k) => `${quote(find(table.cols, k).name)} IS NOT NULL`).join(" OR ");
      if (this.rows(`SELECT 1 FROM ${quote(table.name)} WHERE ${some} GROUP BY ${list} HAVING COUNT(*) > 1 LIMIT 1`).length) {
        fail("ORA-01452: cannot CREATE UNIQUE INDEX; duplicate keys found");
      }
    }
    table.indexes = [...(table.indexes ?? []), ix];
    this.sql(this.indexSql(table, ix));
    this.tableTriggers(table);
  }

  // DROP INDEX [IF EXISTS] nom : ORA-01418 s'il n'existe pas (rien avec IF EXISTS) ; ORA-02429
  // s'il sert une clé primaire ou UNIQUE.
  dropIndex(p) {
    const ifExists = p.accept("IF", "EXISTS");
    const name = p.objectName(false, ifExists);
    p.finish();
    if (name === null) return;
    for (const table of this.tables) {
      const ix = this.allIndexes(table).find((x) => x.name === name);
      const key = ix?.key;
      if (!ix) continue;
      if (ix.cons || table.cons.some((c) => c.index === key)) {
        fail("ORA-02429: cannot drop index used for enforcement of unique/primary key");
      }
      remove(table.indexes, table.indexes.find((x) => x.key === key));
      this.sql(`DROP INDEX ${quote(`ora__ix_${key}`)}`);
      this.tableTriggers(table);
      return;
    }
    if (!ifExists) fail("ORA-01418: specified index does not exist");
  }

  // ── Vues ───────────────────────────────────────────────────────────────────

  createView(p, replace) {
    const ifMissing = p.accept("IF", "NOT", "EXISTS");
    const name = p.objectName(ifMissing ? "role" : "user");
    const spelling = p.spelling;
    const existing = named(this.views, name);
    if (existing && ifMissing) return;
    if (!(existing && replace)) this.checkFreeName(name);
    const aliases = p.atOp("(") ? p.names() : [];
    if (!p.accept("AS")) fail("ORA-00905: missing keyword - AS attendu");
    const start = p.k;
    let end = p.end;
    let check = false;
    let readOnly = false;
    let option = null;
    if (end - 2 > start && p.isWord(end - 2, "CONSTRAINT")) {
      option = p.t[end - 1][1].toUpperCase();
      end -= 2;
    }
    if (end - 3 > start && p.isWord(end - 3, "WITH")) {
      check = p.isWord(end - 2, "CHECK") && p.isWord(end - 1, "OPTION");
      readOnly = p.isWord(end - 2, "READ") && p.isWord(end - 1, "ONLY");
      if (check || readOnly) end -= 3;
    }
    if (option && !(check || readOnly)) fail("ORA-00933: SQL command not properly ended");
    if (start >= end) fail("ORA-00928: missing SELECT keyword");
    // Instruction suivante sans « ; » (CREATE VIEW … AS SELECT … CREATE VIEW …) : Oracle la lit
    // dans la requête et refuse son premier mot.
    let depth = 0;
    for (let m = start; m < end; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      else if (depth === 0 && p.isWord(m, "CREATE", "ALTER", "DROP", "INSERT", "UPDATE", "DELETE", "GRANT")) {
        fail(`ORA-03048: SQL reserved word '${p.t[m][1].toUpperCase()}' is not syntactically valid following ` +
          `'${p.before(m)}' - point-virgule oublié : chaque instruction se termine par « ; » avant la suivante.`);
      }
    }
    const body = p.text(start, end);
    const error = checkOracle(body, this.quoted, () => schemaOf(this.db));
    if (error) fail(error);
    if (existing) {
      this.sql(`DROP VIEW ${quote(existing.name)}`);
      remove(this.views, existing);
    }

    // Parenthèses superflues autour de la requête (AS (SELECT …)) : la vue s'analyse comme
    // sans elles (colonnes d'origine, vue modifiable) ; son texte reste celui écrit.
    let [a, b] = [start, end];
    while (p.isOp(a, "(") && p.matchParen(a, b) === b - 1) { a++; b--; }
    const simple = this.simpleSelect(p.sub(a, b));
    let source = p.text(a, b);
    if (simple?.star) {
      // Oracle fige la liste des colonnes d'un SELECT * à la création de la vue.
      const listed = simple.table.cols.map((c) => quote(c.name)).join(", ");
      source = `SELECT ${listed} ${p.text(simple.from, b)}`;
    }
    const listing = aliases.length ? ` (${aliases.map(quote).join(", ")})` : "";
    // Conversions implicites des dates (oracle-types.js), comme une requête de la session.
    const schema = schemaOf(this.db);
    schema[TYPES] = this.oracleTypes(schema);
    const query = this.translate(source, null, schema);
    this.sql(`CREATE VIEW ${quote(spelling)}${listing} AS ${query}`);
    let names;
    let rows;
    try {
      [names, rows] = this.sql(`SELECT * FROM ${quote(name)} LIMIT 1`);
    } catch (e) {
      if (e.message.includes("columns") && aliases.length) {
        fail("ORA-01730: invalid number of column names specified");
      }
      // Erreur d'une ligne (ORA-01722…) : Oracle crée la vue, et ne la lèvera qu'à son interrogation.
      if (!ROW_ERROR.test(e.message)) throw e;
      const view = this.db.prepare(`SELECT * FROM ${quote(name)}`);
      [names, rows] = [view.getColumnNames(), []];
      view.free();
    }
    if (!aliases.length) {
      // Éléments de la requête écrite (SELECT * compris) : nom d'Oracle et expression sans alias
      // se lisent par position, pas dans le texte (FROM "1" n'est pas un nom de colonne).
      const read = this.selectItems(p.sub(a, b));
      const items = read?.length === names.length ? read : null;
      const oracleName = (item) => item.alias ?? item.column?.name ?? null;
      for (const [i, col] of names.entries()) {
        if (/:[0-9]+$/.test(col)) {
          // SQLite confond "e f" et "E F" (en-tête « E F:1 ») ; Oracle ne les confond pas.
          const mine = items && oracleName(items[i]);
          const twins = mine === null || !items ? [] : items.slice(0, i).map(oracleName);
          if (mine && !twins.includes(mine) && twins.some((n) => n?.toUpperCase() === mine.toUpperCase())) {
            fail(`${NOT_SIMULATED}${CASE_ONLY}`);
          }
          fail("ORA-00957: duplicate column name");
        }
        if (IDENT_RE.test(col)) continue;
        const item = items?.[i];
        // Expression sans alias ; un nom entre guillemets écrit dans la requête ("a b") est un nom.
        const named = item ? Boolean(item.alias || item.column || item.name) : p.text(a, b).includes(`"${col}"`);
        if (!named) fail("ORA-00998: must name this expression with a column alias");
      }
    }

    // Noms d'Oracle des colonnes : la liste de la vue, sinon les en-têtes de sa requête ("Xy" tel
    // quel, les autres en majuscules), d'après le texte écrit et non le SQL traduit.
    let heads = aliases.length === names.length ? aliases : null;
    if (!heads) {
      const read = oracleHeaders(source, names, this.catalogColumns());
      heads = read.length === names.length ? read : names.map((n) => n.toUpperCase());
    }
    const bases = simple && simple.cols.length === names.length ? simple.cols : null;
    // Requête hiérarchique (CONNECT BY au premier niveau) : Oracle déclare ses colonnes nullables.
    const setOp = this.setOperation(p.sub(a, b)) || this.hierarchical(p.sub(a, b));
    // Lecture de la vue : d'où vient chaque colonne, donc son type et son NOT NULL.
    const lecture = simple ? null : this.readView(p.text(a, b), heads.map((h) => h.toUpperCase()));
    const read = lecture?.closed ? null : lecture;
    const types = lecture?.types?.length === names.length ? lecture.types : [];
    // FULL JOIN : selectOrigins en type la colonne commune. Vue de plusieurs tables dans le FROM : lui aussi.
    const joined = read?.flat && !read.full.size ? read : null;
    const origins = joined?.origins.length === names.length
      ? joined.origins.map((o) => o && [joined.tables[o[0]].table, o[1]])
      : this.selectOrigins(p.sub(a, b), names.length, joinStarColumns(p.text(a, b), this.catalogColumns()));
    const outer = this.outerTables(p.text(a, b));
    const dates = dateItems(query, schema);
    // Expression : type déduit comme pour CREATE TABLE … AS SELECT (columnType), sans NOT NULL.
    const q = p.sub(a, b);
    const items = this.selectItems(q);
    const computed = (i) => {
      if (!items?.[i]) return null;
      try {
        const spec = this.columnType(q, items[i], items.sources);
        return spec ? { ...spec, notNull: false } : null;
      } catch (e) {
        if (e instanceof SessionError && !e.interrupted) return null;
        throw e;
      }
    };
    const cols = names.map((colName, i) => {
      const value = rows.length ? rows[0][i] : null;
      const origin = bases ? [simple.table, bases[i]] : origins[i];
      let col, spec;
      // Opération ensembliste ou requête hiérarchique : Oracle déclare ses colonnes nullables.
      // Côté complété de NULL d'une jointure externe : colonne nullable.
      const padded = joined?.origins[i] ? joined.nullable.has(joined.origins[i][0]) : outer.has(origin?.[0].key);
      if (types[i]) col = { ...types[i].col, notNull: types[i].notNull && !setOp };
      else if (origin) col = { ...origin[1], notNull: !setOp && !padded && !origin[2] && this.notNull(origin[0], origin[1].key) };
      else if (!setOp && (spec = computed(i))) col = spec;
      // Expression qui rend une date (MAX(d), TRUNC(d), d + 1…) : DATE, comme Oracle.
      else if (dates?.length === names.length && dates[i]) col = { type: "DATE", size: null, precision: null, scale: null };
      // Sans colonne d'origine : type déduit de la 1re ligne (deduced : ignoré par oracleTypes).
      else if (typeof value === "string") col = { type: "VARCHAR2", size: 4000, precision: null, scale: null, deduced: true };
      else col = { type: "NUMBER", size: null, precision: null, scale: null, deduced: true };
      return Object.assign(col, { key: heads[i].toUpperCase(), name: heads[i], spelling: colName, default: null });
    });
    const optionKey = check || readOnly ? option ?? this.systemName() : null;
    const view = {
      key: name.toUpperCase(), name, spelling, text: body, shown: withoutQuotes(body, this.quotedWords ?? new Map()), cols, virtual: !bases && origins.includes(null),
      locked: !(simple && bases) && this.locked(p.sub(a, b)),
      check, readOnly, option: optionKey,
      base: simple && bases ? bases : null,     // colonnes de la table, dans l'ordre de la vue
      baseTable: simple && bases ? simple.table.key : null,
    };
    this.views.push(view);
    if (readOnly) {
      const message = raise("ORA-42399: cannot perform a DML operation on a read-only view");
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        this.sql(`CREATE TRIGGER ${this.triggerName(view, event)} INSTEAD OF ${event}` +
          ` ON ${quote(name)} BEGIN ${message}; END`);
      }
    } else if (simple && bases) {
      this.viewTriggers(view, simple);
    }
    // Sinon, vue non modifiable par la page (jointure, DISTINCT sans la clé, GROUP BY, opération
    // ensembliste…) : créée, WITH CHECK OPTION compris ; son LMD est refusé (explain).
  }

  // Tables du côté complété de NULL d'une jointure externe du premier bloc (LEFT, RIGHT, FULL) :
  // Oracle déclare nullables les colonnes qui en viennent (USER_TAB_COLUMNS d'une vue).
  outerTables(text) {
    const p = new Parser(text);
    const out = new Set();
    if (!p.isWord(0, "SELECT")) return out;
    const sel = p.selectAt(0);
    if (!sel) return out;
    const keys = sel.from.map((item) => {
      if (item.table === null || item.table === undefined) return null;
      return find(this.tables, unquote(p.t[item.table][1]))?.key ?? null;
    });
    for (let i = 1; i < sel.from.length; i++) {
      for (let m = sel.from[i - 1].after; m < sel.from[i].start; m++) {
        // LEFT, RIGHT ou FULL suivi de OUTER ou JOIN (pas la fonction LEFT( d'une condition).
        if (!p.isWord(m + 1, "OUTER", "JOIN")) continue;
        if (p.isWord(m, "LEFT", "FULL")) out.add(keys[i]);
        if (p.isWord(m, "RIGHT", "FULL")) for (let j = 0; j < i; j++) out.add(keys[j]);
      }
    }
    out.delete(null);
    return out;
  }

  // Vue de requête text, lue à chaque LMD (les clés ont pu changer) : { tables (feuilles : tables de
  // base que la vue lit, à travers les vues et les sous-requêtes que leur relation laisse voir),
  // preserved (rangs préservés par la clé : de cette table, on atteint toutes les autres par
  // l'égalité de toutes les colonnes d'une de leurs clés, et elle n'est pas du côté complété de NULL
  // d'une jointure externe), nullable (rangs de ce côté), full (rangs des feuilles d'un FULL JOIN),
  // apart (rang → vue de plusieurs tables ? : relation de ce côté qui n'est pas
  // une table, qu'Oracle ne tient pas pour jointe sur sa clé), selecting (preserved d'un INSERT … SELECT), edges
  // (égalités [rang, colonne, rang, colonne] des jointures), origins ([rang, colonne de base, son
  // nom] de chaque colonne, colonne null pour une feuille opaque ; null pour une expression), grouped (GROUP
  // BY : INSERT seul), sealed (lit une seule relation, elle-même regroupée), groupKeys (rangs des
  // colonnes de la vue qui en sont les clés de regroupement), ordered, distinct (DISTINCT sur une vue : INSERT seul), flat (ses relations sont des
  // tables, ou des vues d'une table), rows (la requête, suivie du rowid de chaque feuille) }.
  // types ({ col, notNull } de chaque colonne qui en reprend une autre, null pour une expression).
  // { closed, offset, types } : requête dont Oracle ne modifie rien (agrégat, fenêtre, DISTINCT, opération
  // ensembliste, FETCH, CONNECT BY ; offset : OFFSET sans FETCH). null si la forme n'est pas lue.
  // keys : colonnes de la vue, pour * avec USING ou NATURAL ; ctes : requêtes WITH visibles.
  readView(text, keys = null, ctes = new Map()) {
    const p = new Parser(bareQuery(text));
    const main = p.isWord(0, "WITH") ? this.withQueries(p, ctes = new Map(ctes)) : 0;
    if (main === null || !p.isWord(main, "SELECT")) return null;
    const sel = p.selectAt(main);
    if (!sel || !sel.from.length) return null;
    const union = this.setOperation(p.sub(main, p.t.length));
    const grouped = sel.clauses.GROUP !== undefined;
    let closed = union || this.aggregated(p, sel, grouped) || ["FETCH", "OFFSET", "CONNECT", "START"].some((c) => sel.clauses[c] !== undefined);
    const offset = !union && sel.clauses.OFFSET !== undefined && sel.clauses.FETCH === undefined;
    const distinct = p.isWord(main + 1, "DISTINCT", "UNIQUE") && !this.distinctKept(p, sel, ctes);
    const key = (m) => unquote(p.t[m][1]).toUpperCase();
    const column = (o, col) => o.cols.find((c) => c.key === col);
    const has = (o, col) => column(o, col) !== undefined;
    const unread = () => (closed ? { closed, offset, types: null } : null);
    const relations = [], tables = [], nullable = new Set(), apart = new Map(), edges = [];
    const merged = new Map();                      // colonne de USING ou NATURAL → rang de sa table
    const sides = new Set();                       // rangs des feuilles d'un FULL JOIN
    const computed = new Set();                    // colonnes communes d'un FULL JOIN
    const link = (i, a, j, b) => {                 // relation i, colonne a = relation j, colonne b
      const [x, y] = [column(relations[i], a), column(relations[j], b)];
      if (x && y && x.leaf !== null && y.leaf !== null) edges.push([x.leaf, x.base, y.leaf, y.base]);
    };
    for (const [i, item] of sel.from.entries()) {
      const relation = this.viewRelation(p, item, i, ctes);
      if (!relation) return unread();
      relation.at = tables.length;                 // rang de sa première feuille
      for (const c of relation.cols) if (c.leaf !== null) c.leaf += relation.at;
      edges.push(...relation.edges.map(([a, x, b, y]) => [a + relation.at, x, b + relation.at, y]));
      for (const j of relation.nullable) nullable.add(j + relation.at);
      for (const j of relation.full) sides.add(j + relation.at);
      for (const [j, whole] of relation.apart) apart.set(j + relation.at, whole);
      tables.push(...relation.leaves);
      relations.push(relation);
      if (i === 0) continue;
      let natural = false, left = false, right = false, full = false;
      for (let m = sel.from[i - 1].after; m < item.start; m++) {
        if (p.isWord(m, "NATURAL")) natural = true;
        // LEFT ou RIGHT suivi de OUTER ou JOIN (pas la fonction LEFT( d'une condition).
        if (p.isWord(m + 1, "OUTER", "JOIN")) {
          if (p.isWord(m, "LEFT")) left = true;
          if (p.isWord(m, "RIGHT")) right = true;
          if (p.isWord(m, "FULL")) full = true;
        }
      }
      // Côté complété de NULL : une vue de plusieurs tables y reste entière, et une relation qui
      // n'est pas une table n'y compte pas comme jointe sur sa clé (sauf regroupée).
      const pad = (o) => o.leaves.forEach((leaf, n) => {
        nullable.add(o.at + n);
        if (o.leaves.length > 1 || (!o.plain && !leaf.keys)) apart.set(o.at + n, o.leaves.length > 1);
      });
      if (full) {
        for (const o of relations) o.leaves.forEach((_, n) => sides.add(o.at + n));
        relations.forEach(pad);
      }
      for (const o of relations) if (full || (o === relation ? left : right)) o.padded = true;
      if (left) pad(relation);
      if (right) relations.slice(0, i).forEach(pad);
      const using = [item.after, item.after + 1].find((m) => p.isWord(m, "USING"));
      let shared = [];
      if (using !== undefined) {
        const close = p.matchParen(using + 1, p.t.length);
        if (close === null) return null;
        shared = p.splitTop(using + 2, close).map(([a]) => key(a));
      } else if (natural) {
        shared = relation.cols.map((c) => c.key).filter((c) => relations.slice(0, i).some((o) => has(o, c)));
      }
      for (const col of shared) {
        // Oracle attribue la colonne commune à la dernière table, à celle de gauche après LEFT.
        const before = merged.get(col) ?? relations.findIndex((o) => has(o, col));
        for (let j = 0; j < i; j++) link(j, col, i, col);
        merged.set(col, left ? before : i);
        if (full) computed.add(col);               // ni d'une table ni de l'autre : calculée
      }
    }
    const ref = (a, b) => {
      if (b - a === 3 && p.isOp(a + 1, ".")) {
        const i = relations.findIndex((o) => o.name === key(a));
        return i >= 0 && has(relations[i], key(a + 2)) ? [i, key(a + 2)] : null;
      }
      if (b - a !== 1 || !["id", "qid"].includes(p.t[a][0])) return null;
      const col = key(a);
      if (merged.has(col)) return [merged.get(col), col, true];
      const owners = relations.flatMap((o, i) => (has(o, col) ? [i] : []));
      return owners.length === 1 ? [owners[0], col] : null;
    };
    // Colonnes de chaque table égalées à une colonne d'une autre table (ON et WHERE, conjonctions).
    const regions = [...sel.ons, sel.region("WHERE")].filter(Boolean);
    // Parenthèses qui englobent toute une condition ou tout un conjoint : ON (a = b).
    const bare = (a, b) => {
      while (b - a > 2 && p.isOp(a, "(") && p.matchParen(a, b) === b - 1) { a++; b--; }
      return [a, b];
    };
    for (let [a, b] of regions) {
      [a, b] = bare(a, b);
      const parts = [];
      let depth = 0, from = a, or = false, between = false;
      for (let m = a; m < b; m++) {
        if (p.isOp(m, "(")) depth++;
        else if (p.isOp(m, ")")) depth--;
        else if (depth > 0) continue;
        else if (p.isWord(m, "OR")) or = true;
        else if (p.isWord(m, "BETWEEN")) between = true;
        else if (p.isWord(m, "AND") && between) between = false;
        else if (p.isWord(m, "AND")) {
          parts.push([from, m]);
          from = m + 1;
        }
      }
      if (or) continue;
      parts.push([from, b]);
      for (let [s, e] of parts) {
        [s, e] = bare(s, e);
        const eq = p.t.slice(s, e).findIndex((t, j) => p.isOp(s + j, "="));
        if (eq < 0) continue;
        const left = ref(s, s + eq), right = ref(s + eq + 1, e);
        if (!left || !right || left[0] === right[0]) continue;
        link(left[0], left[1], right[0], right[1]);
      }
    }
    const origins = [], items = [], read = [], types = [];   // items : la liste du SELECT, * développé
    const add = (found, text) => {
      const virtual = !found || (found[2] && computed.has(found[1]));
      const col = virtual ? null : column(relations[found[0]], found[1]);
      origins.push(!col || col.leaf === null ? null : [col.leaf, col.col, col.base]);
      read.push(found);
      types.push(!virtual && col.info ? { ...col.info, notNull: col.info.notNull && !relations[found[0]].padded && !union } : null);
      items.push(text);
    };
    for (const [a, b] of sel.items) {
      if (p.isOp(b - 1, "*") && (b - a === 1 || p.isOp(b - 2, "."))) {
        if (merged.size) {
          if (!keys || b - a !== 1 || sel.items.length > 1) return unread();
          // Colonnes de *, dans l'ordre d'Oracle ; null si deux portent le même nom.
          const names = joinStarColumns(p.src, this.catalogColumns())?.map((c) => c.name.toUpperCase());
          if (!names || names.length !== keys.length || new Set(names).size < names.length) return unread();
          for (const k of names) {
            const owner = merged.get(k) ?? relations.findIndex((o) => has(o, k));
            if (owner < 0) return unread();
            add([owner, k, merged.has(k)], quote(k));
          }
          continue;
        }
        relations.forEach((o, i) => {
          if (b - a === 1 || o.name === key(a)) for (const c of o.cols) add([i, c.key], `${o.text}.${quote(c.key)}`);
        });
        continue;
      }
      add(ref(a, b), p.text(a, b));
    }
    let distinctKeys = null;
    if (distinct) {
      // DISTINCT qui garde la clé primaire de sa table : INSERT accepté. UPDATE et DELETE : sur la
      // table, une sous-requête ou un WITH, si leur WHERE nomme toute la clé (distinctKeys : rangs
      // de ses colonnes) ; sur une vue nommée ou une jointure, jamais (distinctKeys vide). Relevé
      // sous Oracle 23ai.
      const [item] = sel.from;
      const written = item.table !== null && (item.open === null || item.open === undefined) ? unquote(p.t[item.table][1]) : null;
      const named = written !== null && !ctes.has(written.toUpperCase()) && find(this.views, written);
      const pk = tables.length === 1 && tables[0].table?.cons.find((c) => c.type === "P");
      const at = pk ? pk.cols.map((k) => origins.findIndex((o) => o?.[1]?.key === k)) : null;
      if (!at || at.includes(-1)) closed = true;
      else distinctKeys = !named && relations.length === 1 ? at : [];
    }
    if (closed) return { closed, offset, types: union ? this.unionTypes(p, main, keys, ctes) ?? types : types };
    const preserved = this.preservedBy(tables, edges, nullable, apart);
    const selecting = this.preservedBy(tables, edges, nullable, new Map([...apart].filter(([, whole]) => whole)));
    const [only] = relations;
    const sealed = relations.length === 1 && (only.grouped || only.sealed);
    // Clés de regroupement : celles du GROUP BY, ou de la relation regroupée lue seule.
    let groupKeys = null;
    const same = (x, y) => x && y && x[0] === y[0] && x[1] === y[1];
    const ranks = (found) => {
      const at = found.map((x) => read.findIndex((y) => same(x, y)));
      return at.length && !at.includes(-1) ? at : null;
    };
    if (grouped) {
      const [from, to] = sel.region("GROUP", 2);
      groupKeys = ranks(p.splitTop(from, to).map(([a, b]) => ref(a, b)));
    } else if (sealed && only.groupKeys) groupKeys = ranks(only.groupKeys.map((k) => [0, k]));
    // FROM, chaque vue ou sous-requête remplacée par sa requête suivie des rowid de ses tables.
    let from = "", at = sel.clauses.FROM;
    for (const [i, item] of sel.from.entries()) {
      const { source, text, plain } = relations[i];
      if (!source && (plain || item.open === null || item.alias !== null)) continue;
      from += `${p.text(at, item.start)} ${source ? `(${source})` : p.text(item.start, item.after)} ${text} `;
      at = item.alias !== null ? item.alias + 1 : item.after;
    }
    from += p.text(at, p.t.length);
    const rows = `${p.text(0, main)} SELECT ${[...items, ...relations.flatMap((o) => o.rowids)].join(", ")} ${from}`;
    return { tables, preserved: sealed ? only.preserved : preserved, selecting: sealed ? only.preserved : selecting, nullable, full: sides, apart, edges, origins, types,
      grouped, sealed, groupKeys, ordered: sel.clauses.ORDER !== undefined,
      distinct, distinctKeys, flat: main === 0 && !distinct && relations.every((o) => o.plain || (o.leaves.length === 1 && o.leaves[0].table)), rows };
  }

  // Types des colonnes d'une opération ensembliste, relevés sous Oracle : un nombre ne garde que la
  // précision commune à toutes les branches, un texte prend la plus grande taille (CHAR si toutes
  // ont le même). null si une branche n'est pas lue.
  unionTypes(p, main, keys, ctes) {
    const cuts = [main];
    for (let m = main, depth = 0; m < p.t.length; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      else if (depth === 0 && p.isWord(m, "UNION", "INTERSECT", "MINUS", "EXCEPT")) cuts.push(p.isWord(m + 1, "ALL") ? m + 2 : m + 1);
    }
    const ends = cuts.slice(1).map((m) => (p.isWord(m - 1, "ALL") ? m - 2 : m - 1));
    const branches = cuts.map((a, i) => this.readView(p.text(a, ends[i] ?? p.t.length), keys, ctes)?.types);
    if (branches.some((b) => b?.length !== branches[0]?.length || !b)) return null;
    return branches[0].map((first, i) => {
      const cols = branches.map((b) => b[i]?.col);
      const text = (c) => /CHAR/.test(c.type);
      if (!first || cols.some((c) => !c || text(c) !== text(first.col))) return first;
      const same = cols.every((c) => c.type === first.col.type && c.size === first.col.size && c.precision === first.col.precision && c.scale === first.col.scale);
      if (same) return { col: first.col, notNull: false };
      if (first.col.type === "NUMBER") return { col: { ...first.col, precision: null, scale: null }, notNull: false };
      if (first.col.size === null || cols.some((c) => c.size === null)) return first;
      return { col: { ...first.col, type: "VARCHAR2", size: Math.max(...cols.map((c) => c.size)) }, notNull: false };
    });
  }

  // Requêtes WITH d'une vue, lues dans ctes (nom → { body, keys, ctes } : chacune voit les
  // précédentes) ; rang du SELECT principal, null si la forme n'est pas lue.
  withQueries(p, ctes) {
    let k = 1;
    for (;;) {
      if (!["id", "qid"].includes(p.t[k]?.[0])) return null;
      const name = unquote(p.t[k++][1]).toUpperCase();
      let keys = null;
      if (p.isOp(k, "(")) {
        const close = p.matchParen(k, p.t.length);
        if (close === null) return null;
        keys = p.splitTop(k + 1, close).map(([a]) => unquote(p.t[a][1]).toUpperCase());
        k = close + 1;
      }
      const close = p.isWord(k, "AS") && p.isOp(k + 1, "(") ? p.matchParen(k + 1, p.t.length) : null;
      if (close === null) return null;
      const seen = new Map(ctes);
      ctes.set(name, { body: p.text(k + 2, close), keys, ctes: seen });
      k = close + 1;
      if (!p.isOp(k, ",")) return k;
      k++;
    }
  }

  // Feuilles préservées par la clé : d'elles, on atteint toutes les autres par des égalités sur
  // toutes les colonnes d'une clé.
  preservedBy(tables, edges, nullable, apart) {
    const keysOf = (leaf) => (leaf.table ? (leaf.table.cons ?? []).filter((c) => c.type === "P" || c.type === "U").map((c) => c.cols)
      : leaf.keys ? [leaf.keys] : []);
    const joined = (j, col, seen) => edges.some(([a, x, b, y]) => (a === j && x === col && seen.has(b)) || (b === j && y === col && seen.has(a)));
    const reaches = (i) => {
      const seen = new Set([i]);
      for (let more = true; more;) {
        more = false;
        tables.forEach((leaf, j) => {
          if (seen.has(j) || apart.has(j) || !keysOf(leaf).some((cols) => cols.every((col) => joined(j, col, seen)))) return;
          seen.add(j);
          more = true;
        });
      }
      return seen.size === tables.length;
    };
    return tables.map((_, i) => i).filter((i) => !nullable.has(i) && reaches(i));
  }

  // Relation item du FROM d'une vue (readView) : { name, text (écriture), plain (table), leaves
  // (ses feuilles : { table de base, checks (vues WITH CHECK OPTION traversées), fixed (colonnes de
  // jointure d'une telle vue), blocked (lue par une telle vue de jointure), readOnly, why }, table
  // null et keys pour une feuille opaque, dont Oracle ne modifie aucune colonne : triée,
  // dédoublonnée, agrégée, regroupée dans une jointure…), cols ([{ key, leaf (rang dans leaves,
  // null pour une expression), col (colonne de base), base (son nom, pour les égalités), info (voir types) }]),
  // rowids, source (requête d'une vue ou d'une sous-requête, null si laissée telle quelle) }, et les
  // nullable, full, apart, edges, preserved, grouped, sealed de sa requête. null si elle n'est pas lue.
  viewRelation(p, item, rank, ctes) {
    const open = item.open !== null && item.open !== undefined;
    const label = item.alias ?? item.table;
    const name = label === null ? `ORA__S${rank}` : unquote(p.t[label][1]).toUpperCase();
    const text = label === null ? name : p.t[label][1];
    const written = open ? null : unquote(p.t[item.table][1]);
    const none = { nullable: [], full: [], apart: [], edges: [], preserved: [0], grouped: false, sealed: false, groupKeys: null };
    const cte = open || item.schema !== null ? undefined : ctes.get(written.toUpperCase());
    const table = open || cte ? null : find(this.tables, written);
    if (table) {
      return { ...none, name, text, plain: true, leaves: [{ table, checks: [], fixed: [], blocked: false, readOnly: false }],
        cols: table.cols.map((col) => ({ key: col.key, leaf: 0, col, base: col.key, info: { col, notNull: this.notNull(table, col.key) } })), rowids: [`${text}.rowid`], source: null };
    }
    const view = open || cte ? null : find(this.views, written);
    if (!open && !view && !cte) return null;
    const body = open ? p.text(item.open + 1, item.after - 1) : cte ? cte.body : view.text;
    const visible = open ? ctes : cte ? cte.ctes : new Map();
    const keys = view ? view.cols.map((c) => c.key) : cte?.keys ?? this.itemNames(body, visible);
    if (!keys) return null;
    const inner = this.readView(body, keys, visible);
    if (!inner || inner.distinct) return null;
    const info = (i) => (view ? { col: view.cols[i], notNull: view.cols[i].notNull } : inner.types?.[i] ?? null);
    // Une relation triée, fermée, ou regroupée dans une jointure (ses clés : celles du regroupement).
    const many = p.reading().selectOf(item.start)?.from.length !== 1;
    const regrouped = !inner.closed && (inner.grouped || inner.sealed);
    if (inner.closed || inner.ordered || (regrouped && many)) {
      const why = inner.closed ? "qui ne désigne pas les lignes d'une table (agrégat, DISTINCT, opération ensembliste, FETCH…)"
        : inner.ordered ? "triée (ORDER BY)" : "regroupée (GROUP BY)";
      const groupKeys = !inner.closed && !inner.ordered ? inner.groupKeys?.map((i) => keys[i]) ?? null : null;
      return { ...none, name, text, plain: false, leaves: [{ table: null, keys: groupKeys, why, checks: [], fixed: [], blocked: false,
        readOnly: Boolean(view?.readOnly) || Boolean(inner.tables?.some((o) => o.readOnly)) }],
      cols: keys.map((k, i) => ({ key: k, leaf: 0, col: null, base: k, info: info(i) })), rowids: ["NULL"], source: null };
    }
    if (inner.origins.length !== keys.length) return null;
    const rowids = inner.tables.map((_, j) => `ora__rid${j}`);
    const size = keys.length + rowids.length;
    const joined = (j) => inner.edges.flatMap(([a, x, b, y]) => [...(a === j ? [x] : []), ...(b === j ? [y] : [])]);
    const leaves = inner.tables.map((leaf, j) => ({
      ...leaf,
      checks: [...leaf.checks, ...(view?.check ? [{ view, rows: inner.rows, width: keys.length + j, size }] : [])],
      fixed: [...leaf.fixed, ...(view?.check ? joined(j) : [])],
      blocked: leaf.blocked || Boolean(view?.check && inner.tables.length > 1),
      readOnly: leaf.readOnly || Boolean(view?.readOnly),
    }));
    return {
      name, text, plain: false, leaves, source: `WITH ora__w${rank} (${[...keys.map(quote), ...rowids].join(", ")}) AS (${inner.rows}) SELECT * FROM ora__w${rank}`,
      cols: keys.map((k, i) => {
        const [leaf, col, base] = inner.origins[i] ?? [null, null, k];
        return { key: k, leaf, col, base, info: info(i) };
      }),
      rowids: rowids.map((r) => `${text}.${r}`), nullable: [...inner.nullable], full: [...inner.full], apart: [...inner.apart], edges: inner.edges,
      preserved: inner.preserved, grouped: inner.grouped, sealed: inner.sealed, groupKeys: inner.groupKeys?.map((i) => keys[i]) ?? null,
    };
  }

  // Noms (en majuscules) des colonnes d'une sous-requête du FROM ; null si l'un manque.
  itemNames(text, ctes) {
    const p = new Parser(text);
    const main = p.isWord(0, "WITH") ? this.withQueries(p, ctes = new Map(ctes)) : 0;
    const sel = main !== null && p.isWord(main, "SELECT") ? p.selectAt(main) : null;
    if (!sel) return null;
    const columns = (item) => {
      if (item.table === null) return this.itemNames(p.text(item.open + 1, item.after - 1), ctes);
      const name = unquote(p.t[item.table][1]);
      const cte = item.schema === null ? ctes.get(name.toUpperCase()) : undefined;
      if (cte) return cte.keys ?? this.itemNames(cte.body, cte.ctes);
      return (find(this.tables, name) ?? find(this.views, name))?.cols.map((c) => c.key) ?? null;
    };
    const out = [];
    for (const [a, b, alias] of sel.items) {
      if (p.isOp(b - 1, "*")) {
        const shared = joinStarColumns(p.src, this.catalogColumns());
        if (shared && (b - a > 1 || sel.items.length > 1)) return null;
        const names = shared ? shared.map((c) => c.name.toUpperCase())
          : sel.from.filter((item) => b - a === 1 || unquote(p.t[item.alias ?? item.table]?.[1] ?? "").toUpperCase() === unquote(p.t[a][1]).toUpperCase())
            .map(columns);
        if (names.includes(null)) return null;
        out.push(...names.flat());
      } else if (alias) out.push(unquote(alias).toUpperCase());
      else if (["id", "qid"].includes(p.t[b - 1][0])) out.push(unquote(p.t[b - 1][1]).toUpperCase());
      else return null;
    }
    return new Set(out).size === out.length ? out : null;
  }

  // SELECT DISTINCT d'une seule table qui garde sa clé primaire : une ligne de la vue est une
  // ligne de la table, la vue reste modifiable (Oracle 23ai).
  distinctKept(p, sel, ctes) {
    if (sel.from.length !== 1 || sel.from[0].table === null || ctes.has(unquote(p.t[sel.from[0].table][1]).toUpperCase())) return false;
    const table = find(this.tables, unquote(p.t[sel.from[0].table][1]));
    const pk = table?.cons.find((c) => c.type === "P");
    if (!pk) return false;
    const kept = new Set(sel.items.flatMap(([a, b]) => (p.isOp(b - 1, "*") ? table.cols.map((c) => c.key)
      : b - a === 1 || (b - a === 3 && p.isOp(a + 1, ".")) ? [unquote(p.t[b - 1][1]).toUpperCase()] : [])));
    return pk.cols.every((k) => kept.has(k));
  }

  // Fenêtre dans la liste du SELECT, ou agrégat sans GROUP BY : Oracle refuse tout LMD (ORA-01732).
  aggregated(p, sel, grouped = false) {
    if (!grouped && sel.clauses.HAVING !== undefined) return true;
    return sel.items.some(([a, b]) => {
      for (let m = a, depth = 0, inner = null; m < b; m++) {
        if (p.isOp(m, "(")) {
          if (inner === null && p.isWord(m + 1, "SELECT", "WITH")) inner = depth;   // sous-requête : à part
          depth++;
        } else if (p.isOp(m, ")")) {
          depth--;
          if (inner === depth) inner = null;
        } else if (inner === null && p.t[m][0] === "id" &&
            (p.isWord(m, "OVER") || (!grouped && AGGREGATES.has(p.t[m][1].toUpperCase()) && p.isOp(m + 1, "(")))) return true;
      }
      return false;
    });
  }

  // Erreur d'Oracle pour un INSERT, un UPDATE ou un DELETE qui vise les colonnes cols (rangs) d'une
  // vue de jointure, null s'il l'accepte. Oracle 23ai : l'UPDATE d'une table non préservée par la
  // clé n'est vérifié qu'à l'exécution (ORA-30926).
  joinMessage(view, join, verb, cols, selecting = false) {
    const name = (i) => (join.tables[i].table ? join.tables[i].table.key : "la relation");
    const preserved = selecting ? join.selecting : join.preserved;
    const writable = preserved.filter((i) => join.tables[i].table);
    const tables = writable.map(name).join(", ") || "aucune";
    const virtual = (why) => `ORA-01733: virtual column not allowed here - ${why}`;
    const readOnly = "ORA-42399: cannot perform a DML operation on a read-only view";
    const closed = (leaf) => `la vue lit une vue ou une sous-requête ${leaf.why}, ` +
      "dont Oracle ne modifie pas les colonnes : modifiez la table elle-même.";
    const regrouped = "la vue lit une vue ou une sous-requête regroupée (GROUP BY), dont Oracle ne modifie pas les colonnes : " +
      "modifiez la table elle-même.";
    if (verb !== "INSERT" && join.grouped) {
      return "ORA-01732: data manipulation operation not legal on this view - une ligne de cette vue (GROUP BY) " +
        "regroupe plusieurs lignes : modifiez la table elle-même.";
    }
    if (verb === "DELETE") {
      if (writable.length && !join.sealed) return join.tables[writable[0]].readOnly ? readOnly : null;
      const leaf = join.tables.find((o) => o.why);
      return "ORA-01752: cannot delete from view without exactly one key-preserved table - " +
        (join.sealed ? regrouped : leaf ? closed(leaf) : "aucune table de la jointure n'y est préservée par sa clé (chaque autre table doit y être jointe " +
        "sur toute sa clé primaire) : supprimez dans la table elle-même.");
    }
    if (verb === "UPDATE" && join.sealed) return virtual(regrouped);
    const used = [...new Set(cols.map((i) => join.origins[i]?.[0] ?? null))];
    if ((verb === "INSERT" || used.length > 1) && used.some((i) => join.full.has(i))) {
      return virtual("une vue FULL JOIN ne se modifie pas ainsi : modifiez la table elle-même.");
    }
    let target = null;
    for (const i of cols) {                        // dans l'ordre écrit, comme Oracle
      if (!join.origins[i]) {
        return virtual(`${view.cols[i].key} est calculée par la vue : elle ne correspond à aucune colonne d'une table.`);
      }
      const [rank, col] = join.origins[i];
      const leaf = join.tables[rank];
      if (target !== null && rank !== target) {
        return "ORA-01776: cannot modify more than one base table through a join view - les colonnes " +
          `visées viennent de ${[target, rank].map(name).join(" et ")} : une instruction ne modifie qu'une table de la jointure.`;
      }
      if (target !== null) continue;
      target = rank;
      if (verb === "INSERT" && join.tables.length > 1 && !preserved.includes(rank)) {
        return "ORA-01779: cannot modify a column which maps to a non key-preserved table - une ligne de " +
          `${name(rank)} peut apparaître plusieurs fois dans la vue (l'autre table n'est pas jointe sur toute ` +
          `sa clé primaire) ; tables préservées par la clé : ${tables}. Insérez dans ${leaf.table ? name(rank) : "la table"} elle-même.`;
      }
      if (!col && !(verb === "UPDATE" && join.nullable.has(rank) && !join.full.has(rank))) return virtual(closed(leaf));
      if (verb === "UPDATE" && join.nullable.has(rank) && !join.apart.get(rank)) {
        return `ORA-01763: update or delete involves outer joined table - ${name(rank)} est du côté complété de NULL ` +
          "de la jointure externe : modifiez la table elle-même.";
      }
      if (leaf.readOnly) return readOnly;
      if (verb === "INSERT" && (leaf.blocked || (view.check && join.tables.length > 1))) {
        return virtual(`une vue de jointure WITH CHECK OPTION n'accepte pas d'INSERT : insérez dans ${name(rank)} elle-même.`);
      }
    }
    if (verb === "INSERT") return null;
    if (join.full.has(target) && join.apart.get(target)) {
      return virtual("une vue FULL JOIN ne se modifie pas ainsi : modifiez la table elle-même.");
    }
    const linked = (key) => join.tables[target].fixed.includes(key) ||
      (view.check && join.edges.some(([a, x, b, y]) => (a === target && x === key) || (b === target && y === key)));
    const bound = cols.find((i) => linked(join.origins[i][1].key));
    return bound === undefined ? null : virtual(`${view.cols[bound].key} sert à la jointure d'une vue WITH CHECK OPTION : elle ne s'y modifie pas.`);
  }

  // Requête que DISTINCT ou une opération ensembliste rend non modifiable (ORA-01732, même en
  // INSERT) ; une vue simple DISTINCT qui garde la clé primaire reste modifiable (simpleSelect).
  locked(p) {
    return (p.isWord(p.k, "SELECT") && p.isWord(p.k + 1, "DISTINCT", "UNIQUE")) || this.setOperation(p);
  }

  // Requête hiérarchique (CONNECT BY au premier niveau) sur une vue, une requête WITH ou une
  // table dérivée : Oracle déclare ses colonnes nullables (sur des tables, il garde NOT NULL).
  hierarchical(p) {
    let depth = 0, connect = false, copied = false, inFrom = false;
    for (let m = p.k; m < p.end; m++) {
      if (depth === 0 && p.t[m][0] === "id" && /^(FROM|WHERE|START|CONNECT|GROUP|HAVING|ORDER|UNION|INTERSECT|MINUS|FETCH|OFFSET)$/i.test(p.t[m][1])) {
        inFrom = p.isWord(m, "FROM");
      }
      if (!inFrom && !(depth === 0 && p.isWord(m, "CONNECT"))) {
        if (p.isOp(m, "(")) depth++;
        else if (p.isOp(m, ")")) depth--;
        continue;
      }
      if (p.isOp(m, "(")) {
        if (depth === 0 && p.isWord(m - 1, "FROM", "JOIN")) copied = true;
        depth++;
      } else if (p.isOp(m, ")")) depth--;
      else if (depth === 0 && p.isWord(m, "CONNECT") && p.isWord(m + 1, "BY")) connect = true;
      else if (depth === 0 && ["id", "qid"].includes(p.t[m][0]) && (p.isWord(m - 1, "FROM", "JOIN") || p.isOp(m - 1, ",")) &&
          !p.isOp(m + 1, ".") && !find(this.tables, unquote(p.t[m][1]))) copied = true;
    }
    return connect && copied;
  }

  setOperation(p) {
    let depth = 0;
    for (let m = p.k; m < p.end; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      else if (depth === 0 && p.isWord(m, "UNION", "INTERSECT", "MINUS", "EXCEPT")) return true;
    }
    return false;
  }

  // [table, colonne] d'où vient chaque colonne d'un SELECT, null pour une expression :
  // Oracle en reporte le type dans User_Tab_Columns. joined : colonnes de * d'une jointure USING ou
  // NATURAL (joinStarColumns), dont chacune dit de quelle relation elle a le type.
  selectOrigins(p, count, joined = null) {
    const none = new Array(count).fill(null);
    const select = p.k;
    if (!p.accept("SELECT")) return none;
    if (!p.accept("DISTINCT")) p.accept("ALL");
    const first = p.k;
    p.k = Math.min(p.selectAt(select).clauses.FROM ?? p.end, p.end);   // FROM du SELECT, dans la sous-plage
    const items = p.splitTop(first, p.k);
    if (p.done()) return none;
    const sources = [];                         // [nom dans la requête, table]
    const occurrences = [];                     // tables du FROM, dans l'ordre (pour *)
    // FROM de premier niveau (ni sous-requête, ni condition ON) : tables développées par *.
    let depth = 0, inOn = false, inFrom = true;
    for (let m = p.k + 1; m < p.end; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      else if (depth === 0) {
        if (p.isWord(m, "WHERE", "GROUP", "HAVING", "ORDER", "CONNECT", "START", "UNION", "INTERSECT", "MINUS",
          "FETCH", "OFFSET")) inFrom = false;
        else if (p.isWord(m, "ON", "USING")) inOn = true;
        else if (p.isWord(m, "JOIN") || p.isOp(m, ",")) inOn = false;
      }
      if (["id", "qid"].includes(p.t[m][0]) && !p.isOp(m - 1, ".")) {
        const table = find(this.tables, unquote(p.t[m][1]));
        if (table) {
          if (depth === 0 && inFrom && !inOn) occurrences.push(table);
          sources.push([table.key, table]);
          if (m + 1 < p.end && p.t[m + 1][0] === "id") sources.push([p.t[m + 1][1].toUpperCase(), table]);
        }
      }
    }
    // Colonne d'une jointure USING ou NATURAL. Fusionnée par FULL JOIN, elle est calculée (relevé
    // sous Oracle) : un nombre perd sa précision, un texte est un VARCHAR2 de la plus grande
    // taille, sauf deux CHAR de même taille.
    const joinOrigin = ({ name, source, full }) => {
      const columnOf = (relation) => {
        const table = sources.find(([x]) => x === relation.toUpperCase())?.[1];
        const col = table && find(table.cols, name);
        return col ? [table, col] : null;
      };
      const origin = columnOf(source);
      const other = origin && full ? columnOf(full) : null;
      if (!other) return full ? null : origin;
      const [table, col] = origin, left = other[1];
      if (col.type === "NUMBER") return [table, { ...col, precision: null, scale: null }];
      if (col.size === null || (col.type === left.type && col.size === left.size)) return origin;
      return [table, { ...col, type: "VARCHAR2", size: Math.max(col.size, left.size ?? 0) }];
    };
    // * et t.* : une origine par colonne de la table (de chaque table du FROM pour *).
    const expanded = [];
    for (const [a, b] of items) {
      if (b - a === 1 && p.isOp(a, "*")) {
        if (joined) {
          for (const c of joined) expanded.push(joinOrigin(c));
          continue;
        }
        for (const table of occurrences) for (const col of table.cols) expanded.push([table, col]);
      } else if (b - a === 3 && p.isOp(a + 1, ".") && p.isOp(a + 2, "*")) {
        const owner = sources.find(([name]) => name === unquote(p.t[a][1]).toUpperCase());
        if (!owner) return none;
        for (const col of owner[1].cols) expanded.push([owner[1], col]);
      } else {
        expanded.push([a, b]);
      }
    }
    if (expanded.length !== count) return none;
    return expanded.map((item) => {
      if (!item) return null;   // colonne de * dont la relation n'est pas une table de la session
      const [start, b] = item;
      if (typeof start !== "number") return [start, b];   // colonne d'un * développé
      let a = start;
      // CONNECT_BY_ROOT col : le type de la colonne, nullable (troisième élément), comme Oracle.
      const root = p.isWord(a, "CONNECT_BY_ROOT") && b - a >= 2;
      if (root) a++;
      let qualifier = null;
      if (b - a >= 3 && p.isOp(a + 1, ".")) {
        qualifier = p.t[a][1].toUpperCase();
        a += 2;
      }
      const rest = b - a;
      if (rest === 1 || (rest === 2 && ["id", "qid"].includes(p.t[a + 1][0])) ||
          (rest === 3 && p.isWord(a + 1, "AS"))) {
        // Colonne fusionnée : type de la relation qui la donne.
        const merged = qualifier === null && joined?.find((c) => c.merged && c.name.toUpperCase() === unquote(p.t[a][1]).toUpperCase());
        if (merged) return joinOrigin(merged);
        for (const [name, table] of sources) {
          const col = find(table.cols, unquote(p.t[a][1]));
          if (col && (qualifier === null || qualifier === name)) return root ? [table, col, true] : [table, col];
        }
      }
      return null;
    });
  }

  // SELECT colonnes FROM table [alias] [WHERE …] : base d'une vue modifiable.
  simpleSelect(p) {
    const select = p.k;
    if (!p.accept("SELECT")) return null;
    const distinct = p.accept("DISTINCT") || p.accept("UNIQUE");
    const first = p.k;
    p.k = Math.min(p.selectAt(select).clauses.FROM ?? p.end, p.end);   // FROM du SELECT, dans la sous-plage
    if (p.done()) return null;
    const last = p.k;
    const from = p.k;
    p.k++;
    if (p.done() || !["id", "qid"].includes(p.t[p.k][0])) return null;
    const base = find(this.tables, unquote(p.t[p.k][1]));
    if (!base) return null;
    p.k++;
    let alias = base.name;
    if (!p.done() && p.t[p.k][0] === "id") {
      const up = p.t[p.k][1].toUpperCase();
      if (!RESERVED.has(up) &&
          !["JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL", "FETCH", "OFFSET"].includes(up)) {
        alias = p.t[p.k][1];
        p.k++;
      }
    }
    let cond = null;
    if (p.accept("WHERE")) {
      const a = p.k;
      let depth = 0;
      while (!p.done()) {
        if (p.isOp(p.k, "(")) depth++;
        else if (p.isOp(p.k, ")")) depth--;
        else if (depth === 0 && p.peek("ORDER", "BY")) break;
        else if (depth === 0 && ["GROUP", "UNION", "MINUS", "INTERSECT",
          "EXCEPT", "CONNECT", "START", "FETCH", "OFFSET"].some((w) => p.peek(w))) return null;
        p.k++;
      }
      cond = p.text(a, p.k);
    }
    // ORDER BY : sans effet sur la modification de la vue (Oracle 23ai).
    if (p.accept("ORDER", "BY")) {
      for (let depth = 0; !p.done(); p.k++) {
        if (p.isOp(p.k, "(")) depth++;
        else if (p.isOp(p.k, ")")) depth--;
        else if (depth === 0 && p.isWord(p.k, "FETCH", "OFFSET", "UNION", "MINUS", "INTERSECT", "EXCEPT")) return null;
      }
    }
    if (!p.done()) return null;
    // * ou t.* (t : la table ou son alias).
    const star = (last - first === 1 && p.isOp(first, "*")) ||
      (last - first === 3 && p.isOp(first + 1, ".") && p.isOp(first + 2, "*") &&
        [base.name, alias].some((n) => unquote(n).toUpperCase() === unquote(p.t[first][1]).toUpperCase()));
    const cols = star ? [...base.cols] : [];
    if (!star) {
      for (const [start, b] of p.splitTop(first, last)) {
        let a = start;
        if (b - a >= 3 && p.isOp(a + 1, ".")) a += 2;
        const rest = b - a;
        if (!(rest === 1 || (rest === 2 && ["id", "qid"].includes(p.t[a + 1][0])) ||
            (rest === 3 && p.isWord(a + 1, "AS")))) return null;
        const col = find(base.cols, unquote(p.t[a][1]));
        if (!col || cols.includes(col)) return null;
        cols.push(col);
      }
    }
    // DISTINCT : modifiable sous Oracle 23ai si la liste garde la clé primaire (une ligne de la
    // vue est alors une ligne de la table) ; une clé UNIQUE ne suffit pas.
    if (distinct) {
      const pk = base.cons.find((c) => c.type === "P");
      if (!pk || !pk.cols.every((k) => cols.some((c) => c.key === k))) return null;
    }
    return { table: base, alias, cond, cols, star, from };
  }

  viewTriggers(view, simple) {
    const name = quote(view.name);
    const base = quote(simple.table.name);
    const alias = quote(simple.alias);
    const shown = new Map(simple.cols.map((b, i) => [b.key, quote(view.cols[i].name)]));
    // Une colonne de vue perd l'affinité de sa colonne : on la redonne avant de comparer.
    const typed = (col) => (family(col) === "number"
      ? `ORA_TO_NUMBER(NEW.${shown.get(col.key)})`
      : `CAST(NEW.${shown.get(col.key)} AS TEXT)`);
    const cond = simple.cond ? this.translate(simple.cond) : null;
    const found = [
      ...simple.cols.map((b) => `${quote(b.name)} IS OLD.${shown.get(b.key)}`),
      ...(cond ? [`(${cond})`] : []),
    ].join(" AND ");
    const row = `(SELECT ${alias}.rowid FROM ${base} AS ${alias} WHERE ${found} LIMIT 1)`;
    let check = "";
    let after = "";
    if (view.check && cond) {
      const message = raise("ORA-01402: view WITH CHECK OPTION where-clause violation - la ligne écrite " +
        `ne vérifierait pas la condition de la vue ${view.spelling ?? view.name} (WITH CHECK OPTION) : elle n'y serait plus visible.`);
      // Colonne virtuelle : calculée sur les autres valeurs de la ligne écrite.
      const given = simple.table.cols.filter((col) => !col.virtual).map((col) =>
        `${shown.has(col.key) ? typed(col) : col.default ? `(${this.translate(col.default)})` : "NULL"} AS ${quote(col.name)}`);
      const fields = simple.table.cols.map((col) => (col.virtual
        ? `(SELECT ${this.translate(col.virtual, simple.table)} FROM (SELECT ${given.join(", ")}) AS ${alias}) AS ${quote(col.name)}`
        : given.find((f) => f.endsWith(` AS ${quote(col.name)}`))));
      check = `${message} WHERE NOT EXISTS (SELECT 1 FROM (SELECT ${fields.join(", ")}) AS ${alias} WHERE ${cond}); `;
      // En UPDATE, Oracle contrôle la ligne de base (types, CHECK, clés étrangères) avant
      // WITH CHECK OPTION ; en INSERT, WITH CHECK OPTION d'abord.
      const byKey = new Map(simple.cols.map((b) => [b.key, b]));
      for (const c of simple.table.cons) {
        if (c.type !== "R" || c.deferred || !c.cols.every((k) => shown.has(k))) continue;
        const given = c.cols.map((k) => `${typed(byKey.get(k))} IS NOT NULL`).join(" AND ");
        const match = c.cols.map((k, i) => `${quote(c.refcols[i])} = ${typed(byKey.get(k))}`).join(" AND ");
        after += `; ${raise("ORA-02291: integrity constraint violated - parent key not found")} WHERE ${given}` +
          ` AND NOT EXISTS (SELECT 1 FROM ${quote(c.ref)} WHERE ${match})`;
      }
      const same = simple.cols.filter((b) => !b.virtual).map((b) => `${quote(b.name)} IS ${typed(b)}`).join(" AND ");
      after += `; ${message} WHERE NOT EXISTS (SELECT 1 FROM ${base} AS ${alias} WHERE ${same} AND (${cond}))`;
    }
    // Une colonne virtuelle n'est pas écrite : la table la calcule (readDml refuse d'y écrire).
    const written = simple.cols.filter((b) => !b.virtual);
    const cols = written.map((b) => quote(b.name)).join(", ");
    const values = written.map((b) => `NEW.${shown.get(b.key)}`).join(", ");
    const sets = written.map((b) => `${quote(b.name)} = NEW.${shown.get(b.key)}`).join(", ");
    for (const [event, body] of [
      ["INSERT", `${check}INSERT INTO ${base} (${cols}) VALUES (${values})`],
      ["UPDATE", `UPDATE ${base} SET ${sets} WHERE rowid = ${row}${after}`],
      ["DELETE", `DELETE FROM ${base} WHERE rowid = ${row}`],
    ]) {
      this.sql(`CREATE TRIGGER ${this.triggerName(view, event)} INSTEAD OF ${event} ON ${name} BEGIN ${body}; END`);
    }
  }

  dropView(p) {
    const ifExists = p.accept("IF", "EXISTS");
    const name = p.objectName(false, ifExists);
    p.accept("CASCADE", "CONSTRAINTS");
    p.finish();
    const view = name === null ? null : named(this.views, name);
    if (!view) {
      if (ifExists) return;
      fail(this.noTable(name));
    }
    this.sql(`DROP VIEW ${quote(view.name)}`);
    remove(this.views, view);
  }

  dropAllViews() {
    for (const view of this.views) this.sql(`DROP VIEW ${quote(view.name)}`);
    this.views = [];
  }

  // ── Dictionnaire de données ────────────────────────────────────────────────

  notNull(table, key) {
    return table.cons.some((c) => (c.type === "P" || c.notnull) && c.cols.includes(key));
  }

  refreshDictionary() {
    const rows = Object.fromEntries(DICTIONARY.map(([name]) => [name, []]));
    for (const [obj, isTable] of [...this.tables.map((t) => [t, true]), ...this.views.map((v) => [v, false])]) {
      // Noms d'Oracle : entre guillemets tels quels ("MiXeD"), les autres en majuscules.
      const key = obj.name;
      const colName = (k) => find(obj.cols, k)?.name ?? k;
      rows.User_Objects.push([key, isTable ? "TABLE" : "VIEW", obj.invalid ? "INVALID" : "VALID"]);
      rows.Tab.push([key, isTable ? "TABLE" : "VIEW", null]);
      obj.cols.forEach((col, i) => {
        if (obj.undefined) {                      // vue invalide déjà lue : Oracle n'en connaît plus les types
          rows.User_Tab_Columns.push([key, col.name, "UNDEFINED", 0, null, null, "Y", i + 1, null, null]);
          return;
        }
        const required = isTable ? this.notNull(obj, col.key) : col.notNull;
        rows.User_Tab_Columns.push([key, col.name, col.type, dataLength(col),
          col.precision, col.scale, required ? "N" : "Y", i + 1, null, null]);
      });
      if (!isTable) {
        rows.User_Views.push([key, obj.shown ?? obj.text]);
        if (obj.option) {
          rows.User_Constraints.push([obj.option, obj.check ? "V" : "O", key, null,
            null, "ENABLED", "NOT DEFERRABLE", "IMMEDIATE"]);
        }
        continue;
      }
      rows.User_Tables.push([key, "USERS"]);
      for (const c of obj.cons) {
        const cond = c.notnull ? `"${colName(c.cols[0])}" IS NOT NULL` : c.shown ?? c.cond;
        let ref = null;
        if (c.type === "R") {
          for (const x of find(this.tables, c.ref).cons) {
            if ((x.type === "P" || x.type === "U") && sortedKey(x.cols) === sortedKey(c.refcols)) ref = x.name ?? x.key;
          }
        }
        rows.User_Constraints.push([c.name ?? c.key, c.type, key, cond, ref, "ENABLED",
          c.deferrable ? "DEFERRABLE" : "NOT DEFERRABLE", c.deferred ? "DEFERRED" : "IMMEDIATE"]);
        c.cols.forEach((col, i) => {
          rows.User_Cons_Columns.push([c.name ?? c.key, key, colName(col), c.type === "C" ? null : i + 1, null, null]);
        });
      }
      // Index : ceux de CREATE INDEX et ceux des clés qui n'en reprennent pas un.
      for (const ix of this.allIndexes(obj)) {
        const ixName = ix.cons ? ix.cons.name ?? ix.cons.key : ix.name;
        rows.User_Objects.push([ixName, "INDEX", "VALID"]);
        rows.User_Indexes.push([ixName, "NORMAL", key, "TABLE", ix.unique ? "UNIQUE" : "NONUNIQUE", "VALID"]);
        ix.cols.forEach((col, i) => rows.User_Ind_Columns.push([ixName, key, colName(col), i + 1, "ASC"]));
      }
    }
    for (const [name, cols] of DICTIONARY) {
      if (SYNONYMS.includes(name.toUpperCase())) {
        if (this.ownSynonym(name.toUpperCase())) { this.sql(`DROP TABLE IF EXISTS temp.${name}`); continue; }
        this.sql(`CREATE TEMP TABLE IF NOT EXISTS ${name} (${cols.map(quote).join(", ")})`);
      }
      this.sql(`DELETE FROM temp.${name}`);
      for (const row of rows[name]) this.sql(`INSERT INTO temp.${name} VALUES (${row.map(literal).join(", ")})`);
    }
  }

  describe(name) {
    const table = named(this.tables, name);
    const obj = table ?? named(this.views, name) ?? fail(`ORA-04043: object ${name} does not exist`);
    const rows = obj.cols.map((c) => {
      const required = table ? this.notNull(table, c.key) : c.notNull;
      return [c.name, required ? "NOT NULL" : null, displayType(c)];
    });
    return [["Name", "Null?", "Type"], rows];
  }

  // ── État, pour les tests et la notation ────────────────────────────────────

  // Contenu de chaque table : { NOM: lignes }, dans l'ordre d'insertion.
  state() {
    return Object.fromEntries(
      this.tables.map((t) => [t.key, this.rows(`SELECT * FROM ${quote(t.name)} ORDER BY rowid`)]));
  }

  // État noté d'une question LDD/LMD : { OBJET: texte canonique } (voir scripts/session-expect.mjs).
  canonicalState() {
    const today = String(this.rows("SELECT ORA_SYSDATE()")[0][0]).slice(0, 10);
    const rows = (name) => this.rows(`SELECT * FROM ${quote(name)}`)
      .map((row) => row.map((v) => (typeof v === "string" && v.slice(0, 10) === today ? "\x00SYSDATE" : canonCell(v)))
        .join(US))
      .sort()
      .join(RS);
    const objects = {};
    for (const t of this.tables) {
      const cols = t.cols.map((c) => [c.key, displayType(c), this.notNull(t, c.key) ? "N" : "Y"].join(US)).join(RS);
      const keys = [];
      for (const c of t.cons) {
        if (c.type === "P" || c.type === "U") keys.push([c.type, [...c.cols].sort().join(",")].join(US));
        else if (c.type === "R") keys.push(["R", c.cols.join(","), c.ref, c.refcols.join(",")].join(US));
      }
      objects[t.key] = ["TABLE", cols, keys.sort().join(RS), rows(t.name)].join(GS);
    }
    // Une vue invalide (ORA-04063), ou dont une ligne lève une erreur (ORA-01722…), ne se lit pas : elle est
    // notée telle, jamais égale à une vue attendue.
    const viewRows = (v) => {
      try {
        return this.compileError(v) ? "\x00INVALID" : rows(v.name);
      } catch (e) {
        if (!ROW_ERROR.test(e.message)) throw e;
        return `\x00${ROW_ERROR.exec(e.message)[0]}`;
      }
    };
    for (const v of this.views) {
      objects[v.key] = ["VIEW", String(v.cols.length), viewRows(v)].join(GS);
    }
    return objects;
  }

  // Essaie chaque instruction puis l'annule : code d'erreur ORA, ou OK.
  probe(statements) {
    return statements.map((statement) => {
      this.execute("SAVEPOINT ora__probe");
      const r = this.execute(statement);
      this.execute("ROLLBACK TO ora__probe");
      if (r.error === undefined) return "OK";
      const m = /^((?:ORA|SP2|PLS)-[0-9]+)/.exec(r.error);
      return m ? m[1] : "ERREUR";
    });
  }
}
