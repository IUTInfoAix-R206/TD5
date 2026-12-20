// oracle-run.js - exécute une instruction comme Oracle : la seule suite d'étapes de la
// simulation, pour la page TD (engine.js), la session (oracle-session.js) et, par la page, le
// générateur (scripts/webtd-run.mjs).
//
//   1. contrôles stricts sur le texte de l'étudiant (checkOracle), refus expliqué (explainStrict) ;
//   2. réécriture propre à l'appelant (prepare : la session complète DELETE FROM, etc.) ;
//   3. traduction de la syntaxe Oracle (translateOracle) ;
//   4. exécution (execute.js, avec ses garde-fous) : résultat de la dernière instruction ;
//   5. conditions affichées TRUE et FALSE (booleanColumns), en-têtes d'Oracle, tirés du texte de l'étudiant (oracleHeaders) ;
//   ou, à l'échec, message d'Oracle expliqué (explainError, ou explain de l'appelant), à partir
//      du message de SQLite pour la requête écrite : le nom de l'enveloppe des sous-requêtes
//      scalaires ([ora-01427 #N]) n'y figure jamais (scalarMessage).
//
// La base est prête : setupOracle (fonctions ORA_*, table DUAL) déjà appelé sur elle, ou sur
// la base dont elle est la copie (registerOracleFunctions suffit alors).

