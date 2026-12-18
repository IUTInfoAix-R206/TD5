// oracle-run.js - exécute une instruction comme Oracle : la seule suite d'étapes de la
// simulation, pour la page TD (engine.js), la session (oracle-session.js) et, par la page, le
// générateur (scripts/webtd-run.mjs).
//
//   1. contrôles stricts sur le texte de l'étudiant (checkOracle), refus expliqué (explainStrict) ;
//   2. réécriture propre à l'appelant (prepare : la session complète DELETE FROM, etc.) ;
//   3. traduction de la syntaxe Oracle (translateOracle) ;
//   4. exécution (execute.js, avec ses garde-fous) : résultat de la dernière instruction ;
//   5. en-têtes d'Oracle, tirés du texte de l'étudiant (oracleHeaders) ;
//   ou, à l'échec, message d'Oracle expliqué (explainError, ou explain de l'appelant), à partir
//      du message de SQLite pour la requête écrite : le nom de l'enveloppe des sous-requêtes
//      scalaires ([ora-01427 #N]) n'y figure jamais (scalarMessage).
//
// La base est prête : setupOracle (fonctions ORA_*, table DUAL) déjà appelé sur elle, ou sur
// la base dont elle est la copie (registerOracleFunctions suffit alors).

import {
  checkOracle, translateOracle, expandJoinStars, oracleHeaders, sqliteColumns, scalarMessage, untranslatedHierarchy,
} from "./oracle-compat.js";
import { explainError, explainStrict, schemaOf, HIERARCHY_NOT_SIMULATED } from "./error-explain.js";
import { executeAll } from "./execute.js";
import { numericColumns, rewriteBlankPadded, rewriteTextLiterals, rewriteDateOperands, TYPES } from "./oracle-types.js";
import { readQuery } from "./query-reading.js";

// db : base sql.js ; statement : texte en syntaxe Oracle. Options :
//   known    noms créés entre guillemets avec des minuscules, connus avec cette casse (session) ;
//   prepare  (statement) → SQL à traduire ; ce qu'il lève n'est pas rattrapé (refus propre à
//            l'appelant, déjà rédigé) ;
//   columns  colonnes d'une table ou d'une vue pour développer les * (sqliteColumns) ;
//   explain  (message SQLite, sans nom interne) → message d'Oracle expliqué ; défaut : explainError ;
//   map      transformation de chaque cellule (heures seules de la page : hourOnly) ;
//   spent    compteur des garde-fous (execute.js budget()) partagé avec d'autres instructions ;
//   types    (schéma) → { table: [types d'Oracle] }, quand SQLite ne les garde pas (session).
//   chars    () → Map(relation → Map(colonne → CHAR ?)) : colonnes CHAR/NCHAR (session).
// Rend { cols, rows, translated } (empty: true si le texte n'a aucune instruction), ou
// { error } ; une interruption par les garde-fous rend { error, interrupted: true }, son
// message tel quel.
export function runOracle(db, statement, {
  known = null, prepare = null, columns = null, explain = null, map = null, spent = undefined, types = null,
  chars = null, finish = null,
} = {}) {
  let tables = null;
  const schema = () => {
    if (tables) return tables;
    tables = schemaOf(db);
    if (types) tables[TYPES] = types(tables);
    return tables;
  };
  const strict = checkOracle(statement, known, schema) ?? internalTable(statement);
  if (strict) return { error: explainStrict(statement, strict, schema) };
  const prepared = prepare ? prepare(statement) : statement;
  let translated = null;
  try {
    // Texte comparé à une colonne numérique : ORA-01722 à l'évaluation (rewriteTextLiterals),
    // après la traduction, qui a déjà traité les heures (ORA_HOUR_TEXT) et '' (NULL).
    // Valeurs CHAR comparées complétées par des blancs (rewriteBlankPadded) : littéraux, et colonnes
    // CHAR de la session (chars : Map(relation → Map(colonne → CHAR ?))).
    // * d'une jointure USING ou NATURAL : colonnes dans l'ordre d'Oracle (expandJoinStars).
    const columnsOf = columns ?? sqliteColumns(db);
    translated = rewriteBlankPadded(rewriteDateOperands(rewriteTextLiterals(translateOracle(expandJoinStars(prepared, columnsOf), { views: viewNames(db, prepared) }),
      numericColumns(schema())), schema()), chars ? chars() : null);
    if (finish) translated = finish(translated);
    const last = executeAll(db, translated, map, spent);
    if (!last) return { cols: [], rows: [], empty: true, translated };
    return { cols: oracleHeaders(statement, last.cols, columnsOf), rows: last.rows, translated };
  } catch (e) {
    if (e.interrupted) return { error: e.message, interrupted: true };
    const message = scalarMessage(String(e.message ?? e), statement);
    // Requête hiérarchique de forme non simulée : laissée telle quelle par la traduction, ou
    // sur une vue (sans rowid) ; l'erreur de SQLite n'en dit rien d'utile.
    if (translated !== null && (untranslatedHierarchy(translated) ||
        (/no such column: \S+\.rowid$/.test(message) && /\b_h\d+\b/.test(translated)))) {
      return { error: HIERARCHY_NOT_SIMULATED };
    }
    // Schéma relu : les instructions exécutées avant l'erreur ont pu le changer.
    return { error: explain ? explain(message) : explainError(statement, message, () => schemaOf(db)) };
  }
}

// Noms des vues de la base (majuscules), pour CONNECT BY sur une vue (translateOracle) ;
// null si l'instruction n'a pas de CONNECT BY.
export function viewNames(db, sql) {
  if (!/\bCONNECT\b/i.test(sql)) return null;
  const found = db.exec("SELECT upper(name) FROM sqlite_master WHERE type = 'view' " +
    "UNION ALL SELECT upper(name) FROM sqlite_temp_master WHERE type = 'view'");
  return new Set(found.length ? found[0].values.map(([n]) => n) : []);
}

// Table interne de SQLite (sqlite_master…) ou de la simulation (ora__…) : SQLite la lit, Oracle ne
// la connaît pas (ORA-00942). Le dictionnaire d'Oracle est dans USER_TABLES, USER_TAB_COLUMNS…
function internalTable(statement) {
  const reading = readQuery(statement);
  const nameAt = (k) => {
    const [kind, text] = reading.tokens[k];
    return kind === "qid" ? text.slice(1, -1) : text;
  };
  // Un WITH peut porter ce nom : la relation est alors la sienne.
  const ctes = new Set(reading.ctes.map((c) => nameAt(c.name).toUpperCase()));
  for (const rel of reading.relations) {
    if (rel.table === null) continue;
    const kind = reading.tokens[rel.table][0];
    const name = nameAt(rel.table);
    if (!/^(sqlite_|ora__)/i.test(name) || (rel.schema === null && ctes.has(name.toUpperCase()))) continue;
    const shown = kind === "qid" ? name : name.toUpperCase();
    return `ORA-00942: table or view "${shown}" does not exist - les noms en ${name.slice(0, name.indexOf("_") + 1).toLowerCase()}… ` +
      "sont réservés aux tables internes de la simulation, qu'Oracle ne connaît pas : le dictionnaire d'Oracle se lit dans USER_TABLES, " +
      "USER_TAB_COLUMNS, USER_CONSTRAINTS…";
  }
  return null;
}
