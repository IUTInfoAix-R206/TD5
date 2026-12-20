// session-parser.js - lecture d'une instruction du LDD : noms, types, options de colonne et de table.

import { schemaPrefixError } from "./oracle-checks.js";
import { RESERVED } from "./oracle-functions.js";
import { SqlReader } from "./query-reading.js";
import { oracleName, unquote } from "./session-names.js";
import { NOT_SIMULATED, fail } from "./session-errors.js";
import { UNTYPED_COLUMN, KEYWORDS } from "./sql-tokens.js";

const words = (text) => new Set(text.trim().split(/\s+/));

const INTEGER_TYPES = ["INTEGER", "INT", "SMALLINT"];
const DECIMAL_TYPES = ["NUMBER", "NUMERIC", "DECIMAL", "DEC"];
const FLOAT_TYPES = ["FLOAT", "REAL", "BINARY_FLOAT", "BINARY_DOUBLE"];
const TEXT_TYPES = ["VARCHAR2", "VARCHAR", "NVARCHAR2", "CHAR", "NCHAR"];

// Lecture séquentielle des jetons d'une instruction.
export class Parser extends SqlReader {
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
        ` - « ${this.t[this.k].text} » inattendu`);
    }
  }

  name(error = "ORA-00904: invalid identifier") {
    if (this.done() || !["id", "qid"].includes(this.t[this.k].kind)) fail(error);
    const kind = this.t[this.k].kind;
    let text = this.t[this.k].text;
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
      fail(schemaPrefixError(this.t[at].text, this.t[at + 2].text, created));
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
    return a < b ? this.src.slice(this.t[a].start, this.t[b - 1].end) : "";
  }

  names() {
    const [a, b] = this.parenthesized();
    return this.splitTop(a, b).map(([x, y]) => {
      if (y - x !== 1 || !["id", "qid"].includes(this.t[x].kind)) fail("ORA-00904: invalid identifier");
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
export function parseType(p, modify = false) {
  if (p.done() || p.t[p.k].kind !== "id") fail(UNTYPED_COLUMN);
  const written = p.t[p.k].upper;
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
      if (m < y && p.t[m].text === "*" && sign > 0) args.push(null);
      else if (m < y && /^[0-9]+$/.test(p.t[m].text)) args.push(sign * Number(p.t[m].text));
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
  } else if (name === "TIMESTAMP") {
    spec.scale = args[0] ?? 6;
    if (spec.scale < 0 || spec.scale > 9) fail("ORA-30088: datetime/interval precision is out of range");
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
export const DEFAULT_STOPS = ["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "REFERENCES", "COLLATE"];
const CASE_WORDS = ["CASE", "WHEN", "THEN", "ELSE", "END", "AND", "OR", "NOT", "IS", "NULL", "IN", "LIKE", "BETWEEN"];
export function defaultEnd(p) {
  let depth = 0;
  let inCase = 0;
  let operand = false;
  for (let m = p.k; m < p.end; m++) {
    const { kind, text, upper } = p.t[m];
    const word = kind === "id" ? upper : null;
    // INTERVAL '1' DAY, INTERVAL '2 03:00' DAY TO MINUTE : un seul opérande, unités comprises.
    const interval = word === "INTERVAL" && !operand && p.t[m + 1]?.kind === "str" ? p.interval(m, p.end) : null;
    if (interval) {
      m = interval.nxt - 1;
      operand = true;
      continue;
    }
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
    const typed = ["DATE", "TIMESTAMP", "INTERVAL"].includes(word) && m + 1 < p.end && p.t[m + 1].kind === "str";
    operand = kind !== "op" ? !CASE_WORDS.includes(word) && !typed : text === ")";
  }
  return p.end;
}

// Élément inattendu dans la définition d'une colonne, à la place d'une contrainte.
// Éléments de colonne valides sous Oracle mais non simulés (état de contrainte, index…).
export const COLUMN_OPTIONS = words("DISABLE ENABLE VALIDATE NOVALIDATE RELY NORELY USING VISIBLE INVISIBLE ENCRYPT DECRYPT");
export function unexpectedInColumn(p) {
  if (!p.done() && p.t[p.k].kind === "id" && COLUMN_OPTIONS.has(p.t[p.k].upper)) {
    fail(`${NOT_SIMULATED}${p.t[p.k].upper} dans la définition d'une colonne`);
  }
  if (p.peek("NOT") && !p.peek("NOT", "NULL") && !p.peek("NOT", "DEFERRABLE")) fail("ORA-02000: missing NULL keyword");
  if (p.peek("PRIMARY") || p.peek("UNIQUE") || p.peek("CHECK") || p.peek("REFERENCES") || p.peek("NOT")) return;
  const { kind, upper } = p.t[p.k];
  if (kind === "id" && !KEYWORDS.has(upper) && !RESERVED.has(upper) &&
      upper !== "IDENTITY") {
    fail("ORA-03062: missing comma or right parenthesis");
  }
  fail(`ORA-03099: unexpected item ${upper} in a column definition`);
}

// Clauses physiques après la liste de colonnes d'un CREATE TABLE (stockage, journalisation,
// compression) : sans effet dans la session, acceptées comme par Oracle ; une autre option
// donne ORA-00922 (ENGINE=InnoDB de MySQL, COLLATE…).
const TABLESPACES = ["USERS", "SYSTEM", "SYSAUX"];
// Options de table valides sous Oracle, non simulées.
const TABLE_OPTIONS = words(`ORGANIZATION ENABLE DISABLE READ RESULT_CACHE ROWDEPENDENCIES NOROWDEPENDENCIES PARTITION
  FLASHBACK INMEMORY NO ROW MAXTRANS`);
const FLAGS = words("LOGGING NOLOGGING NOCOMPRESS CACHE NOCACHE NOPARALLEL MONITORING NOMONITORING");
export function tableClauses(p, beforeAs = false) {
  const integer = (low, high, error) => {
    if (p.done() || !/^[0-9]+$/.test(p.t[p.k].text) || Number(p.t[p.k].text) < low || Number(p.t[p.k].text) > high) {
      fail(error);
    }
    p.k++;
  };
  while (!p.done() && !(beforeAs && p.peek("AS"))) {
    if (p.accept("TABLESPACE")) {
      if (p.done() || !["id", "qid"].includes(p.t[p.k].kind)) fail("ORA-02216: tablespace name expected");
      const name = unquote(p.t[p.k].text).toUpperCase();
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
    } else if (!p.done() && p.t[p.k].kind === "id" && TABLE_OPTIONS.has(p.t[p.k].upper)) {
      fail(`${NOT_SIMULATED}option de table ${p.t[p.k].upper}`);
    } else if (p.accept("DEFAULT", "COLLATION")) {
      fail("ORA-43929: Collation cannot be specified if parameter MAX_STRING_SIZE=STANDARD");
    } else if (p.accept("PARALLEL")) {
      if (p.atOp("(")) fail(`${NOT_SIMULATED}PARALLEL (…)`);
      if (!p.done() && /^[0-9]+$/.test(p.t[p.k].text)) p.k++;
    } else if (!p.done() && p.t[p.k].kind === "id" && FLAGS.has(p.t[p.k].upper)) {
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
export function otherNames(cond, own) {
  const t = new SqlReader(cond).t;
  return t.some(({ kind, text, upper }, m) => {
    if (kind !== "id" && kind !== "qid") return false;
    if (m + 1 < t.length && (t[m + 1].text === "(" || t[m + 1].text === ".")) return false;   // fonction, table.
    if (m + 1 < t.length && kind === "id" && t[m + 1].kind === "str") return false;          // N'x', q'[x]'
    if (m > 0 && t[m - 1].text === ".") return false;
    if (m > 0 && t[m - 1].kind === "id" && t[m - 1].upper === "AS") return false;  // CAST(a AS type)
    const key = kind === "qid" ? text.slice(1, -1) : upper;
    if (kind === "id" && (KEYWORDS.has(key) || RESERVED.has(key) || CONDITION_WORDS.has(key))) return false;
    // La session range les colonnes en majuscules, même entre guillemets (voir #518 n° 11).
    return key.toUpperCase() !== own;
  });
}

// Une session : une base vide au départ, puis run(script) ou execute(instruction).
// Requête sans les parenthèses qui l'entourent.
export function bareQuery(text) {
  const p = new Parser(text);
  let [a, b] = [0, p.t.length];
  while (p.isOp(a, "(") && p.matchParen(a, b) === b - 1) { a++; b--; }
  return p.text(a, b);
}
