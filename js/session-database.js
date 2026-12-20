// session-database.js - accès de la session à SQLite : exécuter un texte SQLite, et y traduire un texte Oracle.

import { collect } from "./execute.js";
import { rewriteArguments } from "./oracle-arguments.js";
import { deferConversions } from "./oracle-conditions.js";
import { rewriteFrames } from "./oracle-frames.js";
import { expandJoinStars } from "./oracle-headers.js";
import { viewNames } from "./oracle-run.js";
import { scalarHeader } from "./oracle-scalar.js";
import { translateOracle } from "./oracle-translate.js";
import { rewriteMixedOperands, rewriteDateOperands, rewriteBlankPadded, intervalSignError, TYPES } from "./oracle-types.js";
import { SessionError, fail } from "./session-errors.js";
import { ordinaryStrings } from "./sql-tokens.js";

export class Database {
  constructor(db, catalog) {
    this.db = db;
    this.catalog = catalog;
    // Compteur des garde-fous (execute.js) partagé par les instructions d'un script, s'il est
    // fixé (runDdlScript) ; sinon chaque instruction a le sien.
    this.spent = undefined;
  }

  sql(text) {
    let stmt = null;
    try {
      stmt = this.db.prepare(ordinaryStrings(text));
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

  // Traduction d'un texte Oracle écrit par l'étudiant (CHECK, vue, CREATE TABLE … AS SELECT…),
  // valeurs CHAR comparées comme Oracle.
  // schema (avec ses TYPES) : conversions implicites des dates et des textes comparés à un nombre
  // aussi (rewriteDateOperands, rewriteMixedOperands), arguments et conditions typés (rewriteArguments).
  translate(sql, table = null, schema = null) {
    const oracle = translateOracle(expandJoinStars(sql, this.catalog.catalogColumns()), { views: viewNames(this.db, sql) });
    let translated = schema
      ? deferConversions(rewriteMixedOperands(rewriteDateOperands(oracle, schema), schema), schema) : oracle;
    if (schema) {
      const typed = rewriteArguments(translated, schema);
      if (typed.error && this.prepares(translated)) fail(typed.error);
      const framed = rewriteFrames(typed.sql ?? translated, schema);
      if (framed.error) fail(framed.error);
      translated = framed.sql;
    }
    return rewriteBlankPadded(translated, this.catalog.charColumns(table ? [table] : undefined));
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

  // Condition CHECK d'une table : typée comme une requête (texte comparé à un nombre, texte IS TRUE, -date).
  // Elle n'a pas de FROM : on lui prête celui de sa table, le temps de lire les types.
  translateCheck(cond, table) {
    const schema = { ORA__CHECK: table.cols.map((c) => c.name) };
    schema[TYPES] = { ORA__CHECK: table.cols.map((c) => c.type) };
    const select = "SELECT 1 FROM ORA__CHECK WHERE ";
    const mixed = rewriteMixedOperands(select + this.translate(cond, table), schema);
    const typed = rewriteArguments(mixed, schema);
    // Constante qui n'est pas un booléen (CHECK ('abc' IS TRUE)) : Oracle crée la table quand même.
    const refused = intervalSignError(cond) ?? (typed.error?.startsWith("ORA-61800") ? null : typed.error);
    // Colonne inconnue : son erreur passe avant un refus de types.
    const row = `WITH ORA__CHECK AS (SELECT ${table.cols.map((c) => `NULL AS [${c.name}]`).join(", ")}) `;
    if (refused && this.prepares(row + mixed)) fail(refused);
    return (typed.sql ?? mixed).slice(select.length);
  }
}
