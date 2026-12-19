// oracle-dml.js - forme des instructions LMD (INSERT, UPDATE, DELETE) lue comme Oracle, pour
// la session (oracle-session.js, DmlRunner.dml). Lecture seule, sans base : rend soit l'erreur
// d'Oracle (code et texte d'Oracle 23ai, puis explication), soit le texte à exécuter, soit le
// plan d'un INSERT ALL ou INSERT FIRST, que la session exécute (DmlRunner.multiInsert).
//
//   - UPDATE t [alias] SET … : nom de table (ORA-00903), SET (ORA-00971 : ni AS devant
//     l'alias ni jointure), liste SET (ORA-00921, ORA-03050, ORA-03083) ;
//   - INSERT : INTO (ORA-00925) ; l'alias de INSERT INTO t alias est retiré (SQLite l'ignore) ;
//     DEFAULT dans VALUES : la colonne n'est pas nommée (SQLite ne connaît pas ce mot) ;
//   - colonnes modifiées qualifiées (SET R.col, INSERT INTO t R (R.col)) : le qualificatif doit
//     être l'alias, ou sans alias le nom de la table (ORA-00904 "X"."COL" sinon) ; il est
//     retiré, SQLite ne l'admettant pas ;
//   - INSERT ALL | FIRST : clauses WHEN … THEN, INTO, VALUES, ELSE et requête source
//     (ORA-00903, 00925, 00928, 02000) ;
//   - colonnes virtuelles (virtualOf) : une valeur autre que DEFAULT dans VALUES, ou une colonne
//     d'un INSERT … SELECT, ORA-54013 ; une affectation dans SET, ORA-54017 (relevé sous Oracle 23ai).
// Le reste (colonnes, types, contraintes…) relève du chemin commun (runOracle) et de SQLite.
//
//   readDml(statement, columnsOf, virtualOf) → { error, table? } | { sql } | { multi: { first, branches, source } }
//     virtualOf(nom) : { columns : colonnes de la table ou de la vue, dans l'ordre, virtual : Set des
//     colonnes virtuelles } si elle en a, sinon null.
//     table : table modifiée quand l'erreur porte sur une colonne (Oracle cherche la table d'abord).
//     branches : [{ when: texte de la condition | null (sans condition) | "ELSE",
//                   intos: [{ table, columns: texte | null, values: texte | null }] }]

import { SqlReader } from "./query-reading.js";
import { RESERVED } from "./oracle-functions.js";

const fail = (error, table = null) => { throw { error, table }; };

class DmlReader extends SqlReader {
  constructor(sql, columnsOf, virtualOf) {
    super(sql);
    this.columnsOf = columnsOf;
    this.virtualOf = virtualOf;
    this.assigned = [];                          // colonnes nommées (SET, liste de l'INSERT)
    const semi = this.t.findIndex((x, i) => this.isOp(i, ";"));
    this.n = semi < 0 ? this.t.length : semi;   // la session envoie une instruction, sans « ; »
    this.cuts = [];                              // [début, fin, remplacement ?) du texte
  }

  at(k) {
    return k < this.n ? this.t[k] : null;
  }

  hasWord(k, ...words) {
    return k < this.n && this.isWord(k, ...words);
  }

  op(k, op) {
    return k < this.n && this.isOp(k, op);
  }

  // Jeton k : un nom (identifiant non réservé, ou entre guillemets).
  isName(k) {
    const x = this.at(k);
    return x !== null && (x.kind === "qid" || (x.kind === "id" && !RESERVED.has(x.upper)));
  }

  key(k) {
    const text = this.t[k].text;
    return this.t[k].kind === "qid" ? text.slice(1, -1) : text.toUpperCase();
  }

  // Fin du jeton k dans le texte, jusqu'au début du suivant (espaces compris).
  through(k) {
    return k + 1 < this.t.length ? this.t[k + 1].start : this.src.length;
  }

  text(a, b) {
    return a >= b ? "" : this.src.slice(this.t[a].start, this.t[b - 1].end);
  }

  close(k) {
    const m = this.matchParen(k, this.n);
    return m === null ? this.n : m;
  }

  // Table nommée en k (schema.table permis) : indice du nom, et suivant.
  table(k) {
    if (this.op(k, "(") && this.isWord(k + 1, "SELECT", "WITH")) {
      // Oracle modifie une vue en ligne (UPDATE (SELECT …) SET …) ; hors programme, non simulé.
      fail("non simulé : LMD sur une requête entre parenthèses (vue en ligne, hors programme) : modifiez la " +
        "table elle-même (UPDATE t SET … WHERE …), ou créez une vue (CREATE VIEW) et modifiez-la.");
    }
    if (!this.isName(k)) fail("ORA-00903: invalid table name - le nom de la table manque ici.");
    if (this.op(k + 1, ".") && this.isName(k + 2)) return [k + 2, k + 3];
    return [k, k + 1];
  }

