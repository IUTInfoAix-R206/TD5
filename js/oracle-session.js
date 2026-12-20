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
// Limite connue : à travers une vue WITH CHECK OPTION, l'unicité est contrôlée avant la
// condition de la vue.
// Limite connue : un nombre rangé sans TO_CHAR dans une colonne de texte prend le format
// SQLite (« 0.5 », « 1.0 ») et non celui d'Oracle (« .5 », « 1 »).
//
//   const session = new Session(SQL);   // SQL : module renvoyé par initSqlJs
//   session.run(script);                // [{ sql, cols, rows } | { sql, error }]
//   session.state();                    // { TABLE: lignes }
//   session.close();

import { scalarMessage } from "./oracle-scalar.js";
import { setupOracle } from "./oracle-install.js";
import { runOracle } from "./oracle-run.js";
import { canonCell } from "./canon.js";
import { explainError, schemaOf } from "./error-explain.js";
import { readQuery, SqlReader } from "./query-reading.js";
import { quoteNames, withoutQuotes } from "./name-words.js";
import { NOT_SIMULATED, SessionError, fail, ROW_ERROR } from "./session-errors.js";
import { COMMAND_START, splitScript } from "./session-script.js";
import { quote, unquote, displayType, find, clone } from "./session-names.js";
import { ViewReader } from "./session-views.js";
import { Catalog, DICTIONARY, sortedKey } from "./session-catalog.js";
import { Parser } from "./session-parser.js";
import { Database } from "./session-database.js";
import { TableWriter } from "./session-tables.js";
import { Dictionary } from "./session-dictionary.js";
import { ColumnReader } from "./session-columns.js";
import { DdlRunner } from "./session-ddl.js";
import { DmlRunner } from "./session-dml.js";

// Objets d'ALTER qu'Oracle connaît (non simulés) ; un autre mot donne ORA-00940.
const ORACLE_ALTER = new Set(`VIEW INDEX SEQUENCE USER TRIGGER PROCEDURE FUNCTION PACKAGE SYSTEM DATABASE
  TABLESPACE SYNONYM TYPE MATERIALIZED ROLE PROFILE PLUGGABLE CLUSTER DIMENSION JAVA LIBRARY OPERATOR OUTLINE
  ROLLBACK RESOURCE DISKGROUP AUDIT FLASHBACK INDEXTYPE`.split(/\s+/));

const [US, RS, GS] = ["\x1f", "\x1e", "\x1d"];   // séparateurs de canon.js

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
    this.columnReader = new ColumnReader(this);
    this.ddlRunner = new DdlRunner(this);
    this.dmlRunner = new DmlRunner(this);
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
    const interval = p.intervalError();
    if (interval) fail(interval);
    if (p.peek("SELECT") || p.peek("WITH") || p.isOp(0, "(")) return this.query(statement);
    if (p.peek("INSERT") || p.peek("UPDATE") || p.peek("DELETE")) return this.dmlRunner.dml(statement);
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
      if (p.accept("VIEW")) return this.ddl(() => this.ddlRunner.createView(p, replace), p);
      if (p.accept("TABLE") && !replace) return this.ddl(() => this.ddlRunner.createTable(p), p);
      if (!replace && (p.peek("INDEX") || p.peek("UNIQUE", "INDEX"))) {
        const unique = p.accept("UNIQUE");
        p.expect("INDEX");
        return this.ddl(() => this.ddlRunner.createIndex(p, unique));
      }
      if (!replace && p.peek("BITMAP", "INDEX")) fail(`${NOT_SIMULATED}index BITMAP : écrivez CREATE INDEX`);
    } else if (p.accept("ALTER")) {
      if (p.accept("TABLE")) return this.ddl(() => this.ddlRunner.alterTable(p), p);
      if (p.accept("SESSION")) return null;
      if (p.done() || !ORACLE_ALTER.has(p.t[p.k].upper)) fail("ORA-00940: invalid ALTER command");
    } else if (p.accept("DROP")) {
      if (p.accept("TABLE")) return this.ddl(() => this.ddlRunner.dropTable(p));
      if (p.accept("VIEW")) return this.ddl(() => this.ddlRunner.dropView(p));
      if (p.accept("INDEX")) return this.ddl(() => this.ddlRunner.dropIndex(p));
    } else if (p.accept("TRUNCATE")) {
      if (p.accept("TABLE")) return this.ddl(() => this.ddlRunner.truncate(p));
    } else if (p.accept("COMMENT")) {
      const comment = this.ddlRunner.readComment(p);   // erreur de syntaxe : la transaction reste ouverte
      return this.ddl(() => this.ddlRunner.comment(comment));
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
      return this.ddl(() => this.ddlRunner.dropAllViews());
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
      if (p.isWord(a, "CREATE", "ALTER", "DROP", "TRUNCATE", "COMMENT", "DESC", "DESCRIBE")) {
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

  // ── Interrogation ──────────────────────────────────────────────────────────

  // Instruction exécutée comme Oracle (oracle-run.js), avec les noms connus de la session et
  // ses explications ; prepare : réécriture propre à la session, après les contrôles stricts.
  // finish : retouche du SQLite traduit, avant exécution (cible d'un UPDATE, retarget).
  // known : noms écrits entre guillemets (ceux d'une table en cours de création s'y ajoutent).
  asOracle(statement, prepare, explain, finish = null, known = this.quoted) {
    const r = runOracle(this.db, statement, {
      known,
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
