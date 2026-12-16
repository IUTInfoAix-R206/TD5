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
  checkOracle, translateOracle, oracleHeaders, sqliteColumns, scalarMessage, untranslatedHierarchy,
} from "./oracle-compat.js";
import { explainError, explainStrict, schemaOf, HIERARCHY_NOT_SIMULATED } from "./error-explain.js";
import { executeAll } from "./execute.js";
import { numericColumns, rewriteTextLiterals, TYPES } from "./oracle-types.js";

// db : base sql.js ; statement : texte en syntaxe Oracle. Options :
//   known    noms créés entre guillemets avec des minuscules, connus avec cette casse (session) ;
//   prepare  (statement) → SQL à traduire ; ce qu'il lève n'est pas rattrapé (refus propre à
//            l'appelant, déjà rédigé) ;
//   columns  colonnes d'une table ou d'une vue pour développer les * (sqliteColumns) ;
//   explain  (message SQLite, sans nom interne) → message d'Oracle expliqué ; défaut : explainError ;
//   map      transformation de chaque cellule (heures seules de la page : hourOnly) ;
//   spent    compteur des garde-fous (execute.js budget()) partagé avec d'autres instructions ;
//   types    (schéma) → { table: [types d'Oracle] }, quand SQLite ne les garde pas (session).
// Rend { cols, rows, translated } (empty: true si le texte n'a aucune instruction), ou
// { error } ; une interruption par les garde-fous rend { error, interrupted: true }, son
// message tel quel.
export function runOracle(db, statement, {
  known = null, prepare = null, columns = null, explain = null, map = null, spent = undefined, types = null,
} = {}) {
  let tables = null;
  const schema = () => {
    if (tables) return tables;
    tables = schemaOf(db);
    if (types) tables[TYPES] = types(tables);
    return tables;
  };
  const strict = checkOracle(statement, known, schema);
  if (strict) return { error: explainStrict(statement, strict, schema) };
  const prepared = prepare ? prepare(statement) : statement;
  let translated = null;
  try {
    // Texte comparé à une colonne numérique : ORA-01722 à l'évaluation (rewriteTextLiterals),
    // après la traduction, qui a déjà traité les heures (ORA_HOUR_TEXT) et '' (NULL).
    translated = rewriteTextLiterals(translateOracle(prepared), numericColumns(schema()));
    const last = executeAll(db, translated, map, spent);
    if (!last) return { cols: [], rows: [], empty: true, translated };
    return { cols: oracleHeaders(statement, last.cols, columns ?? sqliteColumns(db)), rows: last.rows, translated };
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