  // Colonne modifiée en k (q.col ou col) : vérifie le qualificatif, le note à retirer ; suivant.
  target(k, table, alias) {
    if (!this.isName(k)) return k;
    if (!this.op(k + 1, ".") || !this.isName(k + 2)) {
      this.assigned.push(this.key(k));
      return k + 1;
    }
    if (this.op(k + 3, ".")) return k + 3;      // schema.table.colonne : laissé à SQLite
    const owner = alias ?? table;
    if (this.key(k) !== this.key(owner)) {
      const show = (m) => (this.t[m].kind === "qid" ? this.t[m].text : `"${this.key(m)}"`);
      fail(`ORA-00904: ${show(k)}.${show(k + 2)}: invalid identifier - ` +
        (alias !== null
          ? `la table modifiée s'appelle ${this.t[alias].text} dans cette instruction : qualifiez la colonne ` +
            `par cet alias (${this.t[alias].text}.${this.t[k + 2].text}) ou ne la qualifiez pas.`
          : `${this.t[k].text} ne désigne pas la table modifiée (${this.t[table].text}) : qualifiez la colonne ` +
            `par ${this.t[table].text} ou ne la qualifiez pas.`), this.key(table));
    }
    this.cuts.push([this.t[k].start, this.t[k + 2].start]);
    this.assigned.push(this.key(k + 2));
    return k + 3;
  }

  // Liste de colonnes entre parenthèses en k : chaque nom qualifié est contrôlé.
  targets(k, table, alias) {
    const end = this.close(k);
    let m = k + 1;
    while (m < end) {
      m = this.target(m, table, alias);
      while (m < end && !this.op(m, ",")) m++;
      m++;
    }
    return end + 1;
  }

  edited() {
    let sql = this.src;
    for (const [a, b, text = ""] of [...this.cuts].sort((x, y) => y[0] - x[0])) sql = sql.slice(0, a) + text + sql.slice(b);
    return sql;
  }

  update() {
    const [table, next] = this.table(1);
    let k = next;
    let alias = null;
    if (this.isName(k)) alias = k++;
    if (!this.hasWord(k, "SET")) {
      fail("ORA-00971: missing SET keyword - un UPDATE s'écrit UPDATE table [alias] SET colonne = valeur " +
        "[WHERE …] : sans AS devant l'alias, sans jointure (une sous-requête dans SET ou WHERE lit les " +
        "autres tables).");
    }
    k++;
    let first = true;
    for (;;) {
      const x = this.at(k);
      if (!first && (x === null || this.hasWord(k, "WHERE", "RETURNING", "RETURN", "LOG"))) {
        fail("ORA-03083: Missing column or expression in the SET clause of an UPDATE statement - " +
          `virgule en trop avant ${x === null ? "la fin" : x.upper}.`);
      }
      if (x === null) {
        fail("ORA-00921: unexpected end of SQL command - SET est suivi d'au moins une affectation (colonne = valeur).");
      }
      if (this.op(k, ",") || (x.kind === "id" && RESERVED.has(x.upper))) {
        fail(`ORA-03050: invalid identifier: "${x.kind === "id" ? x.upper : x.text}" is a reserved word - ` +
          "une colonne à modifier est attendue ici (colonne = valeur, affectations séparées par des virgules).");
      }
      k = this.op(k, "(") ? this.targets(k, table, alias) : this.target(k, table, alias);
      // Fin de l'affectation : virgule de premier niveau, ou fin de la liste.
      while (k < this.n && !this.op(k, ",") && !this.hasWord(k, "WHERE", "RETURNING", "RETURN", "LOG")) {
        k = this.op(k, "(") ? this.close(k) + 1 : k + 1;
      }
      if (!this.op(k, ",")) break;
      k++;
      first = false;
    }
    const virtual = this.virtualOf(this.key(table))?.virtual;
    if (virtual && this.assigned.some((c) => virtual.has(c))) {
      fail("ORA-54017: UPDATE operation disallowed on virtual columns - une colonne virtuelle (AS (…)) est " +
        "calculée à partir des autres colonnes : modifiez les colonnes qu'elle lit.", this.key(table));
    }
    return { sql: this.edited() };
  }