import { translateOracle } from "./oracle-translate.js";
import { checkOracle } from "./oracle-checks.js";
import { expandJoinStars, oracleHeaders, sqliteColumns } from "./oracle-headers.js";
import { scalarMessage, SINGLE_ROW_ERROR } from "./oracle-scalar.js";
import { untranslatedHierarchy } from "./oracle-hierarchy.js";
import { joinOperators } from "./sql-tokens.js";
import { explainError, explainStrict, schemaOf, updatedTwice, HIERARCHY_NOT_SIMULATED } from "./error-explain.js";
import { executeAll } from "./execute.js";
import { numericColumns, rewriteBlankPadded, rewriteTextLiterals, rewriteDateOperands, rewriteMixedOperands, TYPES } from "./oracle-types.js";
import { rewriteArguments } from "./oracle-arguments.js";
import { rewriteFrames } from "./oracle-frames.js";
import { booleanColumns, deferConversions, showBooleans } from "./oracle-conditions.js";
import { readQuery, SqlReader } from "./query-reading.js";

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
  const prepared = joinOperators(prepare ? prepare(statement) : statement);
  // UPDATE dont un SET reçoit une sous-requête seule : ORA-30926 ou ORA-01427 d'Oracle quand elle rend
  // plusieurs lignes pour une ligne (setSubqueryRows), après les erreurs d'analyse de l'UPDATE. Un
  // SET scalaire n'est contrôlé que si SQLite lève ORA-01427 (base dans l'état d'avant l'instruction) ;
  // un n-uplet, que SQLite accepterait (première ligne), est contrôlé avant, et l'UPDATE annulé s'il réussit.
  const form = readSetSubqueries(statement);
  const verdict = () => setSubqueryRows(form, (sql) => {
    const r = runOracle(db, sql, { known, columns, types, chars, spent });
    return r.error ? null : r.rows;
  }, schema);
  const early = form?.tuple ? verdict() : null;
  if (early) db.run("SAVEPOINT ora__set_rows");
  const undo = () => {
    if (early) db.run("ROLLBACK TO ora__set_rows; RELEASE ora__set_rows");
  };
  let translated = null;
  try {
    // Texte comparé à une colonne numérique : ORA-01722 à l'évaluation (rewriteTextLiterals),
    // après la traduction, qui a déjà traité les heures (ORA_HOUR_TEXT) et '' (NULL).
    // Valeurs CHAR comparées complétées par des blancs (rewriteBlankPadded) : littéraux, et colonnes
    // CHAR de la session (chars : Map(relation → Map(colonne → CHAR ?))).
    // * d'une jointure USING ou NATURAL : colonnes dans l'ordre d'Oracle (expandJoinStars).
    const columnsOf = columns ?? sqliteColumns(db);
    translated = rewriteMixedOperands(rewriteDateOperands(rewriteTextLiterals(
      translateOracle(expandJoinStars(prepared, columnsOf), { views: viewNames(db, prepared) }),
      numericColumns(schema())), schema()), schema());
    // Arguments et conditions de types incompatibles : SQLite lit d'abord les noms de la requête
    // (ORA-00942, ORA-00904), comme Oracle, avant que ce refus ne soit levé.
    const typed = rewriteArguments(translated, schema());
    if (typed.error) {
      db.prepare(translated).free();
      throw typed.error;
    }
    const framed = rewriteFrames(typed.sql, schema());
    if (framed.error) throw framed.error;
    translated = rewriteBlankPadded(deferConversions(framed.sql, schema()), chars ? chars() : null);
    if (finish) translated = finish(translated);
    const last = executeAll(db, translated, map, spent);
    if (early) {
      undo();
      return { error: early };
    }
    if (!last) return { cols: [], rows: [], empty: true, translated };
    return { cols: oracleHeaders(statement, last.cols, columnsOf), rows: showBooleans(last.rows, booleanColumns(translated, schema(), last.cols)), translated };
  } catch (e) {
    undo();
    if (e.interrupted) return { error: e.message, interrupted: true };
    const message = scalarMessage(String(e.message ?? e), statement);
    if (form && message.startsWith("ORA-01427")) {
      const rows = early ?? verdict();
      if (rows) return { error: rows };
    }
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

// UPDATE dont un SET reçoit une sous-requête seule (c = (SELECT …), (a, b) = (SELECT …)) :
// { table, qualifier (alias, sinon la table), target (texte de la cible), where (texte, ou null),
// subs (textes des sous-requêtes), tuple (l'une affecte un n-uplet) }, ou null.
export function readSetSubqueries(statement) {
  const r = new SqlReader(statement);
  const t = r.t;
  const statements = r.reading().statements.filter((st) => st.end > st.start);
  if (!r.isWord(0, "UPDATE") || statements.length !== 1) return null;
  const last = statements[0].end;                // « ; » final exclu
  const name = (k) => (t[k].kind === "qid" ? t[k].text.slice(1, -1) : t[k].upper);
  let k = r.isOp(2, ".") ? 3 : 1;
  if (!["id", "qid"].includes(t[k]?.kind)) return null;
  const table = name(k++);
  let qualifier = table;
  if (["id", "qid"].includes(t[k]?.kind) && !r.isWord(k, "SET")) qualifier = name(k++);
  if (!r.isWord(k, "SET")) return null;
  const set = k;
  let end = k + 1;
  for (let depth = 0; end < last && !(depth === 0 && r.isWord(end, "WHERE", "RETURNING")); end++) {
    depth += (r.isOp(end, "(") ? 1 : 0) - (r.isOp(end, ")") ? 1 : 0);
  }
  const subs = [];
  let tuple = false;
  for (const [a, b] of r.splitTop(set + 1, end)) {
    let eq = a;
    for (let depth = 0; eq < b && !(depth === 0 && r.isOp(eq, "=")); eq++) depth += (r.isOp(eq, "(") ? 1 : 0) - (r.isOp(eq, ")") ? 1 : 0);
    let [x, y] = [eq + 1, b];
    while (x < y && r.isOp(x, "(") && r.matchParen(x, y) === y - 1 && !r.isWord(x + 1, "SELECT", "WITH")) [x, y] = [x + 1, y - 1];
    if (x + 1 < y - 1 && r.isOp(x, "(") && r.matchParen(x, y) === y - 1) {
      subs.push(statement.slice(t[x + 1].start, t[y - 1].start));
      tuple ||= r.isOp(a, "(");
    }
  }
  if (!subs.length) return null;
  let stop = t.findIndex((_, m) => m > end && m < last && r.isWord(m, "RETURNING"));
  if (stop < 0) stop = last;
  if (r.isWord(end, "WHERE") && end + 1 >= stop) return null;   // WHERE vide : erreur de l'UPDATE
  const where = r.isWord(end, "WHERE") ? statement.slice(t[end + 1].start, t[stop - 1].end) : null;
  return { table, qualifier, target: statement.slice(t[1].start, t[set].start), where, subs, tuple };
}

// Sous-requêtes d'un SET (readSetSubqueries) qui rendent plus d'une ligne pour une ligne modifiée.
// Oracle 23ai réécrit en jointure celle qu'il peut (joined) et lève alors ORA-30926 (ligne modifiée
// deux fois) ; sinon ORA-01427, qui l'emporte dès qu'une sous-requête non réécrite rend plusieurs
// lignes. rows(sql) : lignes d'une requête Oracle, null si elle échoue (l'UPDATE dira son erreur).
// Rend le message d'Oracle, ou null. Relevé sous Oracle 23ai (sonde « UPDATE dont la sous-requête du
// SET rend plusieurs lignes ») ; écart connu : Oracle ne lève rien quand la première valeur écrite
// dans une ligne est sa valeur actuelle (selon le plan d'exécution).
export function setSubqueryRows(form, rows, schema = () => ({})) {
  const { table, qualifier, target, where, subs } = form;
  let twice = false;
  for (const sub of subs) {
    // Retours à la ligne : un commentaire « -- » en fin de texte ne masque pas la suite.
    const found = rows(`SELECT 1 FROM ${target} WHERE ${where === null ? "" : `(${where}\n) AND `}` +
      `(SELECT COUNT(*) FROM (${sub}\n)) > 1 FETCH FIRST 1 ROWS ONLY`);
    if (found === null) return null;
    if (!found.length) continue;
    if (!joined(sub, qualifier, table, schema)) return SINGLE_ROW_ERROR;
    twice = true;
  }
  return twice ? updatedTwice(table) : null;
}

// Fonctions et opérateurs qui changent NULL en valeur : Oracle ne réécrit pas en jointure une
// sous-requête dont la liste en a (relevé sous Oracle 23ai), ni une liste qui a une sous-requête.
const NULL_AWARE = ["NVL", "NVL2", "COALESCE", "DECODE", "NULLIF", "CASE", "CONCAT", "REPLACE", "SELECT"];

// La sous-requête (texte) d'un SET qu'Oracle 23ai réécrit en jointure : un seul bloc SELECT (WITH,
// jointures, DISTINCT et vues admis ; sans GROUP BY, HAVING, FETCH, CONNECT BY ni opération
// ensembliste), dont le WHERE est une conjonction (AND, sans OR au premier niveau) qui a une égalité
// entre la table modifiée et ses relations, et dont la liste ne lit pas la table modifiée ni n'a de
// fonction de NULL_AWARE ou de ||. Une colonne non qualifiée est de la table modifiée quand aucune
// relation de la sous-requête ne l'a (relation inconnue du schéma : réputée l'avoir).
function joined(sub, qualifier, table, schema) {
  const s = new SqlReader(sub);
  const q = s.reading();
  const main = q.selects.filter((sel) => q.blockOf(sel.k) === 0);
  if (main.length !== 1) return false;
  const [sel] = main;
  if (["GROUP", "HAVING", "FETCH", "OFFSET", "LIMIT", "CONNECT", "START"].some((c) => sel.clauses[c] !== undefined)) return false;
  const tables = schema();
  const columnsOf = (n) => {
    const key = Object.keys(tables).find((x) => x.toUpperCase() === n.toUpperCase());
    return key === undefined ? null : tables[key].map((c) => String(c).toUpperCase());
  };
  const own = columnsOf(table) ?? [];
  const ctes = new Set(q.ctes.map((c) => s.t[c.name].upper));
  const inner = sel.from.map((rel) => (rel.table === null || ctes.has(s.t[rel.table].upper) ? null
    : columnsOf(s.t[rel.table].kind === "qid" ? s.t[rel.table].text.slice(1, -1) : s.t[rel.table].text)));
  const unq = (k) => (s.t[k].kind === "qid" ? s.t[k].text.slice(1, -1) : s.t[k].upper);
  // Une relation de la sous-requête nommée comme la table modifiée (ou son alias) la masque.
  const hidden = sel.from.some((rel) => [rel.alias, rel.alias === null ? rel.table : null]
    .some((m) => m !== null && m !== undefined && unq(m) === qualifier));
  // Le jeton k (du bloc principal) lit la table modifiée.
  const outer = (k) => {
    if (!["id", "qid"].includes(s.t[k].kind) || q.blockOf(k) !== 0) return false;
    if (s.isOp(k + 1, ".")) return !hidden && unq(k) === qualifier;
    if (s.isOp(k - 1, ".") || s.isOp(k + 1, "(")) return false;
    const c = unq(k);
    return own.includes(c) && inner.every((cols) => cols !== null && !cols.includes(c));
  };
  const reads = (a, b) => {
    for (let m = a; m < b; m++) if (outer(m)) return true;
    return false;
  };
  const [ia, ib] = [sel.k + 1, sel.first];
  for (let m = ia; m < ib; m++) {
    if (s.isOp(m, "||") || (s.t[m].kind === "id" && NULL_AWARE.includes(s.t[m].upper))) return false;
  }
  if (reads(ia, ib)) return false;
  const region = sel.region("WHERE");
  if (!region) return false;
  const [wa, wb] = region;
  const parts = [];
  let start = wa;
  for (let m = wa, depth = 0; m <= wb; m++) {
    if (m < wb && s.isOp(m, "(")) depth++;
    else if (m < wb && s.isOp(m, ")")) depth--;
    else if (m === wb || (depth === 0 && s.isWord(m, "AND"))) {
      parts.push([start, m]);
      start = m + 1;
    } else if (depth === 0 && s.isWord(m, "OR")) return false;
  }
  return parts.some(([a, b]) => {
    let eq = -1;
    for (let m = a, depth = 0; m < b; m++) {
      depth += (s.isOp(m, "(") ? 1 : 0) - (s.isOp(m, ")") ? 1 : 0);
      if (depth === 0 && s.isOp(m, "=")) { eq = m; break; }
    }
    return eq > a && reads(a, eq) !== reads(eq + 1, b);
  });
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
    const { kind, text } = reading.tokens[k];
    return kind === "qid" ? text.slice(1, -1) : text;
  };
  // Un WITH peut porter ce nom : la relation est alors la sienne.
  const ctes = new Set(reading.ctes.map((c) => nameAt(c.name).toUpperCase()));
  for (const rel of reading.relations) {
    if (rel.table === null) continue;
    const kind = reading.tokens[rel.table].kind;
    const name = nameAt(rel.table);
    if (!/^(sqlite_|ora__)/i.test(name) || (rel.schema === null && ctes.has(name.toUpperCase()))) continue;
    const shown = kind === "qid" ? name : name.toUpperCase();
    return `ORA-00942: table or view "${shown}" does not exist - les noms en ${name.slice(0, name.indexOf("_") + 1).toLowerCase()}… ` +
      "sont réservés aux tables internes de la simulation, qu'Oracle ne connaît pas : le dictionnaire d'Oracle se lit dans USER_TABLES, " +
      "USER_TAB_COLUMNS, USER_CONSTRAINTS…";
  }
  return null;
}
