// execute.js - la seule boucle d'exécution de SQL dans SQLite, et ses garde-fous.
//
// Une requête sans fin (CTE récursive infinie, produit cartésien énorme) est interrompue au-delà
// de MAX_ROWS lignes produites ou de MAX_MS millisecondes. Si elle ne produit aucune ligne (COUNT,
// ORDER BY), SQLite ne rend pas la main : c'est l'exécutant qui est arrêté (interruptible.js,
// un peu au-delà de MAX_MS).
//
// Utilisé par oracle-run.js (requêtes et LMD de la page et de la session), engine.js (algèbre),
// oracle-session.js (LDD, dictionnaire, bacs à sable) et
// scripts/webtd-run.mjs (garde de déterminisme du générateur).

import { ordinaryStrings } from "./sql-tokens.js";

export const MAX_ROWS = 100000;
export const MAX_MS = 5000;

// Interruption par les garde-fous : e.interrupted vaut true, le message est celui montré à
// l'étudiant. Les appelants reconnaissent une interruption à ce champ, jamais au texte.
export class Interrupted extends Error {
  constructor() {
    super(`Requête interrompue : plus de ${MAX_ROWS} lignes ou plus de ${MAX_MS / 1000} s ` +
      "(requête récursive sans fin ou produit cartésien trop grand ?)");
    this.interrupted = true;
  }
}

// Compteur partagé par toutes les instructions d'une même exécution.
export function budget() {
  return { started: Date.now(), produced: 0 };
}

// Lignes d'une instruction préparée (sql.js), transformées par map si fourni.
export function collect(stmt, spent = budget(), map = null) {
  const rows = [];
  while (stmt.step()) {
    const row = stmt.get();
    rows.push(map ? row.map(map) : row);
    if (++spent.produced > MAX_ROWS || (spent.produced % 1000 === 0 && Date.now() - spent.started > MAX_MS)) {
      throw new Interrupted();
    }
  }
  return rows;
}

// Exécute toutes les instructions de sql : { cols, rows } de la dernière, ou null s'il n'y en a
// aucune (texte vide, commentaires seuls). Lève Interrupted ou l'erreur de SQLite.
// spent : compteur d'un script plus large (runDdlScript), sinon un compteur neuf.
export function executeAll(db, sql, map = null, spent = budget()) {
  let last = null;
  for (const stmt of db.iterateStatements(ordinaryStrings(sql))) {
    try {
      last = { cols: stmt.getColumnNames(), rows: collect(stmt, spent, map) };
    } catch (e) {
      stmt.free(); // l'itérateur ne libère une instruction qu'en passant à la suivante
      throw e;
    }
  }
  return last;
}
