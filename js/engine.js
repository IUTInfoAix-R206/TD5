// engine.js - encapsule sql.js (SQLite WASM).
//
// La base « maître » est construite une fois depuis data/schema.sql + data/insert.sql,
// puis exportée en instantané (snapshot). Chaque exécution de requête part d'une
// COPIE FRAÎCHE de cet instantané : un DELETE/UPDATE/DROP de l'étudiant ne peut donc
// jamais corrompre l'état, et il n'y a pas de « Reset » à gérer (le jeu de données
// est minuscule, recréer la base coûte quelques millisecondes).
//
// Dans le navigateur, ce module tourne dans un exécutant à part (worker.js, serve-td.js) et la
// page passe par engine-client.js ; les vérificateurs Node l'importent directement, avec
// `initSqlJs` (vendor/sqljs/sql-wasm.js) en global.

import { scalarHeader } from "./oracle-scalar.js";
import { registerOracleFunctions, setupOracle } from "./oracle-install.js";
import { hourOnly } from "./oracle-calendar.js";
import { runOracle } from "./oracle-run.js";
import { runSessionAnswer, hasDdl, runDdlScript } from "./session-grade.js";
import { executeAll } from "./execute.js";
import { load } from "./load.js";

let SQL = null;
let snapshot = null;
let schemaCache = null;
let oracleScript = null;

export async function initEngine(schemaUrl, insertUrl, loaded = null) {
  SQL = loaded ?? await initSqlJs({ locateFile: (f) => "vendor/sqljs/" + f });
  const [schema, insert] = await Promise.all([
    load(schemaUrl).then((r) => r.text()),
    load(insertUrl).then((r) => r.text()),
  ]);
  const db = new SQL.Database();
  setupOracle(db); // fonctions ORA_* (les données en appellent) et table DUAL
  db.run(schema);
  if (insert.trim()) db.run(insert);
  snapshot = db.export();
  schemaCache = null;
  oracleScript = null; // initSession le donne, s'il y en a un, pour cette base-ci
  db.close();
}

// Script Oracle des données : point de départ de chaque session (questions LDD/LMD, et LDD
// saisi dans une requête, voir runQueryTranslated).
export async function initSession(oracleUrl) {
  oracleScript = await load(oracleUrl).then((r) => r.text());
}

// Exécute une réponse LDD/LMD : voir session-grade.js.
export function runSession(prefix, answer, probes, mode) {
  if (!SQL || oracleScript === null) {
    return { error: "Le moteur SQL est encore en cours de chargement : réessayez dans un instant." };
  }
  return runSessionAnswer(SQL, oracleScript, prefix, answer, probes, mode);
}

// Exécute une requête sur une base fraîche.
// mode "sql" : SQL écrit par l'étudiant, en syntaxe Oracle → exécuté comme Oracle
//   (oracle-run.js : contrôles stricts, traduction, en-têtes, erreurs expliquées).
// mode "algebra" : SQL généré par le compilateur d'algèbre (algebra.js), déjà en SQLite
//   et hors syntaxe Oracle → exécuté tel quel (identifiants entre guillemets compris).
// Renvoie { cols, rows } (résultat de la DERNIÈRE instruction) ou { error } ; une requête
// arrêtée par les garde-fous (execute.js) donne { error, interrupted: true }.
export function runQuery(sql, mode = "sql") {
  const { translated, ...result } = runQueryTranslated(sql, mode);
  return result;
}

// Même exécution, plus le SQL exécuté (translated : traduit d'Oracle, ou compilé de l'algèbre),
// pour le générateur (scripts/webtd-run.mjs) ; la page n'en a pas besoin.
export function runQueryTranslated(sql, mode = "sql") {
  if (!SQL || !snapshot) {
    return { error: "Le moteur SQL est encore en cours de chargement : réessayez dans un instant." };
  }
  // LDD (CREATE, ALTER, DROP…) : la session simulée, partie des données d'origine, le lit
  // comme Oracle (types, contraintes, dictionnaire), comme dans les bacs à sable.
  if (mode !== "algebra" && oracleScript !== null && hasDdl(sql)) {
    return { ...runDdlScript(SQL, oracleScript, sql, hourOnly), translated: null };
  }
  const db = new SQL.Database(snapshot);
  // Fonctions ORA_* : elles ne sont pas dans l'instantané, seulement la table DUAL.
  registerOracleFunctions(db);
  // Contraintes de clé étrangère appliquées, comme sous Oracle (désactivées par défaut
  // sous SQLite). Activées après le chargement des données, sur la copie de travail.
  db.run("PRAGMA foreign_keys = ON");
  try {
    if (mode !== "algebra") return runOracle(db, sql, { map: hourOnly });
    try {
      const last = executeAll(db, sql, hourOnly);
      if (!last) return { cols: [], rows: [], empty: true, translated: sql };
      // Le mode algèbre garde les noms du SQL compilé.
      return { cols: last.cols.map(scalarHeader), rows: last.rows, translated: sql };
    } catch (e) {
      if (e.interrupted) return { error: e.message, interrupted: true };
      return { error: String(e.message || e) };
    }
  } finally {
    db.close();
  }
}

// Garde de déterminisme du générateur (webtd-run.mjs) pour un script passé par la session
// (translated: null) : le même script, lignes non ordonnées produites dans l'ordre inverse.
export function runDdlReversed(sql) {
  return runDdlScript(SQL, oracleScript, sql, hourOnly, { reverse: true });
}

// Schéma de la base, pour l'autocomplétion : { tables:[...], columns:{table:[...]},
// allColumns:[...] } (noms d'origine, casse préservée). Mis en cache.
export function getSchema() {
  if (schemaCache) return schemaCache;
  const empty = { tables: [], columns: {}, allColumns: [] };
  if (!SQL || !snapshot) return empty;
  const db = new SQL.Database(snapshot);
  try {
    const tables = [];
    const columns = {};
    const res = db.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    if (res.length) {
      for (const row of res[0].values) {
        const t = row[0];
        tables.push(t);
        const info = db.exec(`PRAGMA table_info("${String(t).replace(/"/g, '""')}")`);
        columns[t] = info.length ? info[0].values.map((r) => r[1]) : []; // r[1] = name
      }
    }
    const seen = new Set();
    const allColumns = [];
    for (const t of tables) {
      for (const c of columns[t]) {
        const k = c.toLowerCase();
        if (!seen.has(k)) { seen.add(k); allColumns.push(c); }
      }
    }
    schemaCache = { tables, columns, allColumns };
    return schemaCache;
  } catch {
    return empty;
  } finally {
    db.close();
  }
}
