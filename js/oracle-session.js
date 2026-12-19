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

import { joinStarColumns, oracleHeaders } from "./oracle-headers.js";
import { checkOracle } from "./oracle-checks.js";
import { scalarMessage } from "./oracle-scalar.js";
import { UNTYPED_COLUMN, KEYWORDS } from "./sql-tokens.js";
import { setupOracle } from "./oracle-install.js";
import { runOracle } from "./oracle-run.js";
import { dateItems, outputKinds, TYPES } from "./oracle-types.js";
import { canonCell } from "./canon.js";
import { explainError, explainStrict, schemaOf } from "./error-explain.js";
import { readDml } from "./oracle-dml.js";
import { AGGREGATES } from "./oracle-functions.js";
import { readQuery, SqlReader } from "./query-reading.js";
import { quoteNames, withoutQuotes } from "./name-words.js";
import { readExpression } from "./expression-reading.js";
import { resultTypes, copyOf } from "./result-types.js";
import { NOT_SIMULATED, SessionError, fail, unique } from "./session-errors.js";
import { COMMAND_START, splitScript } from "./session-script.js";
import {
  quote, unquote, displayType, family, find, named, column, conditionColumns, raise,
} from "./session-names.js";
import { ViewReader } from "./session-views.js";
import { Catalog, DICTIONARY, DICTIONARY_KEYS, SYNONYMS, CASE_ONLY, sortedKey } from "./session-catalog.js";
import {
  Parser, parseType, DEFAULT_STOPS, defaultEnd, COLUMN_OPTIONS, unexpectedInColumn, tableClauses, otherNames,
  bareQuery,
} from "./session-parser.js";
import { Database } from "./session-database.js";
import { TableWriter } from "./session-tables.js";
import { Dictionary } from "./session-dictionary.js";

const DUAL = { key: "DUAL", name: "DUAL", cols: [{ key: "DUMMY", name: "DUMMY", type: "VARCHAR2", size: 1, precision: null, scale: null }] };
// Calculées par Oracle dès la compilation quand leurs arguments sont constants.
const CONSTANT_CALLS = ["UPPER", "LOWER", "INITCAP", "TRIM", "LTRIM", "RTRIM", "SUBSTR", "LPAD", "RPAD", "REPLACE", "CONCAT",
  "TO_CHAR", "LENGTH", "INSTR", "ROUND", "TRUNC", "ABS", "MOD", "POWER", "SIGN", "CEIL", "FLOOR", "SQRT", "TO_NUMBER", "NVL", "COALESCE"];
const DUPLICATE_SET = "ORA-00957: duplicate column name - une colonne ne reçoit qu'une valeur dans SET.";
const NO_VIEW_DEFAULT = "ORA-32575: Explicit column default is not supported for modifying views - DEFAULT ne s'écrit " +
  "pas à travers une vue : ne nommez pas la colonne, ou modifiez la table elle-même.";

// Options d'ALTER TABLE qu'Oracle connaît (non simulées) ; une autre donne ORA-01735.
const ORACLE_ALTER_TABLE = new Set(`RENAME ENABLE DISABLE MOVE READ SHRINK TRUNCATE COMPRESS NOCOMPRESS
  LOGGING NOLOGGING PARALLEL NOPARALLEL CACHE NOCACHE PCTFREE PCTUSED STORAGE ROW SET INMEMORY NO ALLOCATE
  DEALLOCATE UPGRADE`.split(/\s+/));
// Objets d'ALTER qu'Oracle connaît (non simulés) ; un autre mot donne ORA-00940.
const ORACLE_ALTER = new Set(`VIEW INDEX SEQUENCE USER TRIGGER PROCEDURE FUNCTION PACKAGE SYSTEM DATABASE
  TABLESPACE SYNONYM TYPE MATERIALIZED ROLE PROFILE PLUGGABLE CLUSTER DIMENSION JAVA LIBRARY OPERATOR OUTLINE
  ROLLBACK RESOURCE DISKGROUP AUDIT FLASHBACK INDEXTYPE`.split(/\s+/));
