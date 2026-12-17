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
// Limite connue : SQLite contrôle l'unicité ligne à ligne, Oracle en fin d'instruction ;
// « UPDATE T SET cle = cle + 1 » peut donc être refusé (ORA-00001) à tort, et, à travers
// une vue WITH CHECK OPTION, l'unicité est contrôlée avant la condition de la vue.
// Limite connue : un nombre rangé sans TO_CHAR dans une colonne de texte prend le format
// SQLite (« 0.5 », « 1.0 ») et non celui d'Oracle (« .5 », « 1 »).
//
//   const session = new Session(SQL);   // SQL : module renvoyé par initSqlJs
//   session.run(script);                // [{ sql, cols, rows } | { sql, error }]
//   session.state();                    // { TABLE: lignes }
//   session.close();

import {
  Rewriter, sqliteColumns, TOKEN_RE, checkOracle, setupOracle, translateOracle,
  scalarHeader, scalarMessage, schemaPrefixError, UNTYPED_COLUMN, KEYWORDS, oracleHeaders,
} from "./oracle-compat.js";
import { runOracle } from "./oracle-run.js";
import { dateItems, rewriteBlankPadded, rewriteDateOperands, TYPES } from "./oracle-types.js";
import { canonCell } from "./canon.js";
import { explainError, explainStrict, schemaOf } from "./error-explain.js";
import { readDml } from "./oracle-dml.js";
import { collect } from "./execute.js";
import { RESERVED } from "./oracle-functions.js";
import { readQuery } from "./query-reading.js";

const DUAL = { key: "DUAL", name: "DUAL", cols: [{ key: "DUMMY", name: "DUMMY", type: "VARCHAR2", size: 1, precision: null, scale: null }] };
const NOT_SIMULATED = "non simulé : ";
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
      text = text.slice(1, -1);
      if (!IDENT_RE.test(text)) fail(error);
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
export class Session {
  constructor(SQL) {
    this.db = new SQL.Database();
    setupOracle(this.db);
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
      stmt = this.db.prepare(text);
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
    this.statement = statement;   // pour explain, appelé aussi par les LDD
    try {
      const result = this.dispatch(statement);
      if (result) [out.cols, out.rows] = result;
    } catch (e) {
      if (!(e instanceof SessionError)) throw e;
      out.error = e.message;
      if (e.interrupted) out.interrupted = true;
    }
    return out;
  }

