// oracle-dml.js - forme des instructions LMD (INSERT, UPDATE, DELETE) lue comme Oracle, pour
// la session (oracle-session.js, Session.dml). Lecture seule, sans base : rend soit l'erreur
// d'Oracle (code et texte d'Oracle 23ai, puis explication), soit le texte à exécuter, soit le
// plan d'un INSERT ALL ou INSERT FIRST, que la session exécute (Session.multiInsert).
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

import { Rewriter } from "./oracle-compat.js";
import { RESERVED } from "./oracle-functions.js";

const fail = (error, table = null) => { throw { error, table }; };

class DmlReader extends Rewriter {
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

  word(k, ...words) {
    return k < this.n && this.isWord(k, ...words);
  }

  op(k, op) {
    return k < this.n && this.isOp(k, op);
  }

  // Jeton k : un nom (identifiant non réservé, ou entre guillemets).
  isName(k) {
    const x = this.at(k);
    return x !== null && (x[0] === "qid" || (x[0] === "id" && !RESERVED.has(x[1].toUpperCase())));
  }

  key(k) {
    const text = this.t[k][1];
    return this.t[k][0] === "qid" ? text.slice(1, -1) : text.toUpperCase();
  }

  // Fin du jeton k dans le texte, jusqu'au début du suivant (espaces compris).
  through(k) {
    return k + 1 < this.t.length ? this.t[k + 1][2] : this.src.length;
  }

