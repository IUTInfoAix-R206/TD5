// session-dictionary.js - dictionnaire de données : User_Tables, User_Constraints… recalculées après chaque LDD, et DESCRIBE.

import { DICTIONARY, sortedKey, SYNONYMS } from "./session-catalog.js";
import { fail } from "./session-errors.js";
import { find, dataLength, quote, literal, named, displayType } from "./session-names.js";

export class Dictionary {
  constructor(catalog, database) {
    this.catalog = catalog;
    this.database = database;
  }

  refreshDictionary() {
    const rows = Object.fromEntries(DICTIONARY.map(([name]) => [name, []]));
    for (const [obj, isTable] of [...this.catalog.tables.map((t) => [t, true]), ...this.catalog.views.map((v) => [v, false])]) {
      // Noms d'Oracle : entre guillemets tels quels ("MiXeD"), les autres en majuscules.
      const key = obj.name;
      const colName = (k) => find(obj.cols, k)?.name ?? k;
      rows.User_Objects.push([key, isTable ? "TABLE" : "VIEW", obj.invalid ? "INVALID" : "VALID"]);
      rows.Tab.push([key, isTable ? "TABLE" : "VIEW", null]);
      rows.User_Tab_Comments.push([key, isTable ? "TABLE" : "VIEW", obj.comment ?? null]);
      for (const col of obj.cols) rows.User_Col_Comments.push([key, col.name, obj.columnComments?.[col.key] ?? null]);
      obj.cols.forEach((col, i) => {
        if (obj.undefined) {                      // vue invalide déjà lue : Oracle n'en connaît plus les types
          rows.User_Tab_Columns.push([key, col.name, "UNDEFINED", 0, null, null, "Y", i + 1, null, null]);
          return;
        }
        const required = isTable ? this.catalog.notNull(obj, col.key) : col.notNull;
        rows.User_Tab_Columns.push([key, col.name, col.type === "TIMESTAMP" ? displayType(col) : col.type, dataLength(col),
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
          for (const x of find(this.catalog.tables, c.ref).cons) {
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
      for (const ix of this.catalog.allIndexes(obj)) {
        const ixName = ix.cons ? ix.cons.name ?? ix.cons.key : ix.name;
        rows.User_Objects.push([ixName, "INDEX", "VALID"]);
        rows.User_Indexes.push([ixName, "NORMAL", key, "TABLE", ix.unique ? "UNIQUE" : "NONUNIQUE", "VALID"]);
        ix.cols.forEach((col, i) => rows.User_Ind_Columns.push([ixName, key, colName(col), i + 1, "ASC"]));
      }
    }
    for (const [name, cols] of DICTIONARY) {
      if (SYNONYMS.includes(name.toUpperCase())) {
        if (this.catalog.ownSynonym(name.toUpperCase())) { this.database.sql(`DROP TABLE IF EXISTS temp.${name}`); continue; }
        this.database.sql(`CREATE TEMP TABLE IF NOT EXISTS ${name} (${cols.map(quote).join(", ")})`);
      }
      this.database.sql(`DELETE FROM temp.${name}`);
      for (const row of rows[name]) this.database.sql(`INSERT INTO temp.${name} VALUES (${row.map(literal).join(", ")})`);
    }
  }

  describe(name) {
    const table = named(this.catalog.tables, name);
    const obj = table ?? named(this.catalog.views, name) ?? fail(`ORA-04043: object ${name} does not exist`);
    const rows = obj.cols.map((c) => {
      const required = table ? this.catalog.notNull(table, c.key) : c.notNull;
      return [c.name, required ? "NOT NULL" : null, displayType(c)];
    });
    return [["Name", "Null?", "Type"], rows];
  }
}
