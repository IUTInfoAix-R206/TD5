// session-names.js - noms, colonnes et types d'Oracle, tels que la session les range et les affiche.

import { SqlReader } from "./query-reading.js";
import { fail } from "./session-errors.js";

export const quote = (name) => `[${name}]`;
export const unquote = (text) => text.replace(/^"+|"+$/g, "");
// Nom d'un identifiant tel qu'Oracle le range : entre guillemets tel quel, sinon en majuscules.
export const oracleName = ({ kind, text, upper }) => (kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : upper);

export function displayType(col) {
  const kind = col.type;
  if (col.size !== null) return `${kind}(${col.size}${col.chars ? " CHAR" : ""})`;
  if (kind === "FLOAT") return `FLOAT(${col.precision})`;
  if (kind === "NUMBER") {
    if (col.precision === null && col.scale === null) return kind;
    const precision = col.precision ?? 38;
    return col.scale ? `NUMBER(${precision},${col.scale})` : `NUMBER(${precision})`;
  }
  return kind === "TIMESTAMP" ? `TIMESTAMP(${col.scale})` : kind;   // scale : chiffres après la seconde
}

export function dataLength(col) {
  // Base en AL32UTF8 : 4 octets par caractère pour une taille en caractères (VARCHAR2(10 CHAR)).
  if (col.size !== null) return col.type === "NCHAR" || col.type === "NVARCHAR2" ? col.size * 2 : col.size * (col.chars ? 4 : 1);
  return { DATE: 7, TIMESTAMP: col.scale === 0 ? 7 : 11, CLOB: 4000, BINARY_FLOAT: 4, BINARY_DOUBLE: 8 }[col.type] ?? 22;
}

export function family(col) {
  if (["NUMBER", "FLOAT", "BINARY_FLOAT", "BINARY_DOUBLE"].includes(col.type)) return "number";
  if (col.type === "DATE" || col.type === "TIMESTAMP") return "date";
  return "text";
}

export function find(items, name) {
  const key = name.toUpperCase();
  return items.find((item) => item.key === key) ?? null;
}

// Objet ou colonne désigné par l'utilisateur : nom d'Oracle exact (un nom entre guillemets en
// casse mixte ne se retrouve pas sans ses guillemets, ni un nom sans guillemets par "Nom").
export function named(items, name) {
  const item = find(items, name);
  return item && item.name === name ? item : null;
}

export function column(table, name) {
  return named(table.cols, name) ?? fail(`ORA-00904: "${name}": invalid identifier`);
}

export function conditionColumns(table, cond) {
  const used = new SqlReader(cond).t
    .filter(({ kind }) => kind === "id" || kind === "qid")
    .map(({ text }) => unquote(text).toUpperCase());
  return table.cols.map((c) => c.key).filter((key) => used.includes(key));
}

// Texte SQLite : valeur littérale, refus levé par un déclencheur.
export function literal(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
}

export const raise = (message) => `SELECT RAISE(ABORT, ${literal(message)})`;
export const clone = (value) => JSON.parse(JSON.stringify(value));
