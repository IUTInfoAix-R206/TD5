// session-dml.js - LMD de la session : INSERT, UPDATE et DELETE, sur une table ou à travers une vue.
//
// SQLite contrôle l'unicité ligne à ligne, Oracle en fin d'instruction : un UPDATE refusé pour un doublon est
// rejoué en deux temps (keysAtEnd). Une sous-requête d'UPDATE qui relit la table modifiée lit l'état d'avant
// l'instruction (copies figées, frozenTable).

import { schemaOf, explainStrict } from "./error-explain.js";
import { checkOracle } from "./oracle-checks.js";
import { readDml } from "./oracle-dml.js";
import { scalarMessage } from "./oracle-scalar.js";
import { TYPES, outputKinds } from "./oracle-types.js";
import { fail, NOT_SIMULATED, unique, SessionError } from "./session-errors.js";
import { find, quote, unquote } from "./session-names.js";
import { Parser, bareQuery } from "./session-parser.js";
import { KEYWORDS } from "./sql-tokens.js";

const DUPLICATE_SET = "ORA-00957: duplicate column name - une colonne ne reçoit qu'une valeur dans SET.";
const NO_VIEW_DEFAULT = "ORA-32575: Explicit column default is not supported for modifying views - DEFAULT ne s'écrit " +
  "pas à travers une vue : ne nommez pas la colonne, ou modifiez la table elle-même.";
// UPDATE ou DELETE à travers une vue DISTINCT dont le WHERE ne nomme pas toute la clé primaire.
const distinctKeys = (names) => "ORA-01732: data manipulation operation not legal on this view - Oracle 23ai ne " +
  `modifie (UPDATE, DELETE) une vue DISTINCT que si le WHERE nomme toute sa clé primaire (${names.join(", ")}) : ` +
  "ajoutez-la au WHERE, ou modifiez la table elle-même.";
const distinctNested = "ORA-01732: data manipulation operation not legal on this view - Oracle 23ai ne modifie " +
  "(UPDATE, DELETE) jamais une vue DISTINCT qui lit une vue ou une jointure : modifiez la table elle-même.";

export class DmlRunner {
  constructor(session) {
    this.session = session;
    this.db = session.db;
    this.catalog = session.catalog;
    this.database = session.database;
    this.tableWriter = session.tableWriter;
    this.viewReader = session.viewReader;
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
      this.session.begin();
      return sql;
    };
    const explain = (message) => this.session.explain(message, statement, verb, target, p);
    // UPDATE dont une sous-requête relit la table modifiée : Oracle lui donne l'état d'avant
    // l'instruction, SQLite les lignes déjà modifiées. Des copies figées (TEMP, mêmes noms) de la
    // table et des vues qui la lisent les masquent pour ces sous-requêtes ; l'UPDATE vise main.<cible>.
    // Copies créées après les contrôles stricts (dans prepare), retirées après l'instruction.
    const frozen = this.frozenTable(form.sql);
    let made = null;
    const attempt = () => {
      try {
        this.session.asOracle(statement, frozen ? () => { const sql = prepare(); made = this.freeze(frozen); return sql; } : prepare,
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
    this.session.atomic(() => {
      // Copie de travail, de nom distinct : la table, et une éventuelle copie figée, gardent
      // l'état d'avant pour les sous-requêtes.
      this.tableWriter.copyTable(table, "ora__work");
      this.session.asOracle(statement, prepare, explain, (sql) => this.retarget(sql, () => "ora__work"));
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
      this.session.controls = true;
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
      const error = checkOracle(statement, this.session.quoted, schema);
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
        const message = this.session.explain(scalarMessage(e.message, statement), statement, verb, view.name);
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
    if (internal) fail(this.session.explain(`no such column: ${internal.text}`, statement, verb, view.name));
    const index = (m) => {
      const i = view.cols.findIndex((c) => c.key === unquote(t[m].text).toUpperCase());
      if (i < 0) fail(this.session.explain(`no such column: ${t[m].text}`, statement, verb, view.name));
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
      return refuse(view.locked ? this.session.explain("because it is a view", statement, verb, view.name)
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
      this.session.atomic(() => {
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
        return fail(this.session.explain(scalarMessage(e.message, statement), statement, verb, table.name, changed));
      }
    };
    // Lignes de la vue avec le rowid de leurs tables.
    const rows = `WITH ora__j (${view.cols.map((c) => ident(c.name)).join(", ")}, ${join.tables.map((_, i) => `ora__r${i}`).join(", ")}) AS (${join.rows}) `;
    // Constante : écrite telle quelle dans l'UPDATE de la table (conversions implicites d'Oracle).
    const constant = (e) => new Parser(e).t.every(({ kind, upper }) => !["id", "qid"].includes(kind) || upper === "NULL");
    const computed = sets.filter(([, e]) => !constant(e));
    this.session.atomic(() => {
      const picked = [`ora__r${rank} AS ora__r`, ...computed.map(([, e], i) => `(${e}) AS ora__v${i}`)].join(", ");
      const picks = `${rows}SELECT ${picked} FROM ora__j ${alias} ${p.text(where, t.length)}`;
      let source;
      try {
        source = this.database.translate(picks, null, schema);
        this.database.sql(`CREATE TEMP TABLE ora__upd AS ${source}`);
        this.database.sql("CREATE INDEX temp.ora__upd_r ON ora__upd (ora__r)");
      } catch (e) {
        if (!(e instanceof SessionError) || e.interrupted) throw e;
        fail(this.session.explain(scalarMessage(e.message, statement), statement, verb, view.name));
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
          if (checks.length) this.checksInOrder(table, checks, () => run(update), (message) => this.session.explain(message, statement, verb,
            table.name, new Parser(`UPDATE t SET ${sets.map(([i]) => `${join.origins[i][1].key} = 0`).join(", ")}`)), e.message);
          // Doublon passager (SET id = id + 1, échange) : unicité contrôlée en fin d'instruction.
          const keys = sets.map(([i]) => join.origins[i][1].key);
          this.keysAtEnd(table, keys, "SELECT ora__r FROM ora__upd", (message) => this.session.explain(message, statement, verb, table.name,
            new Parser(`UPDATE t SET ${keys.map((k) => `${k} = 0`).join(", ")}`)), this.database.translate(update, null, schema));
        }
        this.verifyChecks(checks, "SELECT ora__r FROM ora__upd");
      }
      this.database.sql("DROP TABLE temp.ora__upd");
    });
    this.session.revalidate(statement);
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
      this.session.controls = on;
      try {
        return action();
      } finally {
        this.session.controls = true;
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
    const strict = checkOracle(statement, this.session.quoted, schema);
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
        fail(this.session.explain(scalarMessage(e.message, statement), statement, "INSERT", target));
      }
    };
    this.session.atomic(() => {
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
    this.session.revalidate(statement);
    return null;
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
}