  text(a, b) {
    return a >= b ? "" : this.src.slice(this.t[a][2], this.t[b - 1][3]);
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
      const show = (m) => (this.t[m][0] === "qid" ? this.t[m][1] : `"${this.key(m)}"`);
      fail(`ORA-00904: ${show(k)}.${show(k + 2)}: invalid identifier - ` +
        (alias !== null
          ? `la table modifiée s'appelle ${this.t[alias][1]} dans cette instruction : qualifiez la colonne ` +
            `par cet alias (${this.t[alias][1]}.${this.t[k + 2][1]}) ou ne la qualifiez pas.`
          : `${this.t[k][1]} ne désigne pas la table modifiée (${this.t[table][1]}) : qualifiez la colonne ` +
            `par ${this.t[table][1]} ou ne la qualifiez pas.`), this.key(table));
    }
    this.cuts.push([this.t[k][2], this.t[k + 2][2]]);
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
    if (!this.word(k, "SET")) {
      fail("ORA-00971: missing SET keyword - un UPDATE s'écrit UPDATE table [alias] SET colonne = valeur " +
        "[WHERE …] : sans AS devant l'alias, sans jointure (une sous-requête dans SET ou WHERE lit les " +
        "autres tables).");
    }
    k++;
    let first = true;
    for (;;) {
      const x = this.at(k);
      if (!first && (x === null || this.word(k, "WHERE", "RETURNING", "RETURN", "LOG"))) {
        fail("ORA-03083: Missing column or expression in the SET clause of an UPDATE statement - " +
          `virgule en trop avant ${x === null ? "la fin" : x[1].toUpperCase()}.`);
      }
      if (x === null) {
        fail("ORA-00921: unexpected end of SQL command - SET est suivi d'au moins une affectation (colonne = valeur).");
      }
      if (this.op(k, ",") || (x[0] === "id" && RESERVED.has(x[1].toUpperCase()))) {
        fail(`ORA-03050: invalid identifier: "${x[0] === "id" ? x[1].toUpperCase() : x[1]}" is a reserved word - ` +
          "une colonne à modifier est attendue ici (colonne = valeur, affectations séparées par des virgules).");
      }
      k = this.op(k, "(") ? this.targets(k, table, alias) : this.target(k, table, alias);
      // Fin de l'affectation : virgule de premier niveau, ou fin de la liste.
      while (k < this.n && !this.op(k, ",") && !this.word(k, "WHERE", "RETURNING", "RETURN", "LOG")) {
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
    if (this.word(1, "ALL", "FIRST")) return { multi: this.multi() };
    if (!this.word(1, "INTO")) {
      fail("ORA-00925: missing INTO keyword - un INSERT s'écrit INSERT INTO table [(colonnes)] VALUES (…) " +
        "ou INSERT INTO table [(colonnes)] SELECT ….");
    }
    const [table, next] = this.table(2);
    let k = next;
    let alias = null;
    if (this.isName(k)) {
      alias = k;
      this.cuts.push([this.t[k][2], this.through(k)]);
      k++;
    }
    let list = null;
    if (this.op(k, "(") && !this.word(k + 1, "SELECT", "WITH")) {
      list = k;
      k = this.targets(k, table, alias);
    }
    this.virtualInsert(this.key(table), list, k);
    if (this.word(k, "VALUES") && this.op(k + 1, "(")) this.defaults(list, k + 1, this.key(table));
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
    if (values || (this.word(k, "VALUES") && this.op(k + 1, "("))) {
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
    if (!this.word(a, "SELECT")) return;
    let b = a + 1;
    while (b < this.n && !this.word(b, "FROM")) b = this.op(b, "(") ? this.close(b) + 1 : b + 1;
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
      for (const [a, b] of values) if (isDefault([a, b])) this.cuts.push([this.t[a][2], this.t[a][3], "NULL"]);
      return;
    }
    const kept = values.map((v, i) => [v, columns[i]]).filter(([v]) => !isDefault(v));
    const from = list ?? open - 1;                 // « (colonnes) VALUES (…) », ou « VALUES (…) »
    const text = kept.length
      ? `(${kept.map(([, c]) => c).join(", ")}) VALUES (${kept.map(([[a, b]]) => this.text(a, b)).join(", ")})`
      : "DEFAULT VALUES";
    this.cuts = this.cuts.filter(([a]) => a < this.t[from][2] || a >= this.t[close][3]);
    this.cuts.push([this.t[from][2], this.t[close][3], text]);
  }

  // INSERT ALL | FIRST : plan des insertions.
  multi() {
    const first = this.word(1, "FIRST");
    let k = 2;
    const branches = [];
    const missingSelect = () => fail("ORA-00928: SELECT keyword missing - après les clauses INTO, un INSERT " +
      `${first ? "FIRST" : "ALL"} se termine par la requête qui fournit les lignes (SELECT … FROM …, ` +
      "ou SELECT * FROM DUAL pour une seule ligne).");
    const intos = (required) => {
      const out = [];
      if (required && !this.word(k, "INTO")) {
        fail("ORA-00925: missing INTO keyword - chaque branche insère dans au moins une table : INTO table VALUES (…).");
      }
      while (this.word(k, "INTO")) {
        const [table, next] = this.table(k + 1);
        k = next;
        let columns = null, values = null;
        if (this.op(k, "(") && !this.word(k + 1, "SELECT", "WITH")) {
          const end = this.close(k);
          columns = this.text(k + 1, end);
          k = end + 1;
        }
        if (this.word(k, "VALUES")) {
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
          const r = values === null ? null : new Rewriter(values);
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
    if (this.word(k, "WHEN")) {
      while (this.word(k, "WHEN")) {
        let m = k + 1;
        let cases = 0;                           // CASE … THEN … END dans la condition
        while (m < this.n && !(cases === 0 && this.word(m, "THEN", "INTO"))) {
          if (this.word(m, "CASE")) cases++;
          else if (this.word(m, "END")) cases--;
          m = this.op(m, "(") ? this.close(m) + 1 : m + 1;
        }
        if (!this.word(m, "THEN")) fail("ORA-02000: missing THEN keyword - chaque condition s'écrit WHEN condition THEN INTO ….");
        const when = this.text(k + 1, m);
        k = m + 1;
        branches.push({ when, intos: intos(true) });
      }
      if (this.word(k, "ELSE")) {
        k++;
        branches.push({ when: "ELSE", intos: intos(true) });
      }
    } else if (first) {
      fail("ORA-02000: missing WHEN keyword - INSERT FIRST choisit la première branche WHEN … THEN dont la " +
        "condition est vraie : sans condition, écrivez INSERT ALL.");
    } else if (this.word(k, "INTO")) {
      branches.push({ when: null, intos: intos(true) });
    } else {
      fail("ORA-02000: missing WHEN or INTO keyword - INSERT ALL est suivi de clauses INTO table VALUES (…), " +
        "ou de conditions WHEN … THEN INTO ….");
    }
    // Requête source : SELECT, WITH, ou entre parenthèses ; jusqu'à la fin de l'instruction.
    let a = k, b = this.n;
    while (this.op(a, "(") && this.close(a) === b - 1) { a++; b--; }
    if (!this.word(a, "SELECT", "WITH")) missingSelect();
    return { first, branches, source: this.text(a, b) };
  }
}

// columnsOf(nom en majuscules) : colonnes d'une table, dans l'ordre, ou null.
export function readDml(statement, columnsOf = () => null, virtualOf = () => null) {
  const r = new DmlReader(statement, columnsOf, virtualOf);
  try {
    if (r.word(0, "UPDATE")) return r.update();
    if (r.word(0, "INSERT")) return r.insert();
    return { sql: statement };
  } catch (e) {
    if (e && typeof e.error === "string") return { error: e.error, table: e.table };
    throw e;
  }
}
