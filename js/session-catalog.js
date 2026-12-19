// session-catalog.js - catalogue de la session : ses tables, ses vues et les vues du dictionnaire.

import { explainError, schemaOf } from "./error-explain.js";
import { sqliteColumns } from "./oracle-headers.js";
import { NOT_SIMULATED, fail } from "./session-errors.js";
import { conditionColumns, find, named, unquote } from "./session-names.js";
import { Parser } from "./session-parser.js";

export const CASE_ONLY = "deux noms qui ne diffèrent que par la casse (un nom entre guillemets et un autre)";
export const sortedKey = (list) => JSON.stringify([...list].sort());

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
  ["User_Indexes", ["index_Name", "index_Type", "table_Name", "table_Type", "uniqueness", "status"]],
  ["User_Ind_Columns", ["index_Name", "table_Name", "column_Name", "column_Position", "descend"]],
  ["User_Views", ["view_Name", "text"]],
  ["User_Tab_Comments", ["table_Name", "table_Type", "comments"]],
  ["User_Col_Comments", ["table_Name", "column_Name", "comments"]],
  // TAB : tables et vues de l'utilisateur (vue historique d'Oracle).
  ["Tab", ["tname", "tabtype", "clusterid"]],
];
export const DICTIONARY_KEYS = DICTIONARY.map(([name]) => name.toUpperCase());
// TAB n'est qu'un synonyme public : l'étudiant peut créer sa table ou sa vue TAB, qui le masque.
export const SYNONYMS = ["TAB"];

// Catalogue de la session : tables et vues, avec leurs colonnes et leurs contraintes. db : base SQLite, lue
// pour ce que le catalogue ne liste pas (tables du dictionnaire).
export class Catalog {
  constructor(db) {
    this.db = db;
    this.tables = [];
    this.views = [];
    this.serial = 8000;   // dernier nom SYS_C… donné
  }

  // Noms (en majuscules) des tables, des vues et de leurs colonnes, dictionnaire compris.
  names() {
    const out = new Set(["DEFERRABLE"]);   // colonne de User_Constraints
    for (const obj of [...this.tables, ...this.views]) {
      out.add(obj.key);
      for (const c of obj.cols) out.add(c.key);
    }
    return out;
  }

  // Types d'Oracle des tables de la session (SQLite déclare DATE en TEXT) ; vue : inconnus.
  oracleTypes(schema) {
    return Object.fromEntries(Object.entries(schema).map(([name, cols]) => {
      // Vue : type d'une colonne venue d'une colonne de table ; inconnu pour une expression, dont
      // le type n'est que déduit de la première ligne (une date y est du texte) ; inconnu aussi pour une
      // colonne de vue qui vaut NULL (taille 0), qu'Oracle laisse prendre le type des autres valeurs.
      const table = find(this.tables, name) ?? find(this.views, name);
      return [name, cols.map((c) => { const col = table ? find(table.cols, c) : null; return col && !col.deduced && col.size !== 0 ? col.type ?? null : null; })];
    }));
  }

  // Vues qui lisent la table, à tout niveau.
  viewsReading(table) {
    const names = (text) => {
      const q = new Parser(text);
      return new Set(q.t.filter(({ kind }, m) => ["id", "qid"].includes(kind) && !q.isOp(m + 1, ".") && !(m > 0 && q.isOp(m - 1, ".")))
        .map(({ text: x }) => unquote(x).toUpperCase()));
    };
    const reading = new Set([table.key]);
    for (let grown = true; grown;) {
      grown = false;
      for (const v of this.views) {
        if (reading.has(v.key)) continue;
        const read = names(v.text);
        if ([...reading].some((x) => read.has(x))) { reading.add(v.key); grown = true; }
      }
    }
    return this.views.filter((v) => reading.has(v.key));
  }

  // ORA-00942, avec le nom le plus proche parmi les tables et vues de la session.
  noTable(name) {
    return explainError(null, `no such table: ${name}`, () => schemaOf(this.db));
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

  referencing(table, key = null) {
    return this.tables.flatMap((t) => t.cons
      .filter((c) => c.type === "R" && c.ref === table.key &&
        (key === null || sortedKey(c.refcols) === sortedKey(key.cols)))
      .map((c) => [t, c]));
  }

  // Colonnes virtuelles de la table qui lisent la colonne key.
  readers(table, key) {
    return table.cols.filter((c) => c.virtual && conditionColumns(table, c.virtual).includes(key));
  }

  // Index d'une table (table.indexes : { key, name, cols, unique }), et ceux des clés primaires et
  // UNIQUE qui n'en reprennent pas un (nommés comme leur contrainte) : { key, cols, unique, cons }.
  allIndexes(table) {
    return [...(table.indexes ?? []).map((ix) => ({ ...ix, cons: null })),
      ...table.cons.filter((c) => (c.type === "P" || c.type === "U") && !c.index)
        .map((c) => ({ key: c.key, name: c.name ?? c.key, cols: c.cols, unique: true, cons: c }))];
  }

  // Clés contrôlées en fin d'instruction : clés primaires, UNIQUE et index uniques (sans les
  // index d'une contrainte, déjà comptés par elle) ; { type, cols, name }.
  uniqueKeys(table) {
    return [...table.cons.filter((c) => c.type === "P" || c.type === "U"),
      ...(table.indexes ?? []).filter((ix) => ix.unique).map((ix) => ({ type: "U", cols: ix.cols, key: ix.key, name: ix.name, index: true }))];
  }

  // Nom d'index déjà pris (espace de noms des index, distinct de celui des tables) : ORA-00955 ;
  // un nom qui ne diffère que par la casse ("Ix" et IX) : non simulé (SQLite les confondrait).
  checkIndexName(name) {
    const names = this.tables.flatMap((t) => this.allIndexes(t).map((ix) => ix.name));
    if (names.includes(name)) fail("ORA-00955: name is already used by an existing object");
    if (names.some((n) => n.toUpperCase() === name.toUpperCase())) fail(`${NOT_SIMULATED}${CASE_ONLY}`);
  }

  notNull(table, key) {
    return table.cons.some((c) => (c.type === "P" || c.notnull) && c.cols.includes(key));
  }
}