  insert() {
    if (this.hasWord(1, "ALL", "FIRST")) return { multi: this.multi() };
    if (!this.hasWord(1, "INTO")) {
      fail("ORA-00925: missing INTO keyword - un INSERT s'écrit INSERT INTO table [(colonnes)] VALUES (…) " +
        "ou INSERT INTO table [(colonnes)] SELECT ….");
    }
    const [table, next] = this.table(2);
    let k = next;
    let alias = null;
    if (this.isName(k)) {
      alias = k;
      this.cuts.push([this.t[k].start, this.through(k)]);
      k++;
    }
    let list = null;
    if (this.op(k, "(") && !this.hasWord(k + 1, "SELECT", "WITH")) {
      list = k;
      k = this.targets(k, table, alias);
    }
    this.virtualInsert(this.key(table), list, k);
    if (this.hasWord(k, "VALUES") && this.op(k + 1, "(")) this.defaults(list, k + 1, this.key(table));
    return { sql: this.edited() };
  }

  // INSERT dans une table (ou une vue) qui a des colonnes virtuelles : ORA-54013 pour une valeur
  // autre que DEFAULT dans VALUES, une colonne virtuelle nommée dans un INSERT … SELECT, ou, sans
  // liste, un SELECT qui donne une valeur par colonne. Nombre de valeurs différent : l'erreur
  // d'Oracle (ORA-00913, ORA-00947) reste à SQLite. list : indice de la liste de colonnes ou null ;
  // k : début de VALUES ou de la requête.
  virtualInsert(table, list, k, values = null) {
    const info = this.virtualOf(table);
    if (!info) return;
    const refuse = () => fail("ORA-54013: INSERT operation disallowed on virtual columns - une colonne " +
      "virtuelle (AS (…)) est calculée : ne la nommez pas, ou donnez-lui DEFAULT dans VALUES.", table);
    const named = list === null ? info.columns
      : this.splitTop(list + 1, this.close(list)).map(([a, b]) => this.key(this.op(a + 1, ".") ? a + 2 : a));
    const isDefault = ([a, b]) => b === a + 1 && this.isWord(a, "DEFAULT");
    if (values || (this.hasWord(k, "VALUES") && this.op(k + 1, "("))) {
      const parts = values ?? this.splitTop(k + 2, this.close(k + 1));
      if (parts.length !== named.length) return;
      if (parts.some((v, i) => info.virtual.has(named[i]) && !isDefault(v))) refuse();
      return;
    }
    if (list !== null) {
      if (named.some((c) => info.virtual.has(c))) refuse();
      return;
    }
    // INSERT INTO t SELECT … : un élément par colonne de la table.
    let a = k;
    while (this.op(a, "(")) a++;
    if (!this.hasWord(a, "SELECT")) return;
    let b = a + 1;
    while (b < this.n && !this.hasWord(b, "FROM")) b = this.op(b, "(") ? this.close(b) + 1 : b + 1;
    const items = this.splitTop(a + 1, b);
    if (items.some(([x, y]) => this.op(y - 1, "*"))) {
      fail("non simulé : INSERT INTO … SELECT * dans une table qui a des colonnes virtuelles : nommez les " +
        "colonnes de l'INSERT (INSERT INTO t (a, b) SELECT …).", table);
    }
    if (items.length === info.columns.length) refuse();
  }

  // VALUES (…, DEFAULT, …) : SQLite ne connaît pas DEFAULT ; la colonne et sa valeur sont
  // retirées, SQLite applique alors la valeur par défaut (DEFAULT VALUES s'il n'en reste
  // aucune). Sans liste de colonnes, celles de la table (columnsOf), dans l'ordre.
  defaults(list, open, table) {
    const close = this.close(open);
    const values = this.splitTop(open + 1, close);
    const isDefault = ([a, b]) => b === a + 1 && this.isWord(a, "DEFAULT");
    if (!values.some(isDefault)) return;
    const named = list === null ? null : this.splitTop(list + 1, this.close(list));
    const columns = named ? named.map(([a, b]) => this.text(this.op(a + 1, ".") ? a + 2 : a, b)) : this.columnsOf(table);
    if (!this.columnsOf(table)) return;               // vue : valeur par défaut de sa table inconnue ici
    if (columns.length !== values.length) {
      // Nombre différent : l'erreur d'Oracle (ORA-00913, ORA-00947) reste à SQLite.
      for (const [a, b] of values) if (isDefault([a, b])) this.cuts.push([this.t[a].start, this.t[a].end, "NULL"]);
      return;
    }
    const kept = values.map((v, i) => [v, columns[i]]).filter(([v]) => !isDefault(v));
    const from = list ?? open - 1;                 // « (colonnes) VALUES (…) », ou « VALUES (…) »
    const text = kept.length
      ? `(${kept.map(([, c]) => c).join(", ")}) VALUES (${kept.map(([[a, b]]) => this.text(a, b)).join(", ")})`
      : "DEFAULT VALUES";
    this.cuts = this.cuts.filter(([a]) => a < this.t[from].start || a >= this.t[close].end);
    this.cuts.push([this.t[from].start, this.t[close].end, text]);
  }

