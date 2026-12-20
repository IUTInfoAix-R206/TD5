// session-ddl.js - LDD de la session : CREATE, ALTER, DROP et TRUNCATE. Chaque instruction change le catalogue,
// puis en déduit le SQLite ; Session.ddl la valide ou l'annule en entier.

import { schemaOf } from "./error-explain.js";
import { withoutQuotes } from "./name-words.js";
import { checkOracle, doubledSign, schemaPrefixError } from "./oracle-checks.js";
import { AGGREGATES } from "./oracle-functions.js";
import { oracleHeaders, joinStarColumns } from "./oracle-headers.js";
import { TYPES, dateItems, oraTextNum, outputKinds } from "./oracle-types.js";
import { DICTIONARY_KEYS, SYNONYMS, CASE_ONLY, DICTIONARY, sortedKey } from "./session-catalog.js";
import { fail, NOT_SIMULATED, SessionError, ROW_ERROR } from "./session-errors.js";
import { named, find, conditionColumns, family, column, quote, clone, raise } from "./session-names.js";
import {
  COLUMN_OPTIONS, defaultEnd, unexpectedInColumn, parseType, DEFAULT_STOPS, Parser, otherNames, tableClauses,
} from "./session-parser.js";
import { UNTYPED_COLUMN } from "./sql-tokens.js";

// Options d'ALTER TABLE qu'Oracle connaît (non simulées) ; une autre donne ORA-01735.
const ORACLE_ALTER_TABLE = new Set(`RENAME ENABLE DISABLE MOVE READ SHRINK TRUNCATE COMPRESS NOCOMPRESS
  LOGGING NOLOGGING PARALLEL NOPARALLEL CACHE NOCACHE PCTFREE PCTUSED STORAGE ROW SET INMEMORY NO ALLOCATE
  DEALLOCATE UPGRADE`.split(/\s+/));