const IDENT_RE = /^[A-Za-z_À-ɏ][A-Za-z0-9_$#À-ɏ]*$/;

const [US, RS, GS] = ["\x1f", "\x1e", "\x1d"];   // séparateurs de canon.js
// Doublon de clé primaire ou UNIQUE (ORA-00001).
// UPDATE ou DELETE à travers une vue DISTINCT dont le WHERE ne nomme pas toute la clé primaire.
const distinctKeys = (names) => "ORA-01732: data manipulation operation not legal on this view - Oracle 23ai ne " +
  `modifie (UPDATE, DELETE) une vue DISTINCT que si le WHERE nomme toute sa clé primaire (${names.join(", ")}) : ` +
  "ajoutez-la au WHERE, ou modifiez la table elle-même.";
const distinctNested = "ORA-01732: data manipulation operation not legal on this view - Oracle 23ai ne modifie " +
  "(UPDATE, DELETE) jamais une vue DISTINCT qui lit une vue ou une jointure : modifiez la table elle-même.";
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
// Colonne recopiée d'une table ou d'une vue : son type, et son NOT NULL s'il est déclaré (pas celui d'une
// clé primaire, ni du côté complété d'une jointure externe : relevé sous Oracle). Dans une vue, le
// dictionnaire confond NOT NULL déclaré et clé primaire de la table de base : null.
function recopiedColumn([table, col, outer]) {
  const declared = () => table.cons.some((c) => c.notnull && c.cols[0] === col.key);
  const notNull = outer ? false : table.cons ? declared() : col.notNull ? null : false;
  return notNull === null ? null : { ...copyOf(col), notNull };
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
    this.catalog = new Catalog(this.db);
    this.viewReader = new ViewReader(this.catalog);
    this.database = new Database(this.db, this.catalog);
    this.tableWriter = new TableWriter(this.catalog, this.database);
    this.dictionary = new Dictionary(this.catalog, this.database);
    this.database.sql("PRAGMA legacy_alter_table = ON");
    // Noms écrits entre guillemets avec des minuscules ("Tq", "Col") dans un CREATE ou un ALTER
    // réussi : la session les connaît ensuite avec cette casse (checkOracle, known).
    this.quoted = new Set();
    this.inTransaction = false;
    for (const [name, cols] of DICTIONARY) {
      this.database.sql(`CREATE TEMP TABLE ${name} (${cols.map(quote).join(", ")})`);
    }
    this.database.sql("PRAGMA foreign_keys = ON");
  }

  // Tables et vues de la session, en lecture : panneau du bac à sable, notation, tests.
  get tables() { return this.catalog.tables; }
  get views() { return this.catalog.views; }
  // Texte SQLite exécuté tel quel ; garde-fous partagés par les instructions d'un script.
  sql(text) { return this.database.sql(text); }
  set spent(budget) { this.database.spent = budget; }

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
    const { sql, words } = quoteNames(statement, this.catalog.names());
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

  dispatch(statement) {
    if (COMMAND_START.test(statement)) {
      // Nom entre guillemets : espaces admises ("d e") ; guillemet non fermé : SP2-0312.
      const m = /^DESC(?:RIBE)?\s+("[^"]+"|[^\s"]+?)\s*;?$/i.exec(statement);
      if (m) return this.dictionary.describe(m[1].startsWith('"') ? unquote(m[1]) : m[1].toUpperCase());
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
          this.database.sql(`ROLLBACK TO ${quote(name.toUpperCase())}`);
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
      this.database.sql(`SAVEPOINT ${quote(name.toUpperCase())}`);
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
      if (p.done() || !ORACLE_ALTER.has(p.t[p.k].upper)) fail("ORA-00940: invalid ALTER command");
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
      fail(`SP2-0734: unknown command beginning « ${p.t[0].text} »`);
    }
    return fail(NOT_SIMULATED + p.t.slice(0, 3).map(({ text }) => text).join(" ").toUpperCase());
  }

  // ── Transactions ───────────────────────────────────────────────────────────

  begin() {
    if (!this.inTransaction) {
      this.database.sql("BEGIN");
      this.inTransaction = true;
    }
  }

  commit() {
    if (this.inTransaction) {
      try {
        this.database.sql("COMMIT");
      } catch (e) {
        this.database.sql("ROLLBACK");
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
      this.database.sql("ROLLBACK");
      this.inTransaction = false;
      this.refreshViews();
    }
    return null;
  }

  // Le dictionnaire est une table de la base : une annulation y défait aussi la revalidation
  // d'une vue, qu'Oracle garde. On le réécrit d'après le catalogue.
  refreshViews() {
    if (this.catalog.views.length) this.dictionary.refreshDictionary();
  }

  block(p) {
    p.expect("BEGIN");
    if (!(p.end > 1 && p.isOp(p.end - 1, ";") && p.isWord(p.end - 2, "END"))) {
      fail("ORA-06550: PLS-00103 - un bloc se termine par « END; »");
    }
    const bodyEnd = p.end - 2;
    const body = p.t.slice(p.k, bodyEnd).map(({ upper }) => upper).join(" ");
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
        fail(`${NOT_SIMULATED}${p.t[a].upper} dans un bloc PL/SQL` +
          " (seuls LMD et contrôle de transaction le sont)");
      }
    }
    this.begin();
    this.database.sql("SAVEPOINT ora__block");
    try {
      for (const [a, b] of statements) {
        if (p.isWord(a, "NULL")) continue;
        this.dispatch(p.text(a, b));
        if (!this.inTransaction) {            // COMMIT ou ROLLBACK : le travail suivant repart de là
          this.begin();
          this.database.sql("SAVEPOINT ora__block");
        }
      }
    } catch (e) {
      if (this.inTransaction) {
        try {
          this.database.sql("ROLLBACK TO ora__block");
          this.database.sql("RELEASE ora__block");
          this.refreshViews();
        } catch {
          this.rollback();
        }
      }
      throw e;
    }
    this.database.sql("RELEASE ora__block");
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
      columns: this.catalog.catalogColumns(),
      explain,
      spent: this.database.spent,
      chars: () => this.catalog.charColumns(),
      types: (schema) => this.catalog.oracleTypes(schema),
    });
    if (r.error) fail(r.error, r.interrupted);
    this.revalidate(statement);
    return r;
  }

  query(statement) {
    const prepare = () => {
      const tokens = new SqlReader(statement);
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
    const form = readDml(statement, (name) => find(this.catalog.tables, name)?.cols.map((c) => c.key) ?? null,
      (name) => this.virtualOf(name));
    if (form.error) {
      if (form.table && !find(this.catalog.tables, form.table) && !find(this.catalog.views, form.table)) fail(this.catalog.noTable(form.table));
      fail(form.error);
    }
    if (form.multi) return this.multiInsert(statement, form.multi);
    form.sql = this.withoutUpdateOrder(form.sql);
    const through = this.viewDml(statement, form.sql);
    if (through !== undefined) return through;
    let verb = null, target = null, p = null;
    const prepare = () => {
      p = new Parser(form.sql);
      verb = p.t[0].upper;
      let sql = form.sql;
      p.k = 1;
      if (verb === "INSERT") {
        if (!p.accept("INTO")) fail("ORA-00925: missing INTO keyword");
      } else if (verb === "DELETE") {
        if (!p.accept("FROM")) sql = `DELETE FROM ${sql.slice(p.t[0].end)}`;   // FROM est facultatif sous Oracle
      }
      const named = p.k;
      if (p.atOp("(")) {
        fail(`${NOT_SIMULATED}LMD sur une requête entre parenthèses (vue en ligne, hors programme) : modifiez la ` +
          "table elle-même (DELETE FROM t WHERE …), ou créez une vue (CREATE VIEW) et modifiez-la.");
      }
      target = p.objectName();
      if ((verb === "UPDATE" || verb === "DELETE") && !p.done() && p.t[p.k].kind === "id" &&
          !["SET", "WHERE", "AS", "RETURNING"].includes(p.t[p.k].upper)) {
        // « UPDATE table alias » : SQLite exige AS.
        sql = `${p.src.slice(0, p.t[named].end)} AS ${p.src.slice(p.t[p.k].start)}`;
        if (verb === "DELETE" && named === 1) sql = `DELETE FROM ${sql.slice(p.t[0].end)}`;
      }
      if (this.catalog.isDictionary(target)) {
        fail("ORA-01031: insufficient privileges - le dictionnaire ne se modifie pas");
      }
      if (!find(this.catalog.tables, target) && !find(this.catalog.views, target)) {
        fail(this.catalog.noTable(target));
      }
      if (verb !== "INSERT" && find(this.catalog.views, target)) sql = this.withoutViewAlias(sql, target) ?? sql;
      if (verb === "INSERT") sql = this.viewDefaults(sql, find(this.catalog.views, target)) ?? sql;
      if (verb !== "INSERT") {
        const where = this.clauseEnd(p, p.k, p.t.length);
        if (p.isWord(where, "WHERE")) this.trailingClause(p, where, verb);
      }
      if (verb === "UPDATE") sql = this.updateDefaults(sql, find(this.catalog.tables, target));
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
      const table = find(this.catalog.tables, target);
      if (table) return this.updateAtEnd(table, statement, prepare, explain);
      let through;
      try {
        through = find(this.catalog.views, target) ? this.viewDml(statement, form.sql, true) : undefined;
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
    this.database.sql(`UPDATE ${copy} SET ${virtual.map((c) => `${quote(c.name)} = (${this.database.translate(c.virtual, table)})`).join(", ")}`);
  }

  // Colonnes virtuelles d'une table, ou colonnes d'une vue qui en viennent (readView) :
  // { columns, virtual: Set } pour readDml, ou null.
  virtualOf(name) {
    const table = find(this.catalog.tables, name);
    const view = table ? null : find(this.catalog.views, name);
    const object = table ?? view;
    if (!object) return null;
    let flags = object.cols.map((c) => Boolean(c.virtual));
    if (view && this.catalog.tables.some((t) => t.cols.some((c) => c.virtual))) {
      const origins = this.viewReader.readView(view.text, view.cols.map((c) => c.key))?.origins ?? [];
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
    if (!p.t[k] || !["id", "qid"].includes(p.t[k].kind)) return null;
    const name = unquote(p.t[k].text);
    const direct = find(this.catalog.tables, name);
    const view = direct ? null : find(this.catalog.views, name);
    const table = direct ?? (view?.baseTable ? find(this.catalog.tables, view.baseTable) : null);
    if (!table) return null;
    const views = this.catalog.viewsReading(table);
    const reading = new Set([table.key, ...views.map((v) => v.key)]);
    const reads = p.t.some(({ kind, text }, m) => m !== k && ["id", "qid"].includes(kind) && !p.isOp(m + 1, ".") &&
      !(m > 0 && p.isOp(m - 1, ".")) && reading.has(unquote(text).toUpperCase()));
    return reads ? { table, views } : null;
  }

  // Copies figées d'une table et des vues qui la lisent (frozenTable), dans le schéma TEMP sous
  // leurs noms : elles les masquent. Rend ce qu'il faudra retirer (thaw).
  freeze({ table, views }) {
    const made = { table, views: [] };
    this.tableWriter.copyTable(table);
    for (const v of views) {
      const [, rows] = this.database.sql(`SELECT sql FROM main.sqlite_master WHERE type = 'view' AND lower(name) = lower('${v.name.replace(/'/g, "''")}')`);
      if (!rows.length) continue;
      this.database.sql(String(rows[0][0]).replace(/^CREATE\s+VIEW/i, "CREATE TEMP VIEW"));
      made.views.push(v);
    }
    return made;
  }

  thaw({ table, views }) {
    for (const v of [...views].reverse()) this.database.sql(`DROP VIEW IF EXISTS temp.${quote(v.name)}`);
    this.database.sql(`DROP TABLE IF EXISTS temp.${quote(table.name)}`);
  }

  // UPDATE traduit (sql) dont la table cible devient name(texte de la cible) ; sans alias, la
  // cible garde son nom comme alias (colonnes qualifiées « t.col »).
  retarget(sql, name) {
    const p = new Parser(sql);
    const k = p.isOp(2, ".") ? 3 : 1;
    const text = p.t[k].text;
    const alias = p.isWord(k + 1, "AS") || (p.t[k + 1] && ["id", "qid"].includes(p.t[k + 1].kind) && !p.isWord(k + 1, "SET"));
    const replaced = name(text);
    const named = alias || replaced.endsWith(`.${text}`) ? replaced : `${replaced} AS ${text}`;
    return sql.slice(0, p.t[1].start) + named + sql.slice(p.t[k].end);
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
      this.tableWriter.copyTable(table, "ora__work");
      this.asOracle(statement, prepare, explain, (sql) => this.retarget(sql, () => "ora__work"));
      this.recompute(table, work);
      const differs = (c) => `m.${c} IS NOT s.${c}`;
      this.database.sql(`CREATE TEMP TABLE ora__keys AS SELECT s.rowid AS ora__r, ${cols.map((c) => `s.${c} AS ${c}`).join(", ")}` +
        ` FROM ${work} s JOIN main.${name} m ON m.rowid = s.rowid WHERE ${cols.map(differs).join(" OR ")}`);
      this.database.sql("CREATE INDEX temp.ora__keys_r ON ora__keys (ora__r)");
      const [, [flags]] = this.database.sql(`SELECT ${cols.map((c) => `COALESCE(MAX(${differs(c)}), 0)`).join(", ")}` +
        ` FROM ${work} s JOIN main.${name} m ON m.rowid = s.rowid`);
      this.database.sql(`DROP TABLE ${work}`);
      const changed = table.cols.filter((_, i) => flags[i]);
      if (changed.length) {
        const set = changed.map((c) => `${quote(c.name)} = (SELECT ${quote(c.name)} FROM ora__keys WHERE ora__r = ${name}.rowid)`);
        this.keysAtEnd(table, changed.map((c) => c.key), "SELECT ora__r FROM ora__keys", explain,
          `UPDATE ${name} SET ${set.join(", ")} WHERE rowid IN (SELECT ora__r FROM ora__keys)`);
      }
      this.database.sql("DROP TABLE temp.ora__keys");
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
    const moved = [...new Set(this.catalog.uniqueKeys(table).flatMap((c) => c.cols))]
      .filter((k) => changed.includes(k));
    const provisional = moved.length ? `UPDATE ${name} SET ` +
      `${moved.map((k) => `${quote(find(table.cols, k).name)} = CAST('ora__' || rowid AS BLOB)`).join(", ")} WHERE rowid IN (${rows}); ` : "";
    this.database.sql("CREATE TEMP TABLE ora__go (x)");
    this.database.sql("CREATE TEMP TRIGGER ora__go AFTER INSERT ON ora__go BEGIN SELECT ORA__CONTROLES_SET(0); " +
      `${provisional}SELECT ORA__CONTROLES_SET(1); ${update}; END`);
    try {
      this.database.sql("INSERT INTO ora__go VALUES (1)");
    } catch (e) {
      if (!(e instanceof SessionError) || e.interrupted) throw e;
      fail(explain(e.message));
    } finally {
      this.controls = true;
      try {
        this.database.sql("DROP TABLE temp.ora__go");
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
    const same = (m, name) => ["id", "qid"].includes(p.t[m].kind) && unquote(p.t[m].text).toUpperCase() === name.toUpperCase();
    if (k < 1 || k > 4 || !same(k, view) || !p.t[as + 1]) return null;
    const alias = unquote(p.t[as + 1].text);
    const edits = [[p.t[as].start, p.t[as + 1].end, ""]];
    for (let m = as + 2; m < p.t.length; m++) {
      if (same(m, view) && !p.isOp(m - 1, ".")) return null;
      if (!same(m, alias) || p.isOp(m - 1, ".")) continue;
      if (!p.isOp(m + 1, ".")) {
        if (p.isWord(m - 1, "FROM", "JOIN", "AS") || ["id", "qid"].includes(p.t[m - 1].kind)) return null;
        continue;
      }
      edits.push([p.t[m].start, p.t[m].end, p.t[k].text]);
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
      .map(([a]) => unquote(p.t[p.isOp(a + 1, ".") ? a + 2 : a].text).toUpperCase());
    if (new Set(names).size < names.length) fail(DUPLICATE_SET);
    if (!table) return sql;
    let out = sql;
    for (const [a, b] of parts.reverse()) {
      if (b - a < 3 || !p.isWord(b - 1, "DEFAULT") || !p.isOp(b - 2, "=")) continue;
      const value = find(table.cols, unquote(p.t[b - 3].text))?.default ?? null;
      out = `${out.slice(0, p.t[b - 1].start)}${value === null ? "NULL" : `(${value})`}${out.slice(p.t[b - 1].end)}`;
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
    const named = new Set(p.splitTop(k + 1, close).map(([a, b]) => unquote(p.t[b - 1].text).toUpperCase()));
    // Colonnes de base relues dans le catalogue : la table a pu être recréée depuis la vue.
    const table = find(this.catalog.tables, view.baseTable);
    if (!table) return null;
    const added = view.cols.map((c, i) => [c, find(table.cols, view.base[i].key)])
      .filter(([c, b]) => !named.has(c.key) && b && b.default !== null);
    if (!added.length) return null;
    const at = (m) => p.t[m].start;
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
    const verb = t[0].upper;
    let k = p.isWord(1, "INTO", "FROM") ? 2 : 1;
    if (p.isOp(k + 1, ".")) k += 2;
    const view = t[k] && ["id", "qid"].includes(t[k].kind) ? find(this.catalog.views, unquote(t[k].text)) : null;
    if (!view) return undefined;
    try {
      this.database.sql(`SELECT * FROM ${quote(view.name)} LIMIT 0`);
    } catch (e) {
      if (!(e instanceof SessionError) || e.interrupted) throw e;
      return undefined;                            // vue invalide : ORA-04063, par explain
    }
    const word = (m) => m < t.length && t[m].kind === "id" && ["SET", "WHERE", "RETURNING", "VALUES", "SELECT", "WITH", "AS"].includes(t[m].upper);
    let at = k + 1, alias = t[k].text;
    if (at < t.length && ["id", "qid"].includes(t[at].kind) && !word(at)) alias = t[at++].text;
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
        this.database.sql(this.database.translate(selecting ? `SELECT 1 FROM (${bareQuery(p.text(at, t.length))}) ora__s FETCH FIRST 1 ROWS ONLY`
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
    const main = read.isWord(0, "WITH") ? this.viewReader.withQueries(read, new Map()) : 0;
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
      const pk = find(this.catalog.tables, view.baseTable)?.cons.find((c) => c.type === "P");
      const base = view.base.map((c) => (c.key ?? c).toUpperCase());
      if (verb !== "UPDATE" || view.readOnly || (!force && pk?.cols.every((k) => base.includes(k)))) return undefined;
    }
    const internal = t.find(({ kind, text: x }) => ["id", "qid"].includes(kind) && /^"?ora__/i.test(x));
    if (internal) fail(this.explain(`no such column: ${internal.text}`, statement, verb, view.name));
    const index = (m) => {
      const i = view.cols.findIndex((c) => c.key === unquote(t[m].text).toUpperCase());
      if (i < 0) fail(this.explain(`no such column: ${t[m].text}`, statement, verb, view.name));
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
    const join = this.viewReader.readView(view.text, view.cols.map((c) => c.key));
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
        const [[before]] = this.database.rows(`SELECT COALESCE(MAX(rowid), 0) FROM ${quote(table.name)}`);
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
    schema[TYPES] = this.catalog.oracleTypes(schema);
    const run = (text) => {
      try {
        return this.database.sql(this.database.translate(text, null, schema));
      } catch (e) {
        if (!(e instanceof SessionError) || e.interrupted) throw e;
        const changed = new Parser(`UPDATE t SET ${sets.map(([i]) => `${join.origins[i][1].key} = 0`).join(", ")}`);
        return fail(this.explain(scalarMessage(e.message, statement), statement, verb, table.name, changed));
      }
    };
    // Lignes de la vue avec le rowid de leurs tables.
    const rows = `WITH ora__j (${view.cols.map((c) => ident(c.name)).join(", ")}, ${join.tables.map((_, i) => `ora__r${i}`).join(", ")}) AS (${join.rows}) `;
    // Constante : écrite telle quelle dans l'UPDATE de la table (conversions implicites d'Oracle).
    const constant = (e) => new Parser(e).t.every(({ kind, upper }) => !["id", "qid"].includes(kind) || upper === "NULL");
    const computed = sets.filter(([, e]) => !constant(e));
    this.atomic(() => {
      const picked = [`ora__r${rank} AS ora__r`, ...computed.map(([, e], i) => `(${e}) AS ora__v${i}`)].join(", ");
      const picks = `${rows}SELECT ${picked} FROM ora__j ${alias} ${p.text(where, t.length)}`;
      let source;
      try {
        source = this.database.translate(picks, null, schema);
        this.database.sql(`CREATE TEMP TABLE ora__upd AS ${source}`);
        this.database.sql("CREATE INDEX temp.ora__upd_r ON ora__upd (ora__r)");
      } catch (e) {
        if (!(e instanceof SessionError) || e.interrupted) throw e;
        fail(this.explain(scalarMessage(e.message, statement), statement, verb, view.name));
      }
      if (verb === "DELETE") run(`DELETE FROM ${quote(table.name)} WHERE rowid IN (SELECT ora__r FROM ora__upd)`);
      else {
        const [, [[twice]]] = this.database.sql("SELECT COUNT(*) > COUNT(DISTINCT ora__r) FROM ora__upd");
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
            new Parser(`UPDATE t SET ${keys.map((k) => `${k} = 0`).join(", ")}`)), this.database.translate(update, null, schema));
        }
        this.verifyChecks(checks, "SELECT ora__r FROM ora__upd");
      }
      this.database.sql("DROP TABLE temp.ora__upd");
    });
    this.revalidate(statement);
    return null;
  }

  // Colonnes de la vue (simple, DISTINCT) qui reprennent la clé primaire de sa table ; null si la
  // vue n'est pas DISTINCT.
  distinctKeys(view) {
    const p = new Parser(bareQuery(view.text));
    if (!p.isWord(0, "SELECT") || !p.isWord(1, "DISTINCT", "UNIQUE")) return null;
    const pk = find(this.catalog.tables, view.baseTable)?.cons.find((c) => c.type === "P");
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
        if (["id", "qid"].includes(p.t[j].kind) && !p.isOp(j + 1, ".") && !p.isOp(j - 1, ".")) {
          names.add(unquote(p.t[j].text).toUpperCase());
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
      if (!["id", "qid"].includes(p.t[m].kind)) continue;
      const name = unquote(p.t[m].text).toUpperCase();
      if (!names.includes(name) || p.isOp(m + 1, ".") || p.isOp(m + 1, "(")) continue;
      if (m >= 2 && p.isOp(m - 1, ".")) {
        const label = unquote(p.t[m - 2].text).toUpperCase();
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
    const made = this.freeze({ table, views: this.catalog.viewsReading(table) });
    let lost;
    try {
      write();
      this.recompute(table, `temp.${name}`);
      this.database.sql(`CREATE TEMP TABLE ora__final AS SELECT rowid AS ora__r, ${cols.join(", ")} FROM temp.${name}` +
        " WHERE rowid IN (SELECT ora__r FROM ora__upd)");
      lost = this.checkViolations(checks, "SELECT ora__r FROM ora__upd", 1);
    } finally {
      this.thaw(made);
    }
    if (!lost.length) {
      this.database.sql("DROP TABLE temp.ora__final");
      return;
    }
    const keyed = this.catalog.uniqueKeys(table);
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
      toggle(false, () => this.database.sql(`UPDATE ${name} SET ${moved.map((c) => `${c} = CAST('ora__' || rowid AS BLOB)`).join(", ")}` +
        " WHERE rowid IN (SELECT ora__r FROM ora__final)"));
    }
    // Doublon envers une ligne déjà traitée : mêmes valeurs non toutes NULL d'une clé.
    const twin = (r) => keyed.some((c) => this.database.rows(`SELECT 1 FROM ora__final a JOIN ora__final b ON b.ora__r = ${r}` +
      ` WHERE a.ora__r < ${r} AND (${c.cols.map((k) => `b.${column(k)} IS NOT NULL`).join(" OR ")})` +
      ` AND ${c.cols.map((k) => `a.${column(k)} IS b.${column(k)}`).join(" AND ")} LIMIT 1`).length > 0);
    for (const [r] of this.database.rows("SELECT ora__r FROM ora__final ORDER BY ora__r")) {
      const set = cols.map((c) => `${c} = (SELECT ${c} FROM ora__final WHERE ora__r = ${r})`).join(", ");
      const update = () => this.database.sql(`UPDATE ${name} SET ${set} WHERE rowid = ${r}`);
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
      schema[TYPES] = this.catalog.oracleTypes(schema);
      const names = Array.from({ length: size }, (_, i) => `ora__c${i}`);
      const visible = this.database.translate(`WITH ora__v (${names.join(", ")}) AS (${rows}) SELECT ora__c${width} FROM ora__v`, null, schema);
      const message = "ORA-01402: view WITH CHECK OPTION where-clause violation - la ligne écrite " +
        `ne vérifierait pas la condition de la vue ${view.spelling ?? view.name} (WITH CHECK OPTION) : elle n'y serait plus visible.`;
      const found = this.database.rows(`WITH ora__n (ora__k) AS (${written}) SELECT ora__k FROM ora__n WHERE ora__k NOT IN (${visible})` +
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
    const main = p.isWord(0, "WITH") ? this.viewReader.withQueries(p, new Map()) : 0;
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
      const { kind, text: before, upper } = p.t[m - 1];
      if (!reserved && !(p.isWord(m, "FETCH", "LIMIT", "OFFSET") && (["num", "str", "qid"].includes(kind) ||
          before === ")" || (kind === "id" && !KEYWORDS.has(upper))))) continue;
      fail(`${reserved ? "ORA-03048: SQL reserved word" : "ORA-03049: SQL keyword"} '${p.t[m].upper}' is not syntactically ` +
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
    if (        p.isWord(a + 2, "DISTINCT", "UNIQUE", "ALL") || this.viewReader.setOperation(p.sub(a + 1, b - 1))) return null;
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
        if (this.catalog.isDictionary(name)) {
          fail("ORA-01031: insufficient privileges - le dictionnaire ne se modifie pas");
        }
        if (find(this.catalog.views, name)) {
          fail(`ORA-01702: a view is not appropriate here - INSERT ALL et INSERT FIRST n'écrivent que dans des tables : ${name} est une vue.`);
        }
        if (!find(this.catalog.tables, name)) fail(this.catalog.noTable(name));
      }
    }
    const conditions = branches.filter((b) => b.when !== null && b.when !== "ELSE").map((b) => b.when);
    const chosen = () => `CASE ${conditions.map((c, j) => `WHEN ${c} THEN ${first ? j + 1 : 1}`).join(" ")} ELSE 0 END`;
    const run = (sql, target) => {
      try {
        this.database.sql(sql);
      } catch (e) {
        if (!(e instanceof SessionError) || e.interrupted) throw e;
        fail(this.explain(scalarMessage(e.message, statement), statement, "INSERT", target));
      }
    };
    this.atomic(() => {
      const typed = schemaOf(this.db);
      typed[TYPES] = this.catalog.oracleTypes(typed);
      const rows = this.database.translate(source, null, typed);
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
          const select = this.database.translate(`SELECT ${given} FROM ora__src${where}`, null, typed);
          run(`INSERT INTO ${table}${columns === null ? "" : ` (${columns})`} ${select}`, table);
        }
      }
      this.database.sql("DROP TABLE temp.ora__src");
    });
    this.revalidate(statement);
    return null;
  }

  // Plusieurs instructions SQLite pour une seule d'Oracle : tout ou rien, dans la transaction.
  atomic(work) {
    this.begin();
    this.database.sql("SAVEPOINT ora__multi");
    try {
      work();
    } catch (e) {
      if (this.inTransaction) {
        try {
          this.database.sql("ROLLBACK TO ora__multi");
          this.database.sql("RELEASE ora__multi");
          this.refreshViews();
        } catch {
          this.rollback();
        }
      }
      throw e;
    }
    this.database.sql("RELEASE ora__multi");
  }

  // VALUES d'un INTO d'INSERT ALL | FIRST, DEFAULT remplacé par la valeur par défaut de la colonne.
  // Oracle 23ai décale les valeurs qui suivent un DEFAULT donné à une colonne sans valeur par
  // défaut (NULL ou ORA-01722 selon les autres INTO) : non simulé.
  multiDefaults(table, columns, values) {
    const p = new Parser(values);
    const parts = p.splitTop(0, p.t.length);
    const isDefault = ([a, b]) => b === a + 1 && p.isWord(a, "DEFAULT");
    if (!parts.some(isDefault)) return values;
    const target = find(this.catalog.tables, unquote(table.replace(/^.*\./, "")));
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
    let table = target ? find(this.catalog.tables, target) : null;
    let m = /^UNIQUE constraint failed: (.+)$/.exec(message);
    if (m) {
      const parts = m[1].split(",").map((x) => x.trim().split("."));
      const owner = find(this.catalog.tables, parts[0][0]);
      const cols = parts.map((x) => x[x.length - 1].toUpperCase());
      const keys = sortedKey(cols);
      // Clé primaire, UNIQUE ou index unique (CREATE UNIQUE INDEX), d'après ses colonnes.
      const constraint = (owner ? this.catalog.uniqueKeys(owner) : []).find((c) => sortedKey(c.cols) === keys);
      const what = constraint?.index === true ? "un index UNIQUE" : constraint?.type === "U" ? "une contrainte UNIQUE" : "une contrainte de clé primaire";
      return `ORA-00001: unique constraint${constraint ? ` (${constraint.name ?? constraint.key})` : ""} violated - ` +
        `une ligne de ${owner ? owner.name : parts[0][0].toUpperCase()} a déjà cette valeur de ` +
        `(${cols.map((k) => (owner ? find(owner.cols, k)?.name : null) ?? k).join(", ")}) : ${what} n'admet pas de doublon.`;
    }
    if (message.includes("FOREIGN KEY constraint failed")) {
      let parent = verb === "DELETE";
      // Vue simple : les clés sont celles de sa table, sous les noms de ses colonnes.
      const view = target && !table ? find(this.catalog.views, target) : null;
      const base = view?.baseTable ? find(this.catalog.tables, view.baseTable) : null;
      if (base) table = base;
      if (verb === "UPDATE" && table) {
        const referenced = this.catalog.referencing(table).flatMap(([, c]) => c.refcols);
        const real = (key) => (base ? view.base[view.cols.findIndex((c) => c.key === key)]?.key : null) ?? key;
        const list = p.t.slice(p.k).map(({ kind, text }) => (kind === "qid" ? unquote(text) : text).toUpperCase()).map(real);
        const where = list.indexOf("WHERE");
        const set = where >= 0 ? list.slice(0, where) : list;
        // Une clé virtuelle change avec les colonnes qu'elle lit.
        const changed = [...set, ...set.flatMap((k) => this.catalog.readers(table, k).map((c) => c.key))];
        parent = referenced.some((k) => changed.includes(k));
      }
      if (parent) {
        const children = table ? this.catalog.referencing(table).map(([t, c]) => `${t.name} (${this.catalog.colNames(t, c.cols)})`) : [];
        return "ORA-02292: integrity constraint violated - child record found - " +
          (children.length ? `des lignes de ${[...new Set(children)].join(" ou de ")} référencent` : "des lignes référencent") +
          " encore cette ligne : supprimez-les ou modifiez-les d'abord (ou déclarez la clé étrangère ON DELETE CASCADE).";
      }
      const refName = (c) => find(this.catalog.tables, c.ref)?.name ?? c.ref;
      const keys = table ? table.cons.filter((c) => c.type === "R").map((c) => `${this.catalog.colNames(table, c.cols)} → ${refName(c)}`) : [];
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
      const view = target ? find(this.catalog.views, target) : null;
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
    const r = new SqlReader(text);
    const q = readQuery(r);
    const name = (k) => {
      const { kind, text: tok } = r.t[k];
      return (kind === "qid" ? tok.slice(1, -1).replace(/""/g, '"') : tok).toUpperCase();
    };
    const heads = new Set(q.statements.map((s) => s.start));
    const statementAt = (k) => q.statements.findIndex((s) => s.start <= k && k <= s.end);
    // Un CTE masque la vue homonyme, dans l'instruction qui le déclare seulement.
    const masked = new Set(q.ctes.map((c) => `${statementAt(c.name)}\x1f${name(c.name)}`));
    const found = new Set();
    for (let k = 1; k < r.t.length; k++) {
      const kind = r.t[k].kind;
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
      for (const v of this.catalog.views) {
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
    if (repaired.length) this.dictionary.refreshDictionary();
  }

  // ORA-04063 : l'instruction text lit une vue qui ne se compile plus (directement, ou par une
  // vue qu'elle lit) ; message : erreur de SQLite. Une table disparue nommée par l'instruction
  // elle-même reste ORA-00942. S'il y a plusieurs vues fautives, le message reste générique.
  invalidView(message, text) {
    const read = this.relationsRead(text);
    const m = /no such table: (?:main\.|temp\.)?(\S+)/.exec(message);
    if (m && read.has(m[1].replace(/^\[|\]$/g, "").toUpperCase())) return null;
    const broken = this.catalog.views.filter((v) => read.has(v.name.toUpperCase()) && this.compileError(v));
    if (!broken.length) return null;
    // Lecture manquée : Oracle a tenté de recompiler ces vues et celles qu'elles lisent.
    const failed = this.viewsRead(text).filter((v) => !v.undefined && this.compileError(v));
    for (const v of failed) v.invalid = v.undefined = true;
    if (failed.length) this.dictionary.refreshDictionary();
    if (broken.length === 1) return `ORA-04063: view "${broken[0].name}" has errors - ${this.whyInvalid(broken[0])}`;
    return "ORA-04063: view has errors - " + (m
      ? `une vue lue par la requête lit ${m[1].toUpperCase()}, qui n'existe plus : recréez-la ou supprimez la vue (DROP VIEW).`
      : "des vues lues par la requête ne sont plus valides : réparez leurs tables, ou recréez-les (CREATE OR REPLACE VIEW).");
  }

  // Pourquoi la vue ne se compile plus, pour l'étudiant.
  whyInvalid(view) {
    const read = this.relationsRead(view.text);
    const inner = this.catalog.views.find((v) => v !== view && read.has(v.name.toUpperCase()) && this.compileError(v));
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
          const rows = this.database.rows(`SELECT * FROM ${quote(obj.name)} LIMIT ${Number(limit) + 1}`);
          return rows.length > limit ? { ...info, count: null, rows: rows.slice(0, limit) } : { ...info, count: rows.length, rows };
        }
        const count = Number(this.database.rows(`SELECT COUNT(*) FROM ${quote(obj.name)}`)[0][0]);
        const rows = this.database.rows(`SELECT * FROM ${quote(obj.name)} LIMIT ${Number(limit)}`);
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
    return [...this.catalog.tables.map((t) => describe(t, "table")), ...this.catalog.views.map((v) => describe(v, "view"))];
  }

  // ── LDD : validation implicite, atomicité ──────────────────────────────────

  // created : jetons de l'instruction (CREATE, ALTER), dont les noms entre guillemets sont
  // retenus si elle réussit.
  ddl(action, created = null) {
    this.commit();
    const saved = clone([this.catalog.tables, this.catalog.views, this.catalog.serial]);
    this.database.sql("PRAGMA foreign_keys = OFF");
    this.database.sql("BEGIN");
    try {
      action();
      for (const v of this.catalog.views) if (!v.invalid && this.compileError(v)) v.invalid = true;
      this.dictionary.refreshDictionary();
      this.database.sql("COMMIT");
      // Seuls les noms créés (table, vue et leurs colonnes) : pas un alias ou un WITH du corps.
      // Un nom supprimé (DROP TABLE, DROP VIEW, DROP COLUMN, RENAME) n'est plus connu.
      const names = new Set([...this.catalog.tables, ...this.catalog.views].flatMap((o) => [o.name, ...o.cols.map((c) => c.name)]));
      for (const text of this.quoted) if (!names.has(text.slice(1, -1))) this.quoted.delete(text);
      for (const { kind, text } of created?.t ?? []) {
        const inner = text.slice(1, -1);
        if (kind === "qid" && text.startsWith('"') && inner !== inner.toUpperCase() && names.has(inner)) this.quoted.add(text);
      }
    } catch (e) {
      this.database.sql("ROLLBACK");
      [this.catalog.tables, this.catalog.views, this.catalog.serial] = saved;
      if (!(e instanceof SessionError)) throw e;
      fail(this.explain(e.message), e.interrupted);
    } finally {
      this.database.sql("PRAGMA foreign_keys = ON");
    }
    return null;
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
        if (["id", "qid"].includes(p.t[m].kind) && p.isOp(m + 1, ".") && ["id", "qid"].includes(p.t[m + 2].kind) &&
            !(m > a && p.isOp(m - 1, "."))) {
          const part = (k) => (p.t[k].kind === "qid" ? p.t[k].text.slice(1, -1) : p.t[k].upper);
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
        const name = IDENT_RE.test(table.name) && table.name === table.name.toUpperCase() ? table.name : `"${table.name}"`;
        const q = new Parser(`SELECT ${col.virtual} FROM ${name}`);
        q.k = 0;
        const items = this.selectItems(q);
        spec = items ? this.columnType(q, items[0], items.sources) : null;
      } finally {
        if (!listed) remove(this.catalog.tables, table);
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

  // ── Catalogue → SQLite ─────────────────────────────────────────────────────

  // ── Instructions LDD ───────────────────────────────────────────────────────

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
    this.virtualColumns(table, cols);
    this.addConstraints(table, constraints);
    table.created = true;
    this.catalog.tables.push(table);
    this.database.sql(this.tableWriter.tableSql(table, spelling));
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
    this.catalog.tables.push(table);
    this.database.sql(this.tableWriter.tableSql(table, spelling));
    this.tableWriter.tableTriggers(table);
    // Conversions implicites des dates (oracle-types.js), comme une requête de la session.
    const schema = schemaOf(this.db);
    schema[TYPES] = this.catalog.oracleTypes(schema);
    this.database.sql(`INSERT INTO ${quote(name)} SELECT * FROM (${this.database.translate(query, null, schema)})`);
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
        joined = joinStarColumns(p.text(select, p.end), this.catalog.catalogColumns());
        if (!joined) return null;
        break;
      }
    }
    const sources = [];   // [nom dans la requête, table, côté complété], dans l'ordre du FROM
    for (const rel of query.from) {
      if (rel.table === null || rel.schema !== null) return null;
      const name = unquote(p.t[rel.table].text);
      const table = find(this.catalog.tables, name) ?? find(this.catalog.views, name) ?? (name.toUpperCase() === "DUAL" ? DUAL : null);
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
      const alias = rel.alias === null ? table.key : unquote(p.t[rel.alias].text).toUpperCase();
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
        const named = sources.filter(([n]) => n === unquote(p.t[x].text).toUpperCase());
        if (named.length !== 1) return null;
        expand(named);
        continue;
      }
      let end = y;
      let alias = null;
      const last = p.t[y - 1];
      if (y - x >= 2 && ["id", "qid"].includes(last.kind) &&
          !(last.kind === "id" && KEYWORDS.has(last.upper) && !p.isWord(y - 2, "AS")) &&
          (p.isWord(y - 2, "AS") || (["id", "qid", "num", "str"].includes(p.t[y - 2].kind) || p.isOp(y - 2, ")")))) {
        alias = last.kind === "qid" ? last.text.slice(1, -1) : last.upper;
        end = p.isWord(y - 2, "AS") ? y - 2 : y - 1;
      }
      const origin = this.columnAt(p, x, end, sources);
      items.push({ start: x, end, alias, origin, column: origin?.[1] ?? null,
        name: (end - x === 1 && ["id", "qid"].includes(p.t[x].kind)) || (end - x === 3 && p.isOp(x + 1, ".")) });
    }
    items.sources = sources;
    return items;
  }

  // [table, colonne, côté complété] si [x, y) n'est qu'une colonne (col ou alias.col) d'une
  // source du FROM (le nom de la table n'est plus utilisable quand elle a un alias).
  columnAt(p, x, y, sources) {
    let qualifier = null;
    if (y - x === 3 && p.isOp(x + 1, ".")) {
      qualifier = unquote(p.t[x].text).toUpperCase();
      x += 2;
    }
    if (y - x !== 1 || !["id", "qid"].includes(p.t[x].kind)) return null;
    const merged = qualifier === null && sources.joined?.find((c) => c.merged && c.name.toUpperCase() === unquote(p.t[x].text).toUpperCase());
    if (merged) return this.joinedAt(merged, sources);
    for (const [alias, table, outer] of sources) {
      const col = find(table.cols, unquote(p.t[x].text));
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

  // Type que donne Oracle 23ai à une colonne de CREATE TABLE … AS ou d'une vue, null s'il n'est pas
  // simulé : une colonne recopie le sien (recopiedColumn), une expression suit les règles de
  // result-types.js, sans NOT NULL.
  columnType(p, item, sources) {
    if (item.origin) return recopiedColumn(item.origin);
    const constants = new Map();
    const typeOf = resultTypes({
      family,
      emptyColumn: () => fail("ORA-01723: zero-length columns are not allowed"),
      column: (node) => {
        const origin = node.kind === "name" ? this.columnAt(p, node.start, node.end, sources) : null;
        return origin ? recopiedColumn(origin) : undefined;
      },
      constant: (node) => {   // lue une fois par portion : elle s'exécute
        const key = `${node.start},${node.end}`;
        if (!constants.has(key)) constants.set(key, this.constantText(p, node.start, node.end));
        return constants.get(key);
      },
      cast: ({ type: [start, end] }) => {
        const spec = p.sub(start, end), type = parseType(spec);
        return spec.done() ? copyOf(type) : null;
      },
      subquery: (node) => {
        if (!p.isWord(node.start, "SELECT")) return null;
        const sub = p.sub(node.start, node.end), items = this.selectItems(sub);
        return items?.length === 1 ? this.columnType(sub, items[0], items.sources) : null;
      },
    });
    return typeOf(readExpression(p, item.start, item.end));
  }

  // Valeur en texte d'une expression constante (littéraux et CONSTANT_CALLS), qu'Oracle calcule à la
  // compilation : null pour NULL, undefined si l'expression n'est pas constante.
  constantText(p, start, end) {
    for (let m = start; m < end; m++) {
      if (p.t[m].kind === "qid") return undefined;
      if (p.t[m].kind !== "id" || p.isWord(m, "NULL")) continue;
      if (p.isWord(m, "DATE") && p.t[m + 1]?.kind === "str") continue;
      if (p.isWord(m, "FROM", "LEADING", "TRAILING", "BOTH")) continue;
      if (!p.isOp(m + 1, "(") || !CONSTANT_CALLS.includes(p.t[m].upper)) return undefined;
    }
    const query = `SELECT '' || (${p.text(start, end)}) FROM dual`;
    try {
      const value = this.asOracle(query, () => query, (message) => message).rows[0][0];
      return value === null || value === "" ? null : String(value);
    } catch (e) {
      if (e instanceof SessionError && !e.interrupted) return undefined;
      throw e;
    }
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
    if (this.columnTail(p, col, added) === true) {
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

  // ── Index ──────────────────────────────────────────────────────────────────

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

  // ── Vues ───────────────────────────────────────────────────────────────────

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
    const error = checkOracle(body, this.quoted, () => schemaOf(this.db));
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
      key: name.toUpperCase(), name, spelling, text: body, shown: withoutQuotes(body, this.quotedWords ?? new Map()), cols, virtual: !bases && origins.includes(null),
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

  dropAllViews() {
    for (const view of this.catalog.views) this.database.sql(`DROP VIEW ${quote(view.name)}`);
    this.catalog.views = [];
  }

  // ── Dictionnaire de données ────────────────────────────────────────────────

  // ── État, pour les tests et la notation ────────────────────────────────────

  // Contenu de chaque table : { NOM: lignes }, dans l'ordre d'insertion.
  state() {
    return Object.fromEntries(
      this.catalog.tables.map((t) => [t.key, this.database.rows(`SELECT * FROM ${quote(t.name)} ORDER BY rowid`)]));
  }

  // État noté d'une question LDD/LMD : { OBJET: texte canonique } (voir scripts/session-expect.mjs).
  canonicalState() {
    const today = String(this.database.rows("SELECT ORA_SYSDATE()")[0][0]).slice(0, 10);
    const rows = (name) => this.database.rows(`SELECT * FROM ${quote(name)}`)
      .map((row) => row.map((v) => (typeof v === "string" && v.slice(0, 10) === today ? "\x00SYSDATE" : canonCell(v)))
        .join(US))
      .sort()
      .join(RS);
    const objects = {};
    for (const t of this.catalog.tables) {
      const cols = t.cols.map((c) => [c.key, displayType(c), this.catalog.notNull(t, c.key) ? "N" : "Y"].join(US)).join(RS);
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
    for (const v of this.catalog.views) {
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