  // INSERT ALL | FIRST : plan des insertions.
  multi() {
    const first = this.hasWord(1, "FIRST");
    let k = 2;
    const branches = [];
    const missingSelect = () => fail("ORA-00928: SELECT keyword missing - après les clauses INTO, un INSERT " +
      `${first ? "FIRST" : "ALL"} se termine par la requête qui fournit les lignes (SELECT … FROM …, ` +
      "ou SELECT * FROM DUAL pour une seule ligne).");
    const intos = (required) => {
      const out = [];
      if (required && !this.hasWord(k, "INTO")) {
        fail("ORA-00925: missing INTO keyword - chaque branche insère dans au moins une table : INTO table VALUES (…).");
      }
      while (this.hasWord(k, "INTO")) {
        const [table, next] = this.table(k + 1);
        k = next;
        let columns = null, values = null;
        if (this.op(k, "(") && !this.hasWord(k + 1, "SELECT", "WITH")) {
          const end = this.close(k);
          columns = this.text(k + 1, end);
          k = end + 1;
        }
        if (this.hasWord(k, "VALUES")) {
          if (!this.op(k + 1, "(")) missingSelect();
          const end = this.close(k + 1);
          values = this.text(k + 2, end);
          k = end + 1;
        }
        const info = this.virtualOf(this.key(table));
        if (info) {
          // Colonnes virtuelles : comme virtualInsert (une valeur autre que DEFAULT : ORA-54013).
          const named = columns === null ? info.columns : columns.split(",")
            .map((c) => c.trim().replace(/^.*\./, "")).map((c) => (c.startsWith('"') ? c.slice(1, -1) : c.toUpperCase()));
          const r = values === null ? null : new SqlReader(values);
          const given = r ? r.splitTop(0, r.t.length) : null;
          const isDefault = (i) => given && given.length === named.length && given[i][1] === given[i][0] + 1 &&
            r.isWord(given[i][0], "DEFAULT");
          if ((columns !== null || given?.length === named.length) &&
              named.some((c, i) => info.virtual.has(c) && !isDefault(i))) {
            fail("ORA-54013: INSERT operation disallowed on virtual columns - une colonne virtuelle (AS (…)) " +
              "est calculée : ne la nommez pas.", this.key(table));
          }
        }
        out.push({ table: this.text(table - (this.op(table - 1, ".") ? 2 : 0), table + 1), columns, values });
      }
      return out;
    };
    if (this.hasWord(k, "WHEN")) {
      while (this.hasWord(k, "WHEN")) {
        let m = k + 1;
        let cases = 0;                           // CASE … THEN … END dans la condition
        while (m < this.n && !(cases === 0 && this.hasWord(m, "THEN", "INTO"))) {
          if (this.hasWord(m, "CASE")) cases++;
          else if (this.hasWord(m, "END")) cases--;
          m = this.op(m, "(") ? this.close(m) + 1 : m + 1;
        }
        if (!this.hasWord(m, "THEN")) fail("ORA-02000: missing THEN keyword - chaque condition s'écrit WHEN condition THEN INTO ….");
        const when = this.text(k + 1, m);
        k = m + 1;
        branches.push({ when, intos: intos(true) });
      }
      if (this.hasWord(k, "ELSE")) {
        k++;
        branches.push({ when: "ELSE", intos: intos(true) });
      }
    } else if (first) {
      fail("ORA-02000: missing WHEN keyword - INSERT FIRST choisit la première branche WHEN … THEN dont la " +
        "condition est vraie : sans condition, écrivez INSERT ALL.");
    } else if (this.hasWord(k, "INTO")) {
      branches.push({ when: null, intos: intos(true) });
    } else {
      fail("ORA-02000: missing WHEN or INTO keyword - INSERT ALL est suivi de clauses INTO table VALUES (…), " +
        "ou de conditions WHEN … THEN INTO ….");
    }
    // Requête source : SELECT, WITH, ou entre parenthèses ; jusqu'à la fin de l'instruction.
    let a = k, b = this.n;
    while (this.op(a, "(") && this.close(a) === b - 1) { a++; b--; }
    if (!this.hasWord(a, "SELECT", "WITH")) missingSelect();
    return { first, branches, source: this.text(a, b) };
  }
}

// columnsOf(nom en majuscules) : colonnes d'une table, dans l'ordre, ou null.
export function readDml(statement, columnsOf = () => null, virtualOf = () => null) {
  const r = new DmlReader(statement, columnsOf, virtualOf);
  try {
    if (r.hasWord(0, "UPDATE")) return r.update();
    if (r.hasWord(0, "INSERT")) return r.insert();
    return { sql: statement };
  } catch (e) {
    if (e && typeof e.error === "string") return { error: e.error, table: e.table };
    throw e;
  }
}