const IDENT_RE = /^[A-Za-z_À-ɏ][A-Za-z0-9_$#À-ɏ]*$/;
// Nom d'Oracle tel qu'on l'écrit dans une requête : entre guillemets s'il a des minuscules ou une espace.
const oracleName = (name) => (IDENT_RE.test(name) && name === name.toUpperCase() ? name : `"${name}"`);
// Expression donnée à une colonne d'un type qu'Oracle ne convertit pas (une date et un nombre).
const incompatible = (found, col) => fail(`ORA-00932: expression is of data type ${found}, which is incompatible with ` +
  `expected data type ${family(col) === "number" ? "NUMBER" : col.type} - la colonne ${col.key} est de type ${col.type}`);
const checkFamily = (spec, col) => {
  if (spec && col.type !== null && [family(spec), family(col)].sort().join() === "date,number") incompatible(spec.type, col);
};
const remove = (list, item) => list.splice(list.indexOf(item), 1);
// Colonnes virtuelles : fonctions qu'Oracle refuse dans l'expression (ORA-54002) et mots d'une
// expression qui ne sont pas des noms de colonnes.
const IMPURE = new Set(["SYSDATE", "SYSTIMESTAMP", "CURRENT_DATE", "CURRENT_TIMESTAMP", "LOCALTIMESTAMP",
  "USER", "UID", "ROWNUM", "ROWID", "SYS_GUID", "DBTIMEZONE", "SESSIONTIMEZONE", "LEVEL"]);
// Valeurs qu'Oracle refuse (ORA-00976) ou que la page ne simule pas dans un DEFAULT.
const PSEUDO = new Set(["LEVEL", "ROWNUM", "CONNECT_BY_ISLEAF", "CONNECT_BY_ISCYCLE", "PRIOR"]);
const UNSIMULATED_DEFAULT = new Set(["USER", "UID"]);
const EXPRESSION_WORDS = new Set(["AND", "OR", "NOT", "NULL", "IS", "IN", "LIKE", "ESCAPE", "BETWEEN", "CASE",
  "WHEN", "THEN", "ELSE", "END", "DATE", "TIMESTAMP", "INTERVAL", "DAY", "MONTH", "YEAR", "HOUR", "MINUTE",
  "SECOND", "TO", "AS", "FROM", "BOTH", "LEADING", "TRAILING", "TRUE", "FALSE"]);
// Clés d'une expression de colonne virtuelle : exacte (jetons en majuscules, parenthèses
// englobantes retirées, opérandes d'un + ou d'un * de premier niveau triés) et lâche (jetons
// triés, sans parenthèses) pour repérer deux écritures qu'on ne sait pas comparer.
function expressionKeys(p, from = 0, to = p.t.length) {
  const word = ({ kind, text, upper }) => (kind === "id" ? upper : text);
  let [a, b] = [from, to];
  while (b - a >= 2 && p.isOp(a, "(") && p.matchParen(a, b) === b - 1) { a++; b--; }
  const parts = [];
  const ops = new Set();
  let start = a;
  for (let k = a; k < b; k++) {
    if (p.isOp(k, "(")) { k = p.matchParen(k, b) ?? b; continue; }
    if (k > start && ["+", "*", "-", "/", "||"].some((op) => p.isOp(k, op))) {
      ops.add(p.t[k].text);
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

const checkSigns = (text) => {
  const error = doubledSign(new Parser(text));
  if (error) fail(error);
};

export class DdlRunner {
  constructor(session) {
    this.session = session;
    this.db = session.db;
    this.catalog = session.catalog;
    this.database = session.database;
    this.tableWriter = session.tableWriter;
    this.viewReader = session.viewReader;
    this.columnReader = session.columnReader;
  }

  checkFreeName(name) {
    const key = name.toUpperCase();
    if (key === "DUAL" || (DICTIONARY_KEYS.includes(key) && !SYNONYMS.includes(key)) || key.startsWith("ORA__") || key.startsWith("SQLITE_") ||
        named(this.catalog.tables, name) || named(this.catalog.views, name)) {
      fail("ORA-00955: name is already used by an existing object");
    }
    if (find(this.catalog.tables, name) || find(this.catalog.views, name)) fail(`${NOT_SIMULATED}${CASE_ONLY}`);
    // Synonyme masqué par l'objet créé : retiré tout de suite (dans la transaction du LDD), sinon
    // SQLite lirait encore la table temporaire en lisant le nouvel objet.
    const synonym = DICTIONARY.find(([n]) => n.toUpperCase() === key && SYNONYMS.includes(key));
    if (synonym) this.database.sql(`DROP TABLE IF EXISTS temp.${synonym[0]}`);
  }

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
      checkSigns(p.text(a, b));
      // Oracle n'admet pas table.colonne dans un CHECK (ORA-00904 "T"."A").
      for (let m = a; m + 2 < b; m++) {
        if (["id", "qid"].includes(p.t[m].kind) && p.isOp(m + 1, ".") && ["id", "qid"].includes(p.t[m + 2].kind) &&
            !(m > a && p.isOp(m - 1, "."))) {
          const part = (k) => (p.t[k].kind === "qid" ? p.t[k].text.slice(1, -1) : p.t[k].upper);
          if (col) fail("ORA-02438: Column check constraint cannot reference other columns");
          fail(`ORA-00904: "${part(m)}"."${part(m + 2)}": invalid identifier - dans un CHECK, la colonne s'écrit sans le nom de la table`);
        }
      }
      Object.assign(c, { type: "C", cond: p.text(a, b), shown: withoutQuotes(p.text(a, b), this.session.quotedWords ?? new Map()), column: col });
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
    if (!p.done() && p.t[p.k].kind === "id" && COLUMN_OPTIONS.has(p.t[p.k].upper)) {
      fail(`${NOT_SIMULATED}état de contrainte ${p.t[p.k].upper}`);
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
        if (start === p.k || p.isOp(start, "*")) fail("ORA-00936: missing expression");
        const text = p.text(start, p.k);
        checkSigns(text);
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
        checkSigns(col.virtual);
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
          if (end > tail.k && end < q.end && q.t[end].kind === "id" &&
              !DEFAULT_STOPS.includes(q.t[end].upper) && !q.isWord(end, "NOT", "NULL")) {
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
      const untyped = p.done() || !["id"].includes(p.t[p.k].kind) || ["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK",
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
      const parent = own ? null : this.catalog.table(refName);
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

  // Expression d'un DEFAULT : Oracle 23ai la contrôle et la calcule dès la définition, comme un SELECT sans
  // FROM (aucune colonne n'y est connue), puis compare son type, et sa valeur si elle est constante, à la
  // colonne. Un texte donné à une colonne DATE n'est pas contrôlé : il dépend du format de la session.
  checkDefault(col) {
    const text = col.default;
    if (text === null) return;
    const words = new Parser(text);
    for (let k = 0; k < words.t.length; k++) {
      const { kind, upper } = words.t[k];
      if (kind !== "id") continue;
      if (upper === "SELECT") fail("ORA-22818: subquery expressions not allowed here - un DEFAULT est une valeur ou un calcul, sans SELECT");
      if (AGGREGATES.has(upper) && words.isOp(k + 1, "(")) fail("ORA-00934: group function is not allowed here");
      if (PSEUDO.has(upper)) fail("ORA-00976: Specified pseudocolumn or operator not allowed here.");
      if (UNSIMULATED_DEFAULT.has(upper)) fail(`${NOT_SIMULATED}${upper} dans un DEFAULT`);
    }
    const interval = words.isWord(0, "INTERVAL") && words.t[1]?.kind === "str" ? words.interval(0, words.t.length) : null;
    if (interval?.nxt === words.t.length) {
      if (family(col) !== "text") incompatible(`INTERVAL ${words.isWord(2, "YEAR", "MONTH") ? "YEAR TO MONTH" : "DAY TO SECOND"}`, col);
      return;
    }
    const value = this.run(`SELECT ${text}`)?.rows[0][0] ?? null;
    const spec = this.expressionType(text, "dual");
    checkFamily(spec, col);
    if (!spec) this.checkTimestamp(text, "dual", col);
    if (!spec || value === null || value === "") return;
    if (family(col) === "number") {
      if (typeof value !== "number" && family(spec) !== "text") return;
      let number;
      try {
        number = oraTextNum(value);
      } catch {
        fail(`ORA-01722: unable to convert string value to a number - la colonne ${col.key} est numérique : « ${value} » n'est pas un nombre`);
      }
      if (col.type === "NUMBER" && col.precision !== null &&
          Math.round(Math.abs(number) * 10 ** col.scale) >= 10 ** col.precision) {
        fail(`ORA-01438: value ${value} greater than specified precision (${col.precision}, ${col.scale}) for column - ` +
          `la colonne ${col.key} admet au plus ${col.precision - col.scale} chiffre(s) avant la virgule`);
      }
    } else if (family(col) === "text" && col.size !== null && (family(spec) === "text" || Number.isInteger(value))) {
      const written = String(value);
      const size = col.chars || col.type.startsWith("N") ? [...written].length : new TextEncoder().encode(written).length;
      if (size > col.size) fail(`ORA-01401: inserted value too large for column - ${col.key} est limitée à ${col.size}, « ${written} » en demande ${size}`);
    }
  }

  // DEFAULT donné par MODIFY : Oracle enveloppe les erreurs de nom et de type dans ORA-02262.
  checkModifiedDefault(col) {
    try {
      this.checkDefault(col);
    } catch (e) {
      const wrapped = e instanceof SessionError && /^ORA-0*(932|904|30081): ([^]*)$/.exec(e.message);
      if (!wrapped) throw e;
      fail(`ORA-02262: ORA-${wrapped[1]} occurs while type-checking column default value expression - ${wrapped[2]}`);
    }
  }

  // Colonnes virtuelles d'une table déjà créée pour SQLite : l'expression est contrôlée comme une requête sur la
  // table (Oracle le fait après les contraintes), et son type comparé à celui de la colonne.
  checkVirtual(table, added) {
    const known = new Set([...this.session.quoted, ...[table.name, ...table.cols.map((c) => c.name)].map((n) => `"${n}"`)]);
    for (const col of added.filter((c) => c.virtual)) {
      const p = new Parser(col.virtual);
      // Une colonne seule, même entre parenthèses ou précédée d'un + : (n), +n.
      const names = p.t.filter((_, k) => !p.isOp(k, "(", ")", "+"));
      if (names.length === 1 && names[0].kind !== "op") {
        fail("ORA-54016: Invalid column expression was specified - une colonne virtuelle calcule une valeur : elle ne recopie pas une colonne");
      }
      this.run(`SELECT ${col.virtual} FROM ${oracleName(table.name)} WHERE 1 = 0`, known);
      if (col.type === null) fail(`${NOT_SIMULATED}type de la colonne virtuelle ${col.key} : déclarez-le (nom type AS (…))`);
      const spec = this.expressionType(col.virtual, oracleName(table.name));
      checkFamily(spec, col);
      if (!spec) this.checkTimestamp(col.virtual, oracleName(table.name), col);
    }
  }

  // Horodatage (TO_TIMESTAMP, SYSTIMESTAMP…) donné à une colonne numérique : columnType ne le type pas, la
  // requête traduite le lit comme une date.
  checkTimestamp(text, from, col) {
    if (family(col) !== "number") return;
    const schema = schemaOf(this.db);
    schema[TYPES] = this.catalog.oracleTypes(schema);
    const [kind] = outputKinds(this.database.translate(`SELECT ${text} FROM ${from}`, null, schema), schema, ["x"]);
    if (kind === "DATE" || kind === "TIMESTAMP") incompatible(/TIMESTAMP/i.test(text) ? "TIMESTAMP" : "DATE", col);
  }

  // Résultat de la requête d'essai ; null si seul l'affichage de sa valeur (horodatage, intervalle) n'est pas
  // simulé : une définition n'affiche rien, Oracle l'accepte.
  run(query, known = this.session.quoted) {
    try {
      return this.session.asOracle(query, () => query, (message) => this.session.explain(message, query), null, known);
    } catch (e) {
      if (e instanceof SessionError && e.message.startsWith(`${NOT_SIMULATED}l'affichage d`)) return null;
      throw e;
    }
  }

  // Type d'une expression lue sur une table du catalogue, ou sur dual (columnType) ; null s'il n'est pas simulé.
  expressionType(text, from) {
    const q = new Parser(`SELECT ${text} FROM ${from}`);
    const items = this.columnReader.selectItems(q);
    return items ? this.columnReader.columnType(q, items[0], items.sources) : null;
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
        const { kind, text: word, upper } = q.t[k];
        const name = kind === "qid" ? word.slice(1, -1) : kind === "id" ? upper : null;
        if (name === table.name && q.isOp(k + 1, ".") && !q.isOp(k - 1, ".")) {
          text = text.slice(0, q.t[k].start) + text.slice(q.t[k + 1].end);
        }
      }
      col.virtual = text;
    }
    const keys = new Map();
    for (const col of table.cols.filter((c) => c.virtual)) {
      const q = new Parser(col.virtual);
      for (let k = 0; k < q.t.length; k++) {
        const { kind, text, upper } = q.t[k];
        if (kind !== "id" && kind !== "qid") continue;
        const word = kind === "id" ? upper : null;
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
      const listed = this.catalog.tables.includes(table);
      if (!listed) this.catalog.tables.push(table);
      let spec;
      try {
        spec = this.expressionType(col.virtual, oracleName(table.name));
      } finally {
        if (!listed) remove(this.catalog.tables, table);
      }
      // Constante : Oracle donne à la colonne la longueur de sa valeur (AS (1) : 2 octets).
      if (!conditionColumns(table, col.virtual).length) {
        fail(`${NOT_SIMULATED}colonne virtuelle constante (${col.key}) : déclarez une colonne ordinaire avec DEFAULT`);
      }
      if (col.type === null) {
        if (!spec) continue;   // refusé par checkVirtual, après les erreurs de l'expression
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
        if ([...this.catalog.tables, table].some((t) => t.cons.some((x) => x.key === c.key))) {
          fail("ORA-02264: name already used by an existing constraint");
        }
      } else {
        c.key = this.catalog.systemName();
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
        else this.catalog.checkIndexName(c.name ?? c.key);
      } else if (c.type === "R") {
        const refName = c.refName ?? c.ref;
        const parent = refName === table.name ? table : this.catalog.table(refName);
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

  createTable(p) {
    const ifMissing = p.accept("IF", "NOT", "EXISTS");
    const name = p.objectName("user");
    const spelling = p.spelling;
    if (ifMissing && named(this.catalog.tables, name)) return;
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
    for (const col of cols) this.checkDefault(col);
    this.virtualColumns(table, cols);
    this.addConstraints(table, constraints);
    table.created = true;
    this.catalog.tables.push(table);
    this.database.sql(this.tableWriter.tableSql(table, spelling));
    this.checkVirtual(table, cols);
    for (const c of table.cons) {
      // colonne ou fonction inconnue : erreur dès le LDD
      if (c.type === "C" && !c.notnull) this.tableWriter.exists(table, `NOT (${this.database.translateCheck(c.cond, table)})`);
    }
    this.tableWriter.tableTriggers(table);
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
    const r = this.session.asOracle(query, () => query, (message) => this.session.explain(message, query));
    const q = p.sub(a, b);
    const items = this.columnReader.selectItems(q);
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
      const spec = item ? this.columnReader.columnType(q, item, items.sources) : null;
      if (!spec) {
        fail(`${NOT_SIMULATED}CREATE TABLE … AS SELECT : type de la colonne ${key} (déclarez la table, ` +
          "puis faites INSERT INTO … SELECT)");
      }
      if (spec.size === 0 || spec.empty) fail("ORA-01723: zero-length columns are not allowed");
      const { notNull: required, ...type } = spec;
      const col = { key, name: colName, ...(spelling ? { spelling } : {}), default: null, ...type };
      cols.push(col);
      if (required) notNull.push(key);
      if (named.length) this.columnTail(named[i], col, constraints);
    }
    for (const col of cols) this.checkDefault(col);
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
    this.catalog.tables.push(table);
    this.database.sql(this.tableWriter.tableSql(table, spelling));
    this.tableWriter.tableTriggers(table);
    // Conversions implicites des dates (oracle-types.js), comme une requête de la session.
    const schema = schemaOf(this.db);
    schema[TYPES] = this.catalog.oracleTypes(schema);
    this.database.sql(`INSERT INTO ${quote(name)} SELECT * FROM (${this.database.translate(query, null, schema)})`);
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
    const table = this.catalog.table(name);
    const before = clone(table);
    const added = [];
    if (p.accept("ADD")) {
      const cols = [];
      const parts = this.items(p);
      this.typedColumns(parts);
      for (const part of parts) this.element(part, cols, added);
      this.inheritTypes(table, cols, added);
      this.addColumns(table, cols);
      for (const col of cols) this.checkDefault(col);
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
    } else if (!p.done() && ORACLE_ALTER_TABLE.has(p.t[p.k].upper)) {
      fail(`${NOT_SIMULATED}ALTER TABLE … ${p.t[p.k].upper}`);
    } else {
      fail("ORA-01735: invalid ALTER TABLE option" + (p.peek("ALTER")
        ? " - sous Oracle, un type se change par MODIFY (colonne nouveau_type)" : ""));
    }
    this.tableWriter.rebuild(table, before, added);
    // Colonne virtuelle ajoutée : calculée pour les lignes déjà là (déclencheurs de la table).
    const fresh = table.cols.filter((c) => c.virtual && !find(before.cols, c.key));
    const first = table.cols.find((c) => !c.virtual);
    this.checkVirtual(table, fresh);
    if (fresh.length) this.database.sql(`UPDATE ${quote(table.name)} SET ${quote(first.name)} = ${quote(first.name)}`);
  }

  modifyColumn(table, p, added) {
    const col = column(table, p.name());
    if (col.virtual) fail(`${NOT_SIMULATED}MODIFY d'une colonne virtuelle : supprimez-la puis recréez-la`);
    const constraintFirst = ["DEFAULT", "NULL", "NOT", "CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "REFERENCES"]
      .some((w) => p.peek(w));
    if (!p.done() && !constraintFirst) {
      if (this.catalog.readers(table, col.key).length) {
        fail("ORA-54033: column to be modified is used in a virtual column expression");
      }
      const { chars, ...kept } = col;   // la sémantique de taille vient du nouveau type
      const changed = { ...kept, ...parseType(p, true) };
      this.checkTypeChange(table, col, changed);
      delete col.chars;
      Object.assign(col, changed);
    }
    const previous = col.default;
    const nullable = this.columnTail(p, col, added);
    if (col.default !== previous) this.checkModifiedDefault(col);
    if (nullable === true) {
      const existing = table.cons.find((c) => c.notnull && c.cols.length === 1 && c.cols[0] === col.key) ??
        fail("ORA-01451: column to be modified to NULL cannot be modified to NULL");
      remove(table.cons, existing);
    }
  }

  checkTypeChange(table, old, changed) {
    const name = quote(old.name);
    if (!this.tableWriter.exists(table, `${name} IS NOT NULL`)) return;
    if (old.type !== changed.type) fail("ORA-01439: column to be modified must be empty to change datatype");
    if (changed.size !== null && changed.size < old.size &&
        this.tableWriter.exists(table, `length(CAST(${name} AS BLOB)) > ${changed.size}`)) {
      fail("ORA-01441: cannot decrease column length because some value is too big");
    }
    if (changed.type === "TIMESTAMP" && changed.scale < old.scale) {
      fail("ORA-30082: datetime/interval column to be modified must be empty to decrease fractional second or leading field precision");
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
      if (keys.some((k) => this.catalog.readers(table, k).some((c) => !keys.includes(c.key)))) {
        fail("ORA-54031: column to be dropped or modified is used in a virtual column expression");
      }
      if (table.cols.every((c) => c.virtual || keys.includes(c.key))) {
        fail("ORA-54037: table must have at least 1 column that is not virtual");
      }
      for (const c of [...table.cons]) {
        if (!c.cols.some((k) => keys.includes(k))) continue;
        if (c.type === "P" || c.type === "U") {
          const children = this.catalog.referencing(table, c);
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
      for (const key of keys) delete table.columnComments?.[key];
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
      const children = this.catalog.referencing(table, c);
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
      if (child !== table) this.tableWriter.rebuild(child, before, []);
    }
  }

  dropTable(p) {
    const ifExists = p.accept("IF", "EXISTS");
    const name = p.objectName(false, ifExists);
    const cascade = p.accept("CASCADE", "CONSTRAINTS");
    p.accept("PURGE");
    p.finish();
    if (ifExists && (name === null || !named(this.catalog.tables, name))) return;
    const table = this.catalog.table(name);
    const children = this.catalog.referencing(table).filter(([t]) => t !== table);
    if (children.length && !cascade) {
      fail("ORA-02449: unique/primary keys in table referenced by foreign keys");
    }
    this.dropReferences(table, children);
    this.database.sql(`DROP TABLE ${quote(table.name)}`);
    remove(this.catalog.tables, table);
  }

  truncate(p) {
    const table = this.catalog.table(p.objectName());
    p.finish();
    if (this.catalog.referencing(table).some(([t]) => t !== table)) {
      fail("ORA-02266: unique/primary keys in table referenced by enabled foreign keys");
    }
    this.database.sql(`DELETE FROM ${quote(table.name)}`);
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
    if (named(this.catalog.views, target)) fail("ORA-01702: a view is not appropriate here");
    const table = this.catalog.table(target);
    const [a, b] = p.parenthesized();
    const cols = p.splitTop(a, b).map(([x, y]) => {
      if (y - x >= 2 && p.isWord(y - 1, "DESC")) {
        fail(`${NOT_SIMULATED}index en ordre décroissant (DESC) : écrivez la colonne sans DESC`);
      }
      const end = y - x === 2 && p.isWord(y - 1, "ASC") ? y - 1 : y;
      if (end - x !== 1 || !["id", "qid"].includes(p.t[x].kind)) {
        fail(`${NOT_SIMULATED}index sur une expression : indexez des colonnes`);
      }
      return column(table, p.sub(x, end).name()).key;
    });
    if (!p.done()) fail(`${NOT_SIMULATED}options de CREATE INDEX (${p.t[p.k].upper} …)`);
    if (new Set(cols).size !== cols.length) fail("ORA-00957: duplicate column name");
    const key = name.toUpperCase();
    if (ifMissing && this.catalog.tables.some((t) => this.catalog.allIndexes(t).some((ix) => ix.name === name))) return;
    this.catalog.checkIndexName(name);
    if (this.catalog.allIndexes(table).some((ix) => JSON.stringify(ix.cols) === JSON.stringify(cols))) {
      if (ifMissing) return;
      fail("ORA-01408: such column list already indexed");
    }
    const ix = { key, name, cols, unique };
    if (unique) {
      const list = cols.map((k) => quote(find(table.cols, k).name)).join(", ");
      const some = cols.map((k) => `${quote(find(table.cols, k).name)} IS NOT NULL`).join(" OR ");
      if (this.database.rows(`SELECT 1 FROM ${quote(table.name)} WHERE ${some} GROUP BY ${list} HAVING COUNT(*) > 1 LIMIT 1`).length) {
        fail("ORA-01452: cannot CREATE UNIQUE INDEX; duplicate keys found");
      }
    }
    table.indexes = [...(table.indexes ?? []), ix];
    this.database.sql(this.tableWriter.indexSql(table, ix));
    this.tableWriter.tableTriggers(table);
  }

  // DROP INDEX [IF EXISTS] nom : ORA-01418 s'il n'existe pas (rien avec IF EXISTS) ; ORA-02429
  // s'il sert une clé primaire ou UNIQUE.
  dropIndex(p) {
    const ifExists = p.accept("IF", "EXISTS");
    const name = p.objectName(false, ifExists);
    p.finish();
    if (name === null) return;
    for (const table of this.catalog.tables) {
      const ix = this.catalog.allIndexes(table).find((x) => x.name === name);
      const key = ix?.key;
      if (!ix) continue;
      if (ix.cons || table.cons.some((c) => c.index === key)) {
        fail("ORA-02429: cannot drop index used for enforcement of unique/primary key");
      }
      remove(table.indexes, table.indexes.find((x) => x.key === key));
      this.database.sql(`DROP INDEX ${quote(`ora__ix_${key}`)}`);
      this.tableWriter.tableTriggers(table);
      return;
    }
    if (!ifExists) fail("ORA-01418: specified index does not exist");
  }

  createView(p, replace) {
    const ifMissing = p.accept("IF", "NOT", "EXISTS");
    const name = p.objectName(ifMissing ? "role" : "user");
    const spelling = p.spelling;
    const existing = named(this.catalog.views, name);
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
      option = p.t[end - 1].upper;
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
        fail(`ORA-03048: SQL reserved word '${p.t[m].upper}' is not syntactically valid following ` +
          `'${p.before(m)}' - point-virgule oublié : chaque instruction se termine par « ; » avant la suivante.`);
      }
    }
    const body = p.text(start, end);
    const error = checkOracle(body, this.session.quoted, () => schemaOf(this.db));
    if (error) fail(error);
    if (existing) {
      this.database.sql(`DROP VIEW ${quote(existing.name)}`);
      remove(this.catalog.views, existing);
    }

    // Parenthèses superflues autour de la requête (AS (SELECT …)) : la vue s'analyse comme
    // sans elles (colonnes d'origine, vue modifiable) ; son texte reste celui écrit.
    let [a, b] = [start, end];
    while (p.isOp(a, "(") && p.matchParen(a, b) === b - 1) { a++; b--; }
    const simple = this.viewReader.simpleSelect(p.sub(a, b));
    let source = p.text(a, b);
    if (simple?.star) {
      // Oracle fige la liste des colonnes d'un SELECT * à la création de la vue.
      const listed = simple.table.cols.map((c) => quote(c.name)).join(", ");
      source = `SELECT ${listed} ${p.text(simple.from, b)}`;
    }
    const listing = aliases.length ? ` (${aliases.map(quote).join(", ")})` : "";
    // Conversions implicites des dates (oracle-types.js), comme une requête de la session.
    const schema = schemaOf(this.db);
    schema[TYPES] = this.catalog.oracleTypes(schema);
    const query = this.database.translate(source, null, schema);
    this.database.sql(`CREATE VIEW ${quote(spelling)}${listing} AS ${query}`);
    let names;
    let rows;
    try {
      [names, rows] = this.database.sql(`SELECT * FROM ${quote(name)} LIMIT 1`);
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
      const read = this.columnReader.selectItems(p.sub(a, b));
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
      const read = oracleHeaders(source, names, this.catalog.catalogColumns());
      heads = read.length === names.length ? read : names.map((n) => n.toUpperCase());
    }
    const bases = simple && simple.cols.length === names.length ? simple.cols : null;
    // Requête hiérarchique (CONNECT BY au premier niveau) : Oracle déclare ses colonnes nullables.
    const setOp = this.viewReader.setOperation(p.sub(a, b)) || this.viewReader.hierarchical(p.sub(a, b));
    // Lecture de la vue : d'où vient chaque colonne, donc son type et son NOT NULL.
    const lecture = simple ? null : this.viewReader.readView(p.text(a, b), heads.map((h) => h.toUpperCase()));
    const read = lecture?.closed ? null : lecture;
    const types = lecture?.types?.length === names.length ? lecture.types : [];
    // FULL JOIN : selectOrigins en type la colonne commune. Vue de plusieurs tables dans le FROM : lui aussi.
    const joined = read?.flat && !read.full.size ? read : null;
    const origins = joined?.origins.length === names.length
      ? joined.origins.map((o) => o && [joined.tables[o[0]].table, o[1]])
      : this.viewReader.selectOrigins(p.sub(a, b), names.length, joinStarColumns(p.text(a, b), this.catalog.catalogColumns()));
    const outer = this.viewReader.outerTables(p.text(a, b));
    const dates = dateItems(query, schema);
    // Expression : type déduit comme pour CREATE TABLE … AS SELECT (columnType), sans NOT NULL ; mais +c et
    // (c) gardent celui de la colonne, clé primaire comprise (relevé sous Oracle).
    const q = p.sub(a, b);
    const items = this.columnReader.selectItems(q);
    const computed = (i) => {
      if (!items?.[i]) return null;
      try {
        const bare = this.columnReader.bareColumn(q, items[i], items.sources);
        if (bare) return bare;
        const spec = this.columnReader.columnType(q, items[i], items.sources);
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
      else if (origin) col = { ...origin[1], notNull: !setOp && !padded && !origin[2] && this.catalog.notNull(origin[0], origin[1].key) };
      else if (!setOp && (spec = computed(i))) col = spec;
      // Expression qui rend une date (MAX(d), TRUNC(d), d + 1…) : DATE, comme Oracle.
      else if (dates?.length === names.length && dates[i]) col = { type: "DATE", size: null, precision: null, scale: null };
      // Sans colonne d'origine : type déduit de la 1re ligne (deduced : ignoré par oracleTypes).
      else if (typeof value === "string") col = { type: "VARCHAR2", size: 4000, precision: null, scale: null, deduced: true };
      else col = { type: "NUMBER", size: null, precision: null, scale: null, deduced: true };
      return Object.assign(col, { key: heads[i].toUpperCase(), name: heads[i], spelling: colName, default: null });
    });
    const optionKey = check || readOnly ? option ?? this.catalog.systemName() : null;
    const view = {
      key: name.toUpperCase(), name, spelling, text: body, shown: withoutQuotes(body, this.session.quotedWords ?? new Map()), cols, virtual: !bases && origins.includes(null),
      locked: !(simple && bases) && this.viewReader.locked(p.sub(a, b)),
      check, readOnly, option: optionKey,
      base: simple && bases ? bases : null,     // colonnes de la table, dans l'ordre de la vue
      baseTable: simple && bases ? simple.table.key : null,
    };
    this.catalog.views.push(view);
    if (readOnly) {
      const message = raise("ORA-42399: cannot perform a DML operation on a read-only view");
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        this.database.sql(`CREATE TRIGGER ${this.tableWriter.triggerName(view, event)} INSTEAD OF ${event}` +
          ` ON ${quote(name)} BEGIN ${message}; END`);
      }
    } else if (simple && bases) {
      this.tableWriter.viewTriggers(view, simple);
    }
    // Sinon, vue non modifiable par la page (jointure, DISTINCT sans la clé, GROUP BY, opération
    // ensembliste…) : créée, WITH CHECK OPTION compris ; son LMD est refusé (explain).
  }

  dropView(p) {
    const ifExists = p.accept("IF", "EXISTS");
    const name = p.objectName(false, ifExists);
    p.accept("CASCADE", "CONSTRAINTS");
    p.finish();
    const view = name === null ? null : named(this.catalog.views, name);
    if (!view) {
      if (ifExists) return;
      fail(this.catalog.noTable(name));
    }
    this.database.sql(`DROP VIEW ${quote(view.name)}`);
    remove(this.catalog.views, view);
  }

  // COMMENT ON TABLE nom IS 'texte' ou COMMENT ON COLUMN nom.colonne IS 'texte', lu après COMMENT :
  // { path : noms séparés par des points, onColumn, text }.
  readComment(p) {
    if (!p.accept("ON")) fail("ORA-02000: missing ON keyword");
    const onColumn = p.accept("COLUMN");
    if (!onColumn && !p.accept("TABLE")) {
      fail("ORA-32594: invalid object category for COMMENT command - TABLE (aussi pour une vue) ou COLUMN attendu");
    }
    const noTable = "ORA-00903: invalid table name";
    const path = [p.name(noTable)];
    while (path.length < (onColumn ? 3 : 2) && p.atOp(".")) {
      p.k++;
      path.push(p.name(noTable));
    }
    if (onColumn && path.length === 1) fail(`${noTable} - une colonne s'écrit table.colonne`);
    if (!p.accept("IS")) fail("ORA-02000: missing IS keyword");
    if (p.done() || p.t[p.k].kind !== "str") {
      fail("ORA-02000: missing  keyword - un commentaire est un texte entre apostrophes ('' pour l'effacer)");
    }
    const literal = p.t[p.k++].text;
    // Oracle range les octets de la chaîne nationale (deux par caractère) : le commentaire est illisible.
    if (/^N/i.test(literal)) fail(`${NOT_SIMULATED}COMMENT ON … IS N'…' : écrivez le texte sans N ('…')`);
    if (!p.done()) {
      const { kind, text } = p.t[p.k];
      const what = { str: `ORA-03046: string ${text}`, qid: `ORA-03049: SQL keyword '${text.slice(1, -1)}'` }[kind];
      fail(what ? `${what} is not syntactically valid following '${p.before(p.k)}'` : p.notValid(p.k));
    }
    const text = literal.slice(1, -1).replace(/''/g, "'");
    return { path, onColumn, text };
  }

  comment({ path, onColumn, text }) {
    const [name, col] = onColumn ? path.slice(-2) : [path[path.length - 1]];
    if (path.length > (onColumn ? 2 : 1)) fail(schemaPrefixError(`"${path[0]}"`, `"${name}"`, false));
    if (name === "DUAL" || this.catalog.isDictionary(name)) fail(`ORA-41900: missing COMMENT privilege on "SYS"."${name}"`);
    const obj = named(this.catalog.tables, name) ?? named(this.catalog.views, name) ?? fail(this.catalog.noTable(name));
    // '' efface le commentaire. Rangé sur l'objet, pas sur la colonne : une vue ou un CREATE TABLE … AS
    // copie les colonnes de sa source, dont Oracle ne reprend pas les commentaires.
    if (onColumn) obj.columnComments = { ...obj.columnComments, [column(obj, col).key]: text || null };
    else obj.comment = text || null;
  }

  dropAllViews() {
    for (const view of this.catalog.views) this.database.sql(`DROP VIEW ${quote(view.name)}`);
    this.catalog.views = [];
  }
}