  dispatch(statement) {
    if (COMMAND_START.test(statement)) {
      const m = /^DESC(?:RIBE)?\s+(\S+?)\s*;?$/i.exec(statement);
      if (m) return this.describe(m[1].startsWith('"') ? unquote(m[1]) : m[1].toUpperCase());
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
    } else if (p.accept("ALTER")) {
      if (p.accept("TABLE")) return this.ddl(() => this.alterTable(p), p);
      if (p.accept("SESSION")) return null;
      if (p.done() || !ORACLE_ALTER.has(p.t[p.k][1].toUpperCase())) fail("ORA-00940: invalid ALTER command");
    } else if (p.accept("DROP")) {
      if (p.accept("TABLE")) return this.ddl(() => this.dropTable(p));
      if (p.accept("VIEW")) return this.ddl(() => this.dropView(p));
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
  asOracle(statement, prepare, explain) {
    const r = runOracle(this.db, statement, {
      known: this.quoted,
      prepare,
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
      // DEFERRABLE : colonne de User_Constraints, mais mot réservé de SQLite.
      let sql = statement;
      for (const [kind, text, a, b] of [...tokens.t].reverse()) {
        if (kind === "id" && text.toUpperCase() === "DEFERRABLE") sql = `${sql.slice(0, a)}[${text}]${sql.slice(b)}`;
      }
      return sql;
    };
    const { cols, rows } = this.asOracle(statement, prepare, (message) => this.explain(message, statement));
    return [cols, rows];
  }

  dml(statement) {
    const form = readDml(statement, (name) => find(this.tables, name)?.cols.map((c) => c.key) ?? null);
    if (form.error) {
      if (form.table && !find(this.tables, form.table) && !find(this.views, form.table)) fail(this.noTable(form.table));
      fail(form.error);
    }
    if (form.multi) return this.multiInsert(statement, form.multi);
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
      if (verb === "INSERT") sql = this.viewDefaults(sql, find(this.views, target)) ?? sql;
      this.begin();
      return sql;
    };
    this.asOracle(statement, prepare, (message) => this.explain(message, statement, verb, target, p));
    return null;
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
    if (close === null || !p.isWord(close + 1, "VALUES") || !p.isOp(close + 2, "(")) return null;
    const end = p.matchParen(close + 2, p.t.length);
    if (end === null) return null;
    const named = new Set(p.splitTop(k + 1, close).map(([a, b]) => unquote(p.t[b - 1][1]).toUpperCase()));
    // Colonnes de base relues dans le catalogue : la table a pu être recréée depuis la vue.
    const table = find(this.tables, view.baseTable);
    if (!table) return null;
    const added = view.cols.map((c, i) => [c, find(table.cols, view.base[i].key)])
      .filter(([c, b]) => !named.has(c.key) && b && b.default !== null);
    if (!added.length) return null;
    const at = (m) => p.t[m][2];
    return sql.slice(0, at(close)) + added.map(([c]) => `, ${quote(c.name)}`).join("") +
      sql.slice(at(close), at(end)) + added.map(([, b]) => `, (${b.default})`).join("") + sql.slice(at(end));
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
        if (!find(this.tables, name) && !find(this.views, name)) fail(this.noTable(name));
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
    this.begin();
    this.sql("SAVEPOINT ora__multi");
    try {
      run(`CREATE TEMP TABLE ora__src AS ${this.translate(source)}`, null);
      let index = 0;
      for (const { when, intos } of branches) {
        let where = "";
        if (when === "ELSE") where = ` WHERE ${chosen()} = 0`;
        else if (when !== null) where = first ? ` WHERE ${chosen()} = ${++index}` : ` WHERE ${when}`;
        for (const { table, columns, values } of intos) {
          const select = this.translate(`SELECT ${values ?? "*"} FROM ora__src${where}`);
          run(`INSERT INTO ${table}${columns === null ? "" : ` (${columns})`} ${select}`, table);
        }
      }
      this.sql("DROP TABLE temp.ora__src");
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
    this.revalidate(statement);
    return null;
  }

  // Message SQLite → erreur Oracle, avec une explication en français (error-explain.js pour
  // tout ce qui ne dépend pas du catalogue de la session). statement : instruction d'origine.
  explain(message, statement = null, verb = null, target = null, p = null) {
    if (/^(ORA|SP2|PLS)-/.test(message)) return message;
    // Appel direct (panneau des objets, LDD) : le message peut nommer l'enveloppe d'une vue.
    message = scalarMessage(message, statement ?? this.statement ?? "");
    const table = target ? find(this.tables, target) : null;
    let m = /^UNIQUE constraint failed: (.+)$/.exec(message);
    if (m) {
      const parts = m[1].split(",").map((x) => x.trim().split("."));
      const owner = find(this.tables, parts[0][0]);
      const cols = parts.map((x) => x[x.length - 1].toUpperCase());
      const keys = sortedKey(cols);
      const constraint = (owner ? owner.cons : [])
        .find((c) => (c.type === "P" || c.type === "U") && sortedKey(c.cols) === keys);
      const what = constraint?.type === "U" ? "UNIQUE" : "de clé primaire";
      return `ORA-00001: unique constraint${constraint ? ` (${constraint.name ?? constraint.key})` : ""} violated - ` +
        `une ligne de ${owner ? owner.name : parts[0][0].toUpperCase()} a déjà cette valeur de ` +
        `(${cols.map((k) => (owner ? find(owner.cols, k)?.name : null) ?? k).join(", ")}) : une contrainte ${what} n'admet pas de doublon.`;
    }
    if (message.includes("FOREIGN KEY constraint failed")) {
      let parent = verb === "DELETE";
      if (verb === "UPDATE" && table) {
        const referenced = this.referencing(table).flatMap(([, c]) => c.refcols);
        const list = p.t.slice(p.k).map(([, text]) => text.toUpperCase());
        const where = list.indexOf("WHERE");
        const changed = where >= 0 ? list.slice(0, where) : list;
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
      const join = view?.join && p ? this.joinMessage(view, verb, p) : null;
      if (join) return join;
      if (verb === "INSERT" && view?.virtual) return `ORA-01733: virtual column not allowed here -${simulated}`;
      return `ORA-01732: data manipulation operation not legal on this view -${simulated}`;
    }
    const invalid = this.invalidView(message, statement ?? this.statement ?? "");
    if (invalid) return invalid;
    return explainError(statement ?? this.statement ?? null, message, () => schemaOf(this.db));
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
  // schema (avec ses TYPES) : conversions implicites des dates aussi (rewriteDateOperands).
  translate(sql, table = null, schema = null) {
    const translated = schema ? rewriteDateOperands(translateOracle(sql), schema) : translateOracle(sql);
    return rewriteBlankPadded(translated, this.charColumns(table ? [table] : undefined));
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
      Object.assign(c, { type: "C", cond: p.text(a, b), column: col });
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
      } else if (p.peek("GENERATED") || p.peek("AS")) {
        fail(`${NOT_SIMULATED}colonne ${p.peek("AS") || !p.text(p.k, p.end).toUpperCase().includes("IDENTITY")
          ? "virtuelle" : "identité"} : déclarez une colonne ordinaire`);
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
    let inherited = false;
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
      if (kinds[i] === "inherited" && q.isWord(q.k + 1, "AS", "GENERATED")) inherited = true;
    }
    if (invalid) throw invalid;
    if (inherited) {
      fail(`${NOT_SIMULATED}colonne virtuelle sans type : déclarez son type`);
    }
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
        "NOT", "NULL", "DEFAULT", "REFERENCES", "VISIBLE", "INVISIBLE"].some((w) => p.peek(w));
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
    for (const col of cols.filter((c) => c.type === null)) {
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
    // Valeur stockée d'une colonne : NUMBER(p, s) arrondi, CHAR complété par des espaces.
    const stored = (col) => {
      const value = `NEW.${quote(col.name)}`;
      if (family(col) === "number" && col.type === "NUMBER" && col.scale !== null) {
        return `CASE WHEN typeof(${value}) IN ('integer', 'real') THEN ORA_ROUND(${value}, ${col.scale}) ELSE ${value} END`;
      }
      if (col.size !== null && (col.type === "CHAR" || col.type === "NCHAR")) {
        const [length, target] = padding(col, value);
        return `CASE WHEN ${length} < ${col.size} THEN ORA_RPAD(${value}, ${target}, ' ') ELSE ${value} END`;
      }
      return value;
    };
    // Aliasée du nom de la table : un CHECK peut écrire t.col.
    const row = `(SELECT ${table.cols.map((col) => `${stored(col)} AS ${quote(col.name)}`).join(", ")}) AS ${name}`;
    for (const event of ["INSERT", "UPDATE"]) {
      const trigger = this.triggerName(table, event);
      const checker = this.triggerName(table, `${event}_CONTROLES`);
      const self = "rowid = NEW.rowid";
      const checks = [];
      const body = [];
      for (const col of table.cols) {
        const c = quote(col.name);
        const kind = col.type;
        const value = `NEW.${c}`;
        if (family(col) === "number") {
          checks.push(`${raise(`ORA-01722: invalid number - la colonne ${col.key} est numérique : ` +
            "la valeur doit être un nombre, pas un texte")} WHERE typeof(${value}) = 'text'`);
          if (kind === "NUMBER" && col.scale !== null) {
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
          if (kind === "CHAR" || kind === "NCHAR") {
            const [now, target] = padding(col, c);
            body.push(`UPDATE ${name} SET ${c} = ORA_RPAD(${c}, ${target}, ' ')` +
              ` WHERE ${self} AND ${now} < ${col.size}`);
          }
        }
      }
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
        checks.push(`${raise(message)} WHERE NEW.${quote(key)} IS NULL`);
      }
      for (const c of table.cons) {
        if (c.type === "C" && !c.notnull) {
          checks.push(`${raise(`ORA-02290: check constraint (${c.name ?? c.key}) violated - la ligne ne vérifie ` +
            `pas la condition CHECK (${c.cond})`)} WHERE EXISTS` +
            ` (SELECT 1 FROM ${row} WHERE NOT (${this.translate(c.cond, table)}))`);
        } else if (c.type === "U" && c.cols.length > 1) {
          // Oracle : (A, NULL) deux fois viole l'unicité ; SQLite l'accepte.
          const same = c.cols.map((k) => `${quote(k)} IS NEW.${quote(k)}`).join(" AND ");
          const some = c.cols.map((k) => `NEW.${quote(k)} IS NOT NULL`).join(" OR ");
          body.push(`${raise(`ORA-00001: unique constraint (${c.name ?? c.key}) violated - une ligne de ${table.name} ` +
            `a déjà ces valeurs de (${c.cols.map((k) => find(table.cols, k)?.name ?? k).join(", ")}) : une contrainte UNIQUE n'admet pas de doublon`)} WHERE (${some}) AND EXISTS` +
            ` (SELECT 1 FROM ${name} WHERE rowid <> NEW.rowid AND ${same})`);
        }
      }
      this.sql(`DROP TRIGGER IF EXISTS ${checker}`);
      if (checks.length) this.sql(`CREATE TRIGGER ${checker} BEFORE ${event} ON ${name} BEGIN ${checks.join("; ")}; END`);
      this.sql(`DROP TRIGGER IF EXISTS ${trigger}`);
      if (body.length) this.sql(`CREATE TRIGGER ${trigger} AFTER ${event} ON ${name} BEGIN ${body.join("; ")}; END`);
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
    for (const c of added) {
      if (c.notnull || c.type === "P") {
        for (const key of c.cols) {
          if (this.exists(table, `${quote(key)} IS NULL`)) {
            if (!find(before.cols, key)) fail("ORA-01758: table must be empty to add mandatory (NOT NULL) column");
            fail(c.type === "P" ? "ORA-01449: column contains NULL values; cannot alter to NOT NULL"
              : "ORA-02296: cannot enable - null values found");
          }
        }
      } else if (c.type === "C") {
        if (this.exists(table, `NOT (${this.translate(c.cond, table)})`)) {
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
    this.addConstraints(table, constraints);
    table.created = true;
    this.tables.push(table);
    this.sql(this.tableSql(table, spelling));
    for (const c of table.cons) {
      // colonne ou fonction inconnue : erreur dès le LDD
      if (c.type === "C" && !c.notnull) this.exists(table, `NOT (${this.translate(c.cond, table)})`);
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
    const r = this.asOracle(query, () => query);
    const q = p.sub(a, b);
    const items = this.selectItems(q);
    const named = elements.filter((_, i) => kinds[i] !== "constraint");
    if (named.length && named.length !== r.cols.length) fail("ORA-01730: invalid number of column names specified");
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
        // La session range les noms en majuscules (#518 n° 11) : un alias "Nom" n'est pas simulé.
        if (item.alias !== item.alias.toUpperCase()) {
          fail(`${NOT_SIMULATED}CREATE TABLE … AS SELECT : nom de colonne entre guillemets en minuscules "${item.alias}"`);
        }
        colName = item.alias;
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
      if (cols.some((c) => c.key === key)) fail("ORA-00957: duplicate column name");
      const spec = item ? this.columnType(q, item, items.sources) : null;
      if (!spec) {
        fail(`${NOT_SIMULATED}CREATE TABLE … AS SELECT : type de la colonne ${key} (déclarez la table, ` +
          "puis faites INSERT INTO … SELECT)");
      }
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
  // session (dictionnaire) ou une jointure USING ou NATURAL (le type d'une colonne de jointure
  // vient sous Oracle de la table de droite).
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
    for (let m = region[0], depth = 0; m < region[1]; m++) {
      depth += (p.isOp(m, "(") ? 1 : 0) - (p.isOp(m, ")") ? 1 : 0);
      if (depth === 0 && p.isWord(m, "USING", "NATURAL")) return null;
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
    const items = [];
    const expand = (list) => {
      for (const s of list) {
        for (const col of s[1].cols) items.push({ origin: [s[1], col, s[2]], column: col, alias: null });
      }
    };
    for (const [x, y] of p.splitTop(first, query.first)) {
      if (y - x === 1 && p.isOp(x, "*")) {
        expand(sources);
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
    for (const [alias, table, outer] of sources) {
      const col = find(table.cols, unquote(p.t[x][1]));
      if (col && (qualifier === null || qualifier === alias)) return [table, col, outer];
    }
    return null;
  }

  // Type que donne Oracle 23ai à une colonne de CREATE TABLE … AS (relevé sous Oracle) : une
  // colonne recopie son type (et son NOT NULL déclaré, pas celui d'une clé primaire ni du côté
  // complété d'une jointure externe) ; CAST donne son type ; un nombre : NUMBER ; 'abc' :
  // CHAR de sa taille en octets ; SYSDATE, TO_DATE, date ± nombre : DATE ; COUNT, SUM, AVG,
  // calcul sur des nombres : NUMBER ; MAX, MIN, UPPER, LOWER : le type de leur argument ; NVL,
  // COALESCE sur des textes : VARCHAR2 de la plus grande taille (NULL ignoré) ; a || b : CHAR
  // si tout est CHAR, sinon VARCHAR2, de la somme des tailles. NULL seul : ORA-01723. Une
  // fonction ne garde pas le NOT NULL. Autre chose : null (non simulé).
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
    const infer = (x, y) => {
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
      if (parts.length > 1) {
        const types = parts.map(([u, v]) => infer(u, v));
        if (!types.every(isText)) return null;
        const size = types.reduce((n, t) => n + t.size, 0);
        return { type: types.every((t) => t.type === "CHAR") ? "CHAR" : "VARCHAR2", size, precision: null, scale: null };
      }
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
        const types = operands.map(([u, v]) => infer(u, v));
        if (types.some((t) => !t)) return null;
        const families = types.map((t) => family(t));
        if (families.every((f) => f === "number")) return NUMBER;
        if (operands.length === 2 && families[0] === "date" && families[1] === "number" && ops[0] !== "*" && ops[0] !== "/") return DATE;
        if (operands.length === 2 && families[0] === "number" && families[1] === "date" && ops[0] === "+") return DATE;
        if (operands.length === 2 && families.every((f) => f === "date") && ops[0] === "-") return NUMBER;
        return null;
      }
      // -x : un calcul, NUMBER sans précision ni NOT NULL (relevé sous Oracle) ; +x : non simulé.
      if (y - x >= 2 && p.isOp(x, "-")) return family(infer(x + 1, y) ?? {}) === "number" ? NUMBER : null;
      const [kind, text] = p.t[x];
      if (y - x === 1) {
        if (kind === "num") return NUMBER;
        if (kind === "str") {
          const length = new TextEncoder().encode(text.slice(1, -1).replace(/''/g, "'")).length;
          if (!length) fail("ORA-01723: zero-length columns are not allowed");
          return { type: "CHAR", size: length, precision: null, scale: null };
        }
        if (p.isWord(x, "NULL")) fail("ORA-01723: zero-length columns are not allowed");
        if (p.isWord(x, "SYSDATE", "CURRENT_DATE")) return DATE;
        return null;
      }
      if (kind !== "id" || !p.isOp(x + 1, "(") || p.matchParen(x + 1, y) !== y - 1) return null;
      const fn = text.toUpperCase();
      const args = p.splitTop(x + 2, y - 1);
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
        // Oracle tronque un texte plus long que la taille du CAST : non simulé dans ce cas.
        if (family(spec) === "text" && !(p.isWord(u, "NULL") && as === u + 1)) {
          const inner = infer(u, as);
          if (!isText(inner) || inner.size > spec.size || spec.chars) return null;
        }
        return plain(spec);
      }
      if (fn === "TO_DATE") return DATE;
      if (["COUNT", "SUM", "AVG"].includes(fn)) return NUMBER;
      if ((fn === "NVL" || fn === "COALESCE") && args.length >= 2) {
        const types = args.filter(([u, v]) => !(v - u === 1 && p.isWord(u, "NULL"))).map(([u, v]) => infer(u, v));
        if (!types.length || types.some((t) => !t)) return null;
        if (types.every((t) => family(t) === "number")) return NUMBER;
        if (types.every((t) => family(t) === "date" && t.type === "DATE")) return DATE;
        if (!types.every(isText)) return null;
        return { type: "VARCHAR2", size: Math.max(...types.map((t) => t.size)), precision: null, scale: null };
      }
      if (["MAX", "MIN", "UPPER", "LOWER"].includes(fn) && args.length === 1) {
        let [u, v] = args[0];
        if ((fn === "MAX" || fn === "MIN") && p.isWord(u, "DISTINCT")) u++;
        const t = infer(u, v);
        // UPPER et LOWER d'un nombre ou d'une date : texte de taille calculée par Oracle.
        if (fn === "UPPER" || fn === "LOWER") return t && family(t) === "text" ? plain(t) : null;
        return t ? plain(t) : null;
      }
      return null;
    };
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
  }

  modifyColumn(table, p, added) {
    const col = column(table, p.name());
    const constraintFirst = ["DEFAULT", "NULL", "NOT", "CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "REFERENCES"]
      .some((w) => p.peek(w));
    if (!p.done() && !constraintFirst) {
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
      table.cols = table.cols.filter((c) => !keys.includes(c.key));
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
      throw e;
    }
    if (!aliases.length) {
      for (const col of names) {
        if (/:[0-9]+$/.test(col)) fail("ORA-00957: duplicate column name");
        if (!IDENT_RE.test(col)) fail("ORA-00998: must name this expression with a column alias");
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
    const setOp = this.setOperation(p.sub(a, b));
    const origins = this.selectOrigins(p.sub(a, b), names.length);
    const outer = this.outerTables(p.text(a, b));
    const dates = dateItems(query, schema);
    const cols = names.map((colName, i) => {
      const value = rows.length ? rows[0][i] : null;
      const origin = bases ? [simple.table, bases[i]] : origins[i];
      let col;
      // Opération ensembliste : Oracle déclare ses colonnes nullables.
      // Côté complété de NULL d'une jointure externe : colonne nullable.
      if (origin) col = { ...origin[1], notNull: !setOp && !outer.has(origin[0].key) && this.notNull(origin[0], origin[1].key) };
      // Expression qui rend une date (MAX(d), TRUNC(d), d + 1…) : DATE, comme Oracle.
      else if (dates?.length === names.length && dates[i]) col = { type: "DATE", size: null, precision: null, scale: null };
      // Sans colonne d'origine : type déduit de la 1re ligne (deduced : ignoré par oracleTypes).
      else if (typeof value === "string") col = { type: "VARCHAR2", size: 4000, precision: null, scale: null, deduced: true };
      else col = { type: "NUMBER", size: null, precision: null, scale: null, deduced: true };
      return Object.assign(col, { key: heads[i].toUpperCase(), name: heads[i], spelling: colName, default: null });
    });
    const optionKey = check || readOnly ? option ?? this.systemName() : null;
    const view = {
      key: name.toUpperCase(), name, spelling, text: body, cols, virtual: !bases && origins.includes(null),
      locked: !(simple && bases) && this.locked(p.sub(a, b)),
      check, readOnly, option: optionKey,
      base: simple && bases ? bases : null,     // colonnes de la table, dans l'ordre de la vue
      baseTable: simple && bases ? simple.table.key : null,
      join: simple ? null : this.joinView(p.text(a, b), origins),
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

  // Requête que DISTINCT ou une opération ensembliste rend non modifiable (ORA-01732, même en
  // INSERT) ; une vue simple DISTINCT qui garde la clé primaire reste modifiable (simpleSelect).
  // Vue de jointure : tables préservées par la clé (toute autre table de la jointure y est
  // reliée par l'égalité de toutes les colonnes d'une de ses clés, et n'est pas du côté
  // complété de NULL d'une jointure externe) et table d'origine de chaque colonne. null si la
  // forme n'est pas lue (une seule table, sous-requête du FROM, table répétée, NATURAL, USING,
  // FULL ou CROSS JOIN, regroupement) : la page garde alors son message « non simulé ».
  joinView(text, origins) {
    const p = new Parser(text);
    if (!p.isWord(0, "SELECT")) return null;
    const sel = p.selectAt(0);
    if (!sel || sel.from.length < 2 || ["GROUP", "HAVING", "FETCH", "OFFSET", "CONNECT", "START"]
      .some((c) => sel.clauses[c] !== undefined)) return null;
    const occurrences = [];
    const nullable = new Set();
    for (const [i, item] of sel.from.entries()) {
      if (item.open !== null && item.open !== undefined) return null;
      const table = find(this.tables, unquote(p.t[item.table][1]));
      if (!table || occurrences.some((o) => o.table === table)) return null;
      const name = item.alias !== null ? unquote(p.t[item.alias][1]).toUpperCase() : table.key;
      occurrences.push({ table, name });
      if (i === 0) continue;
      for (let m = sel.from[i - 1].after; m < item.start; m++) {
        if (p.isWord(m, "NATURAL", "FULL", "CROSS")) return null;
        // LEFT ou RIGHT suivi de OUTER ou JOIN (pas la fonction LEFT( d'une condition).
        const outer = p.isWord(m + 1, "OUTER", "JOIN");
        if (outer && p.isWord(m, "LEFT")) nullable.add(i);
        if (outer && p.isWord(m, "RIGHT")) for (let j = 0; j < i; j++) nullable.add(j);
      }
      if (p.isWord(item.after, "USING") || p.isWord(item.after + 1, "USING")) return null;
    }
    // Colonnes de chaque table égalées à une colonne d'une autre table (ON et WHERE, conjonctions).
    const bound = occurrences.map(() => new Set());
    const ref = (a, b) => {
      if (b - a === 3 && p.isOp(a + 1, ".")) {
        const i = occurrences.findIndex((o) => o.name === unquote(p.t[a][1]).toUpperCase());
        const col = unquote(p.t[a + 2][1]).toUpperCase();
        return i >= 0 && occurrences[i].table.cols.some((c) => c.key === col) ? [i, col] : null;
      }
      if (b - a !== 1 || !["id", "qid"].includes(p.t[a][0])) return null;
      const col = unquote(p.t[a][1]).toUpperCase();
      const owners = occurrences.flatMap((o, i) => (o.table.cols.some((c) => c.key === col) ? [i] : []));
      return owners.length === 1 ? [owners[0], col] : null;
    };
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
        bound[left[0]].add(left[1]);
        bound[right[0]].add(right[1]);
      }
    }
    const keyed = occurrences.map(({ table }, i) => (table.cons ?? [])
      .some((c) => (c.type === "P" || c.type === "U") && c.cols.every((k) => bound[i].has(k))));
    const preserved = new Set(occurrences
      .filter((o, i) => !nullable.has(i) && keyed.every((ok, j) => ok || j === i))
      .map((o) => o.table.key));
    // Tableau, pas Set : le catalogue est copié par JSON (clone) avant chaque LDD.
    return { preserved: [...preserved], origins: origins.map((o) => (o ? o[0].key : null)) };
  }

  // Erreur d'Oracle pour un INSERT, un UPDATE ou un DELETE à travers une vue de jointure, ou
  // null quand Oracle l'accepterait (la page ne le simule pas). Oracle 23ai : l'UPDATE d'une
  // seule table n'est vérifié qu'à l'exécution.
  joinMessage(view, verb, p) {
    const { preserved, origins } = view.join;
    const tables = preserved.join(", ") || "aucune";
    if (verb === "DELETE") {
      return preserved.length ? null : "ORA-01752: cannot delete from view without exactly one key-preserved table - " +
        "aucune table de la jointure n'y est préservée par sa clé (chaque autre table doit y être jointe " +
        "sur toute sa clé primaire) : supprimez dans la table elle-même.";
    }
    const cols = this.dmlColumns(p, verb, view);
    if (!cols || cols.some((i) => origins[i] === null)) return null;
    const used = [...new Set(cols.map((i) => origins[i]))];
    if (used.length > 1) {
      return "ORA-01776: cannot modify more than one base table through a join view - les colonnes " +
        `visées viennent de ${used.join(" et ")} : une instruction ne modifie qu'une table de la jointure.`;
    }
    if (verb !== "INSERT") return null;
    if (!preserved.includes(used[0])) {
      return "ORA-01779: cannot modify a column which maps to a non key-preserved table - une ligne de " +
        `${used[0]} peut apparaître plusieurs fois dans la vue (l'autre table n'est pas jointe sur toute ` +
        `sa clé primaire) ; tables préservées par la clé : ${tables}. Insérez dans ${used[0]} elle-même.`;
    }
    if (view.check) {
      return "ORA-01733: virtual column not allowed here - une vue de jointure WITH CHECK OPTION " +
        `n'accepte pas d'INSERT : insérez dans ${used[0]} elle-même.`;
    }
    return null;
  }

  // Colonnes de la vue que vise un INSERT (liste ou toutes) ou que change un UPDATE (SET),
  // par leur position dans la vue ; null si la liste ne se lit pas.
  dmlColumns(p, verb, view) {
    const index = (name) => view.cols.findIndex((c) => c.key === unquote(name).toUpperCase());
    if (verb === "INSERT") {
      let k = 2;
      if (p.isOp(k + 1, ".")) k += 2;
      k++;
      if (!p.isOp(k, "(")) return view.cols.map((_, i) => i);
      const close = p.matchParen(k, p.t.length);
      if (close === null) return null;
      const found = p.t.slice(k + 1, close).filter((t) => t[0] === "id" || t[0] === "qid").map((t) => index(t[1]));
      return found.includes(-1) ? null : found;
    }
    if (verb !== "UPDATE") return null;
    const set = p.t.findIndex((t, m) => p.isWord(m, "SET"));
    if (set < 0) return null;
    let end = p.t.length, depth = 0;
    for (let m = set + 1; m < p.t.length; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      else if (depth === 0 && p.isWord(m, "WHERE", "RETURNING")) { end = m; break; }
    }
    const found = [];
    for (const [a, b] of p.splitTop(set + 1, end)) {
      const eq = p.t.slice(a, b).findIndex((t, j) => p.isOp(a + j, "="));
      if (eq < 0) return null;
      // colonne, alias.colonne ou (colonne, …) : le nom qui ne précède pas un point.
      for (let m = a; m < a + eq; m++) {
        if (["id", "qid"].includes(p.t[m][0]) && !p.isOp(m + 1, ".")) found.push(index(p.t[m][1]));
      }
    }
    return found.includes(-1) ? null : found;
  }

  locked(p) {
    return (p.isWord(p.k, "SELECT") && p.isWord(p.k + 1, "DISTINCT", "UNIQUE")) || this.setOperation(p);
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
  // Oracle en reporte le type dans User_Tab_Columns.
  selectOrigins(p, count) {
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
    // * et t.* : une origine par colonne de la table (de chaque table du FROM pour *).
    const expanded = [];
    for (const [a, b] of items) {
      if (b - a === 1 && p.isOp(a, "*")) {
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
    return expanded.map(([start, b]) => {
      if (typeof start !== "number") return [start, b];   // colonne d'un * développé
      let a = start;
      let qualifier = null;
      if (b - a >= 3 && p.isOp(a + 1, ".")) {
        qualifier = p.t[a][1].toUpperCase();
        a += 2;
      }
      const rest = b - a;
      if (rest === 1 || (rest === 2 && ["id", "qid"].includes(p.t[a + 1][0])) ||
          (rest === 3 && p.isWord(a + 1, "AS"))) {
        for (const [name, table] of sources) {
          const col = find(table.cols, unquote(p.t[a][1]));
          if (col && (qualifier === null || qualifier === name)) return [table, col];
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
        else if (depth === 0 && ["GROUP", "ORDER", "UNION", "MINUS", "INTERSECT",
          "EXCEPT", "CONNECT", "START", "FETCH", "OFFSET"].some((w) => p.peek(w))) return null;
        p.k++;
      }
      cond = p.text(a, p.k);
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
      const fields = simple.table.cols.map((col) => `${shown.has(col.key) ? typed(col) : "NULL"} AS ${quote(col.name)}`);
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
      const same = simple.cols.map((b) => `${quote(b.name)} IS ${typed(b)}`).join(" AND ");
      after += `; ${message} WHERE NOT EXISTS (SELECT 1 FROM ${base} AS ${alias} WHERE ${same} AND (${cond}))`;
    }
    const cols = simple.cols.map((b) => quote(b.name)).join(", ");
    const values = simple.cols.map((b) => `NEW.${shown.get(b.key)}`).join(", ");
    const sets = simple.cols.map((b) => `${quote(b.name)} = NEW.${shown.get(b.key)}`).join(", ");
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
        rows.User_Views.push([key, obj.text]);
        if (obj.option) {
          rows.User_Constraints.push([obj.option, obj.check ? "V" : "O", key, null,
            null, "ENABLED", "NOT DEFERRABLE", "IMMEDIATE"]);
        }
        continue;
      }
      rows.User_Tables.push([key, "USERS"]);
      for (const c of obj.cons) {
        const cond = c.notnull ? `"${colName(c.cols[0])}" IS NOT NULL` : c.cond;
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
        if (c.type === "P" || c.type === "U") rows.User_Objects.push([c.name ?? c.key, "INDEX", "VALID"]);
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
    // Une vue invalide (ORA-04063) ne se lit pas : elle est notée telle, jamais égale à une vue attendue.
    for (const v of this.views) {
      objects[v.key] = ["VIEW", String(v.cols.length), this.compileError(v) ? "\x00INVALID" : rows(v.name)].join(GS);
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
