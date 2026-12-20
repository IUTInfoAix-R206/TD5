// oracle-types.js - types comparés ou réunis, et jointures sans condition, lus comme Oracle 23ai.
//
// SQLite compare et réunit des valeurs de tous types ; Oracle exige des types compatibles
// (familles : nombre, texte, date ; NULL va avec tout).
//   checkTypes (contrôle strict, appelé par checkOracle ; types déclarés lus dans le schéma,
//   propriété types de schemaOf) refuse comme Oracle :
//   - JOIN (hors NATURAL et CROSS) sans ON ni USING : ORA-02000 ;
//   - a, b JOIN c ON … qui cite a : la virgule sépare a de la jointure, ORA-00904 ;
//   - branches d'une opération ensembliste de nombres de colonnes différents (ORA-01789) ou de
//     familles différentes (ORA-01790) ;
//   - nombre comparé à une date (=, <>, <, >, IN, NOT IN, sous-requête), branches d'un CASE de
//     familles différentes : ORA-00932, qui cite l'expression fautive ;
//   - opérateur de comparaison suivi d'une liste (a = (1, 2)) : ORA-01797.
//   rewriteTextLiterals (traduction, idempotente) : colonne comparée à un texte qui n'est pas un
//   nombre (k = 'SECONDE', IN, BETWEEN) : le texte passe par ORA_NUM_TEXT(colonne, texte), qui
//   lève ORA-01722 quand la valeur de la ligne est un nombre (Oracle convertit alors le texte),
//   et seulement si une ligne est lue, comme Oracle.
//   rewriteMixedOperands (traduction, après rewriteDateOperands) : texte comparé à un nombre ou à une
//   date (colonne, calcul, sous-requête) : converti comme Oracle, ORA-01722 si ce n'est pas un nombre.
//   rewriteCommaJoins (traduction) : a, b JOIN c ON … → a, (b JOIN c ON …) : SQLite lit sinon
//   (a, b) JOIN c, ce qui change le résultat d'une jointure externe.
// Tests : scripts/test-oracle-types.mjs ; sous Oracle, sonde « types et jointures ».
import { isSign } from "./oracle-syntax.js";
import { SqlReader } from "./query-reading.js";
import { readExpression, readCase } from "./expression-reading.js";

// Types déclarés d'un schéma (schemaOf), dans l'ordre des colonnes : schema[TYPES] = { table: [types] }.
// Clé symbole : la forme { table: [colonnes] } ne change pas, et une table nommée types ne la masque pas.
export const TYPES = Symbol("types déclarés");

// Clés étrangères d'une colonne : schema[FOREIGN] = () => [{ table, column, parent, key }] (majuscules).
export const FOREIGN = Symbol("clés étrangères");

const SET_OPS = ["UNION", "INTERSECT", "MINUS", "EXCEPT"];
const COMPARE = ["=", "<>", "!=", "^=", "<", ">", "<=", ">="];
const JOIN_HEAD = ["JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "NATURAL", "CROSS"];
const NUMERIC_TEXT = /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i;

// ── ORA-01722 à l'exécution ──────────────────────────────────────────────────

export function oraNumText(v, text) {
  if (typeof v === "number" && typeof text === "string" && !NUMERIC_TEXT.test(text)) {
    throw `ORA-01722: invalid number - '${text}' n'est pas un nombre : comparé à une colonne numérique, ` +
      "Oracle le convertit en nombre. Écrivez un nombre (sans apostrophes), ou comparez une colonne de texte.";
  }
  return text;
}

function nameAt(r, k) {
  const { kind, text, upper } = r.t[k];
  if (kind === "qid" && text.startsWith("[")) return text.slice(1, -1).toUpperCase();   // "X" traduit
  return kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : upper;
}

// Référence de colonne simple (c, t.c) qui finit en k (dernier jeton) ou commence en k : [début, fin[.
function columnEndingAt(r, k) {
  if (!["id", "qid"].includes(r.t[k]?.kind) || r.isOp(k + 1, "(") || r.isOp(k + 1, ".")) return null;
  if (r.t[k].kind === "id" && KEYWORD_LIKE.has(r.t[k].upper)) return null;
  return k >= 2 && r.isOp(k - 1, ".") && ["id", "qid"].includes(r.t[k - 2].kind) ? [k - 2, k + 1] : [k, k + 1];
}
function columnStartingAt(r, k) {
  if (!["id", "qid"].includes(r.t[k]?.kind) || r.isOp(k - 1, ".")) return null;
  if (r.t[k].kind === "id" && KEYWORD_LIKE.has(r.t[k].upper)) return null;
  if (r.isOp(k + 1, ".") && ["id", "qid"].includes(r.t[k + 2]?.kind) && !r.isOp(k + 3, "(") && !r.isOp(k + 3, ".")) return [k, k + 3];
  return r.isOp(k + 1, "(") || r.isOp(k + 1, ".") ? null : [k, k + 1];
}
const KEYWORD_LIKE = new Set(["SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "NULL", "IN", "BETWEEN", "LIKE", "IS",
  "CASE", "WHEN", "THEN", "ELSE", "END", "SYSDATE", "LEVEL", "ROWNUM", "PRIOR", "EXISTS", "ANY", "ALL", "SOME",
  "DATE", "TRUE", "FALSE", "ON", "USING", "HAVING", "BY", "ORDER", "GROUP", "SET", "VALUES", "DEFAULT", "AS"]);
const isText = (r, k) => r.t[k]?.kind === "str" && r.t[k].text.startsWith("'") && !/^[nNqQ]/.test(r.t[k].text);
const textValue = (r, k) => r.t[k].text.replace(/^[Nn]/, "").slice(1, -1).replace(/''/g, "'");
// Texte constant qui commence en k : littéral, ou concaténation de littéraux (ORA_CONCAT('a', 'b')
// après la traduction de ||). { end (exclu), value } ou null.
function constantText(r, k) {
  if (isText(r, k)) return { end: k + 1, value: textValue(r, k) };
  if (!r.isWord(k, "ORA_CONCAT") || !r.isOp(k + 1, "(")) return null;
  const close = r.matchParen(k + 1, r.t.length);
  if (close === null) return null;
  const parts = r.splitTop(k + 2, close);
  if (parts.length !== 2) return null;
  const values = [];
  for (const [a, b] of parts) {
    const part = constantText(r, a);
    if (!part || part.end !== b) return null;
    values.push(part.value);
  }
  return { end: close + 1, value: values.join("") };
}

// Noms (en majuscules) des colonnes déclarées numériques dans au moins une table du schéma.
export function numericColumns(schema) {
  const names = new Set();
  for (const [table, cols] of Object.entries(schema ?? {})) {
    const declared = schema[TYPES]?.[table] ?? [];
    cols.forEach((c, i) => { if (FAMILY(declared[i]) === "NUMBER") names.add(String(c).toUpperCase()); });
  }
  return names;
}

// Lecture des dates d'une requête traduite : famille des colonnes, appels, et isDate(a, b) :
// l'expression [a, b[ est-elle une date (colonne DATE, littéral, appel qui rend une date) ?
function dateReader(r, reading, schema) {
  const t = r.t;
  const { types, family } = resolver(r, reading, schema, { exactDate: true });
  // « ( » de chaque « ) » : lecture des opérandes vers la gauche.
  const opening = new Map();
  for (let k = 0, stack = []; k < t.length; k++) {
    if (r.isOp(k, "(")) stack.push(k);
    else if (r.isOp(k, ")") && stack.length) opening.set(k, stack.pop());
  }
  const close = (k) => r.matchParen(k, t.length);
  const callName = (a) => (t[a]?.kind === "id" && r.isOp(a + 1, "(") && !(a > 0 && r.isOp(a - 1, ".")) &&
    !KEYWORD_LIKE.has(t[a].upper) ? t[a].upper : null);
  // Expression [a, b[ qui est une date.
  const isDate = (a, b) => {
    if (b <= a) return false;
    if (b - a <= 3 && family(a, b) === "DATE") return true;
    if (r.isOp(a, "(") && close(a) === b - 1) {
      // Littéral DATE '…', traduit en ('AAAA-MM-JJ').
      if (b - a === 3 && t[a + 1].kind === "str" && ISO_DATE.test(t[a + 1].text)) return true;
      return !r.isWord(a + 1, "SELECT", "WITH") && isDate(a + 1, b - 1);
    }
    const name = callName(a);
    if (!name || close(a + 1) !== b - 1) return false;
    if (DATE_CALLS.includes(name)) return true;
    const args = r.splitTop(a + 2, b - 1);
    if (name === "ORA_SUB") return args.length === 2 && isDate(...args[0]) && !isDate(...args[1]);
    if (name === "ORA_ADD") return args.length === 2 && (isDate(...args[0]) || isDate(...args[1]));
    return DATE_OF_FIRST.includes(name) && args.length > 0 && isDate(...args[0]);
  };
  return { types, family, opening, close, callName, isDate };
}

// Éléments du SELECT principal d'une requête traduite (texte d'une vue) qui sont des dates :
// un booléen par élément, null quand un élément est * ou t.* ou sans types déclarés.
export function dateItems(sql, schema) {
  if (!schema?.[TYPES]) return null;
  const r = new SqlReader(sql);
  const reading = r.reading();
  // 1re branche entre parenthèses ((SELECT …) UNION …) : son SELECT, le premier du texte.
  let depth = 0, at = r.isOp(0, "(") ? r.t.findIndex((x, k) => r.isWord(k, "SELECT")) : -1;
  for (let k = 0; k < r.t.length && at < 0; k++) {
    if (r.isOp(k, "(")) depth++;
    else if (r.isOp(k, ")")) depth--;
    else if (depth === 0 && r.isWord(k, "SELECT")) at = k;
  }
  const sel = reading.selects.find((s) => s.k === at);
  if (!sel || sel.items.some(([a, b]) => r.isOp(b - 1, "*"))) return null;
  const { isDate } = dateReader(r, reading, schema);
  return sel.items.map(([a, b]) => isDate(a, b));
}

// Conversions implicites d'une date, faites par Oracle avec le format par défaut (DD-MON-RR) et
// que SQLite, qui range la date en texte ISO, ne fait pas. Une expression est une date si c'est
// une colonne déclarée DATE (résolue par le FROM, resolver : un alias de table dérivée ou de
// CTE n'est pas une date), SYSDATE, TO_DATE, ADD_MONTHS, LAST_DAY, NEXT_DAY, CAST(… AS DATE),
// TRUNC, ROUND, MIN, MAX, NVL, COALESCE d'une date, date + ou - un nombre, ou l'une d'elles
// entre parenthèses :
//   - texte constant comparé à une date (=, <, BETWEEN, IN, DECODE) ou affecté
//     à une colonne DATE (SET, VALUES) : converti en date (ORA_TEXT_DATE), donc '04-MAY-04'
//     trouve la date et '2004-05-04' lève ORA-01861 ; colonne de texte comparée à une date :
//     convertie de même, ligne par ligne ;
//   - date lue comme un texte (LIKE, ||, CONCAT, SUBSTR, LENGTH, UPPER…, TO_DATE d'une date)
//     ou affectée à une colonne de texte (SET) : ORA_TO_CHAR(date, NULL).
// Appliquée après la traduction (noms ORA_*, littéral DATE '…' traduit en ('…')).
const TEXT_FIRST = ["ORA_SUBSTR", "ORA_LENGTH", "UPPER", "LOWER", "ORA_UPPER", "ORA_LOWER", "ORA_INSTR", "ORA_REPLACE", "ORA_LTRIM", "ORA_RTRIM",
  "ORA_LPAD", "ORA_RPAD", "ORA_INITCAP", "INITCAP", "ORA_TO_DATE"];
const DATE_CALLS = ["ORA_SYSDATE", "ORA_TO_DATE", "ORA_ADD_MONTHS", "ORA_LAST_DAY", "NEXT_DAY", "ORA_NEXT_DAY", "ORA_CAST_DATE"];
const DATE_OF_FIRST = ["ORA_TRUNC", "ORA_ROUND", "MIN", "MAX", "MEDIAN", "ORA_NVL", "COALESCE", "ORA_AS_DATE"];
const DATE_ARG_FIRST = ["ORA_ADD_MONTHS", "ORA_LAST_DAY", "NEXT_DAY", "ORA_NEXT_DAY"];
const ISO_DATE = /^'\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?'$/;
export function rewriteDateOperands(sql, schema) {
  const declared = schema?.[TYPES];
  if (!declared) return sql;
  const r = new SqlReader(sql);
  const t = r.t;
  // Sans colonne DATE, seules les affectations (nombre rangé dans une colonne de texte) sont réécrites.
  const dates = Object.values(declared).some((cols) => cols.some((d) => FAMILY(d) === "DATE"));
  if (!dates && !t.some((x, m) => r.isWord(m, "INSERT", "UPDATE", "ORA_CAST_TEXT"))) return sql;
  if (!t.length || r.isWord(0, "ALTER") || (r.isWord(0, "CREATE") && !r.t.some((x, m) => r.isWord(m, "VIEW")))) return sql;
  const reading = r.reading();
  const { types, family, opening, close, callName, isDate } = dateReader(r, reading, schema);
  // Opérande qui finit en k (colonne, appel, parenthèses) ou commence en k : [début, fin[.
  const endingAt = (k) => {
    if (k < 0) return null;
    if (r.isOp(k, ")") && opening.has(k)) {
      const open = opening.get(k);
      return callName(open - 1) ? [open - 1, k + 1] : [open, k + 1];
    }
    return columnEndingAt(r, k);
  };
  const startingAt = (k) => {
    if (callName(k)) { const c = close(k + 1); return c === null ? null : [k, c + 1]; }
    if (r.isOp(k, "(")) { const c = close(k); return c === null ? null : [k, c + 1]; }
    return columnStartingAt(r, k);
  };
  const dateAt = (span) => span !== null && isDate(...span);
  const textColumn = (span) => span !== null && span[1] - span[0] <= 3 && family(...span) === "CHAR";
  const wraps = [];    // [début, fin[ en jetons, préfixe, suffixe
  const asDate = (k) => {
    const text = constantText(r, k);
    if (text) wraps.push([k, text.end, "ORA_TEXT_DATE(", ")"]);
    return text;
  };
  const toChar = (a, b) => wraps.push([a, b, "ORA_TO_CHAR(", ", NULL)"]);
  const toDate = (a, b) => wraps.push([a, b, "ORA_TEXT_DATE(", ")"]);
  for (let k = 0; k < t.length; k++) {
    if (t[k].kind === "op" && COMPARE.includes(t[k].text)) {
      if (inSet(r, k)) continue;
      const left = endingAt(k - 1), right = startingAt(k + 1);
      if (dateAt(left)) {
        if (!asDate(k + 1) && textColumn(right)) toDate(...right);
      } else if (dateAt(right)) {
        if (isText(r, k - 1) && !r.isOp(k - 2, ".", "||")) asDate(k - 1);
        else if (textColumn(left)) toDate(...left);
      }
    } else if (r.isWord(k, "BETWEEN")) {
      if (!dateAt(endingAt(k > 0 && r.isWord(k - 1, "NOT") ? k - 2 : k - 1))) continue;
      const low = asDate(k + 1);
      const and = low ? low.end : null;
      if (and !== null && r.isWord(and, "AND")) asDate(and + 1);
    } else if (r.isWord(k, "IN") && r.isOp(k + 1, "(") && !r.isWord(k + 2, "SELECT", "WITH")) {
      if (!dateAt(endingAt(k > 0 && r.isWord(k - 1, "NOT") ? k - 2 : k - 1))) continue;
      const c = close(k + 1);
      if (c === null) continue;
      for (const [a, b] of r.splitTop(k + 2, c)) if (constantText(r, a)?.end === b) asDate(a);
    } else if (r.isWord(k, "IS") && r.isOp(k + 1, "(")) {
      // DECODE(d, 'x', …) traduit : CASE WHEN (d) IS ('x') THEN …
      const c = close(k + 1);
      if (c !== null && dateAt(endingAt(k - 1)) && constantText(r, k + 2)?.end === c) asDate(k + 2);
    } else if (r.isWord(k, "ORA_DATE_TEXT") && r.isOp(k + 1, "(")) {
      const c = close(k + 1);
      if (c !== null && isDate(k + 2, c)) wraps.push([k, c + 1, "", "", "ORA_TO_CHAR(" + sql.slice(t[k + 2].start, t[c - 1].end) + ", NULL)"]);
    } else if (callName(k)) {
      const name = callName(k);
      const c = close(k + 1);
      if (c === null) continue;
      const args = r.splitTop(k + 2, c);
      const targets = name === "ORA_CONCAT" || name === "CONCAT" ? args : name === "ORA_TRIM" ? args.slice(-1) :
        TEXT_FIRST.includes(name) ? args.slice(0, 1) : [];
      for (const [a, b] of targets) if (isDate(a, b)) toChar(a, b);
      // CAST d'une date en texte : refusé si elle n'y tient pas, au lieu d'être coupé.
      if (name === "ORA_CAST_TEXT" && isDate(...args[0])) {
        wraps.push([...args[0], "ORA_CAST_DAY(", `, ${sql.slice(t[args[1][0]].start, t[args[2][1] - 1].end)})`]);
      }
      // Argument date d'une fonction de date : un texte y est converti (MONTHS_BETWEEN(d, '01-JAN-85')).
      const dated = name === "ORA_MONTHS_BETWEEN" ? args : DATE_ARG_FIRST.includes(name) ? args.slice(0, 1) : [];
      for (const [a, b] of dated) if (constantText(r, a)?.end === b) asDate(a);
    }
  }
  // Affectations : UPDATE … SET col = valeur ; INSERT INTO t [(cols)] VALUES (…).
  const columnType = (table, c) => types[table]?.[c] ?? null;
  // Valeur sans nombre possible : texte constant, NULL, DEFAULT.
  // Un entier écrit tel quel l'est déjà comme Oracle, et ORA_NUM_IN, qui le recevrait en flottant,
  // perdrait les chiffres au-delà de 2^53.
  const integer = (a, b) => (b === a + 1 || (b === a + 2 && r.isOp(a, "-", "+"))) && /^\d{1,18}$/.test(t[b - 1].text);
  const notNumber = (a, b) => constantText(r, a)?.end === b || (b === a + 1 && r.isWord(a, "NULL", "DEFAULT")) || integer(a, b);
  const assign = (table, c, a, b, query = false) => {
    const kind = columnType(table, c);
    const text = constantText(r, a);
    if (kind === "DATE" && text?.end === b && !query) wraps.push([a, b, "ORA_TEXT_DATE_IN(", `, '${c.replace(/'/g, "''")}')`]);
    else if (kind === "CHAR" && isDate(a, b) && !query) toChar(a, b);
    // Nombre rangé dans une colonne de texte : écrit comme Oracle (ORA_NUM_IN : .5 et non 0.5).
    else if (kind === "CHAR" && !notNumber(a, b)) wraps.push([a, b, "ORA_NUM_IN(", ")"]);
  };
  for (const st of reading.statements) {
    const head = st.start;
    if (r.isWord(head, "UPDATE")) {
      const target = reading.relations.find((i) => i.at === head);
      const set = t.findIndex((x, m) => m > head && m < st.end && reading.blockOf(m) === reading.blockOf(head) && r.isWord(m, "SET"));
      if (!target || target.table === null || set < 0) continue;
      let stop = set + 1, depth = 0;
      for (; stop < st.end; stop++) {
        if (r.isOp(stop, "(")) depth++;
        else if (r.isOp(stop, ")")) depth--;
        else if (depth === 0 && r.isWord(stop, "WHERE", "RETURNING", "RETURN", "LOG")) break;
      }
      for (const [a, b] of r.splitTop(set + 1, stop)) {
        const eq = r.isOp(a + 1, "=") ? a + 1 : r.isOp(a + 1, ".") && r.isOp(a + 3, "=") ? a + 3 : -1;
        if (eq < 0) continue;
        assign(nameAt(r, target.table), nameAt(r, eq - 1), eq + 1, b);
      }
    } else if (r.isWord(head, "INSERT") && r.isWord(head + 1, "INTO")) {
      const target = reading.relations.find((i) => i.at === head + 1);
      if (!target || target.table === null) continue;
      const table = nameAt(r, target.table);
      let m = (target.alias ?? target.table) + 1;
      let cols = Object.keys(types[table] ?? {});
      if (r.isOp(m, "(") && !r.isWord(m + 1, "SELECT", "WITH")) {
        const c = close(m);
        if (c === null) continue;
        cols = r.splitTop(m + 1, c).map(([a, b]) => nameAt(r, b - 1));
        m = c + 1;
      }
      if (r.isWord(m, "SELECT")) {
        // INSERT … SELECT : chaque élément de la liste de la requête, dans l'ordre des colonnes.
        // Opération ensembliste (UNION, MINUS…) : rien, Oracle compare les nombres avant de les
        // écrire, et une branche enveloppée deviendrait du texte face aux nombres de l'autre.
        const top = reading.blockOf(m);
        const sel = reading.selects.find((x) => x.k === m);
        const setOp = t.some((x, k) => k > m && k < st.end && r.isWord(k, "UNION", "INTERSECT", "EXCEPT", "MINUS")
          && (reading.blockOf(k) === top || reading.blocks[reading.blockOf(k)]?.kind === "branch"));
        if (sel && !setOp && !sel.items.some(([, e]) => r.isOp(e - 1, "*"))) {
          sel.items.forEach(([a, b], i) => { if (cols[i]) assign(table, cols[i], a, b, true); });
        }
        continue;
      }
      if (!r.isWord(m, "VALUES")) continue;
      // VALUES (…), (…) : chaque ligne (Oracle 23ai).
      for (let open = m + 1; r.isOp(open, "("); open += 2) {
        const c = close(open);
        if (c === null) break;
        r.splitTop(open + 1, c).forEach(([a, b], i) => { if (cols[i]) assign(table, cols[i], a, b); });
        if (!r.isOp(c + 1, ",")) break;
        open = c;
      }
    }
  }
  if (!wraps.length) return sql;
  return applyWraps(sql, t, wraps);
}

// wraps : [début, fin[ en jetons, préfixe, suffixe[, texte entier qui remplace].
export function applyWraps(sql, t, wraps) {
  // Insertions aux bords des jetons : à même position, les fermetures avant les ouvertures,
  // l'enveloppe la plus large ouverte en premier et fermée en dernier.
  const marks = [];
  for (const [a, b, open, close, whole] of wraps) {
    if (whole !== undefined) { marks.push([t[a].start, 0, -(b - a), "", t[b - 1].end, whole]); continue; }
    marks.push([t[a].start, 1, -(b - a), open]);
    marks.push([t[b - 1].end, 0, b - a, close]);
  }
  marks.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
  let out = "", at = 0;
  for (const [pos, , , text, end, whole] of marks) {
    if (pos < at) continue;
    out += sql.slice(at, pos) + (whole ?? text);
    at = whole !== undefined ? end : pos;
  }
  return out + sql.slice(at);
}

// ── Texte comparé à un nombre ou à une date ──────────────────────────────────
// Oracle convertit toujours le texte : en nombre (ORA-01722 s'il n'en est pas un) ou en date
// (format par défaut). SQLite classe un texte après tous les nombres, et n'applique l'affinité
// d'une colonne qu'à certains opérandes. Passe faite sur le SQL traduit, quand les types des
// deux côtés sont connus et différents ; un type inconnu (null) ne change rien.
export function oraTextNum(v) {
  if (v === null || typeof v === "number") return v;
  if (NUMERIC_TEXT.test(v)) return Number(v);
  throw `ORA-01722: invalid number - « ${v} » n'est pas un nombre : un texte est comparé ici à un nombre, et Oracle ` +
    "convertit alors chaque texte lu en nombre. Comparez des valeurs de même type (vérifiez les colonnes citées).";
}

const NUMBER_CALLS = new Set(["COUNT", "SUM", "AVG", "TOTAL", "ORA_LENGTH", "INSTR", "ORA_INSTR", "ABS", "SIGN", "CEIL", "FLOOR",
  "POWER", "SQRT", "EXP", "LN", "LOG", "ORA_MOD", "ORA_MUL", "ORA_DIV", "ORA_SNAP", "ORA_TO_NUMBER", "ORA_AS_NUM",
  "ORA_TEXT_NUM", "ORA_DS", "ORA_EXTRACT", "ORA_MONTHS_BETWEEN", "RANK", "DENSE_RANK", "ROW_NUMBER", "NTILE"]);
const CHAR_CALLS = new Set(["ORA_TO_CHAR", "ORA_TO_CHAR_NLS", "ORA_CONCAT", "CONCAT", "ORA_SUBSTR", "SUBSTR", "ORA_UPPER", "ORA_LOWER",
  "UPPER", "LOWER", "ORA_INITCAP", "ORA_LPAD", "ORA_RPAD", "ORA_TRIM", "ORA_LTRIM", "ORA_RTRIM", "ORA_REPLACE", "CHR",
  "ORA_CAST_TEXT", "ORA_DATE_TEXT"]);
const ARITHMETIC = ["+", "-", "*", "/", "||"];

// Types des opérandes d'un SQL traduit, lus par rewriteMixedOperands et rewriteArguments
// (oracle-arguments.js) : kindOf(a, b), famille de l'expression [a, b[ (NUMBER, CHAR, DATE,
// TIMESTAMP, ou null : inconnue, ou NULL) ; endingAt(k), startingAt(k), opérande qui finit ou
// commence en k ([début, fin[, null s'il n'est pas lu en entier) ; yields(a, b) : NULL + 1, qui suit tout type ; branches(open), requêtes SELECT
// de la sous-requête entre parenthèses ; close(k), parenthèse fermante ; callName(k), fonction
// appelée en k ; caseEdge(k, ±1), autre bout d'un CASE … END.
export function operandTypes(r, schema) {
  const t = r.t;
  const reading = r.reading();
  const close = (k) => reading.match(k);
  const opening = new Map();
  for (let k = 0; k < t.length; k++) if (r.isOp(k, "(") && close(k) >= 0) opening.set(close(k), k);
  const callName = (a) => (t[a]?.kind === "id" && r.isOp(a + 1, "(") && !r.isOp(a - 1, ".") &&
    !KEYWORD_LIKE.has(t[a].upper) ? t[a].upper : null);
  // END qui ferme le CASE en k, ou CASE qu'un END en k ferme.
  const caseEdge = (k, step) => {
    const [enter, leave] = step > 0 ? ["CASE", "END"] : ["END", "CASE"];
    for (let m = k, depth = 0; m >= 0 && m < t.length; m += step) {
      if (r.isWord(m, enter)) depth++;
      else if (r.isWord(m, leave) && --depth === 0) return m;
    }
    return -1;
  };

  // Types : NUMBER, CHAR, DATE, TIMESTAMP, null (inconnu, ou NULL).
  // Retenus par opérande : une colonne de table dérivée fait relire l'expression qu'elle projette.
  const kinds = new Map();
  const kindOf = (a, b) => {
    if (b <= a) return null;
    const key = `${a},${b}`;
    if (!kinds.has(key)) {
      kinds.set(key, null);   // référence à elle-même (WITH récursif) : inconnu
      kinds.set(key, kind(a, b));
    }
    return kinds.get(key);
  };
  const { family, column } = resolver(r, reading, schema, { exactDate: true, express: kindOf });
  // Famille d'un nœud (expression-reading.js), lue sur le SQL traduit.
  const familyOf = (node) => BY_KIND[node.kind]?.(node) ?? null;
  // NULL seul, ou un texte qui n'en contient pas d'autre (NULL || NULL, UPPER(NULL)) : sans type pour Oracle.
  // TO_CHAR(NULL) et CAST(NULL AS VARCHAR2(5)) ont le type que leur nom donne.
  const untyped = ({ kind, name, args }) => kind === "null" || (kind === "call" && CHAR_CALLS.has(name) && !/TO_CHAR|CAST_TEXT/.test(name) && args.length > 0 &&
    (/CONCAT$/.test(name) ? args : args.slice(0, 1)).every(untyped));
  const firstOf = (nodes) => { for (const n of nodes) { const k = familyOf(n); if (k) return k; } return null; };
  const BY_KIND = {
    number: () => "NUMBER",
    string: (node) => {
      if (node.parentheses && ISO_DATE.test(t[node.start].text)) return "DATE";   // DATE '…' traduit
      return node.value === "" ? null : "CHAR";
    },
    sign: ({ operand }) => (familyOf(operand) === null ? null : "NUMBER"),
    case: ({ results }) => firstOf(results),
    name: ({ start, end }) => family(start, end) ?? null,
    cast: ({ type: [start] }) => FAMILY(t[start]?.text),
    subquery: (node) => {
      const items = node.parentheses ? branches(node.start - 1)[0]?.items : null;
      return items?.length === 1 ? kindOf(...items[0]) : null;
    },
    call: (node) => (untyped(node) ? null : CALL_FAMILY[node.name]?.(node.args) ?? null),
  };
  const kind = (a, b) => familyOf(readExpression(r, a, b));
  // NULL + 1, NULL * 2 : un nombre, qui prend le type d'une valeur placée avant lui.
  const isNullSum = (node) => {
    const { name, args } = node.kind === "cast" ? node.operand : node;   // * est traduit en CAST(ORA_MUL(…) AS NUMERIC)
    const operands = ["ORA_ADD", "ORA_SUB", "ORA_MUL", "ORA_DIV"].includes(name) ? args : [];
    const isNull = (x) => untyped(x) || isNullSum(x);
    return operands.some(isNull) && operands.every((x) => isNull(x) || x.kind === "number");
  };
  const yields = (a, b) => isNullSum(readExpression(r, a, b));

  // ORA_ADD, ORA_SUB : une date et un nombre font une date ; deux dates, un nombre. NULL y vaut un nombre.
  const sum = (args) => {
    const [x, y] = args.map((node) => (untyped(node) ? "NUMBER" : familyOf(node)));
    if (args.length !== 2 || !x || !y || x === "TIMESTAMP" || y === "TIMESTAMP") return null;
    return (x === "DATE") !== (y === "DATE") ? "DATE" : "NUMBER";
  };
  const always = (names, family) => Object.fromEntries([...names].map((n) => [n, () => family]));
  const rule = (names, family) => Object.fromEntries(names.map((n) => [n, family]));
  const CALL_FAMILY = {
    ...rule(["ORA_ADD", "ORA_SUB"], sum),
    ...rule(["MIN", "MAX", "LAG", "LEAD", "FIRST_VALUE", "LAST_VALUE"], ([value]) => value && familyOf(value)),
    ...rule(["ORA_NVL", "COALESCE", "NULLIF"], firstOf),
    ...rule(["ORA_NVL2"], (args) => firstOf(args.slice(1))),
    ...rule(["ORA_ROUND", "ORA_TRUNC", "MEDIAN"], ([value]) => {
      const family = value && familyOf(value);
      return family === "CHAR" ? "NUMBER" : family;
    }),
    ...always([...DATE_CALLS, "ORA_TEXT_DATE", "ORA_AS_DATE"], "DATE"),
    ...always(CHAR_CALLS, "CHAR"),
    ...always(NUMBER_CALLS, "NUMBER"),
  };

  // Branches (requêtes SELECT) de la sous-requête entre parenthèses en open.
  const branches = (open) => {
    const block = reading.blockOf(open + 1);
    return reading.selects.filter((x) => reading.blockOf(x.k) === block && x.k < close(open));
  };
  // Opérande qui finit en k ou commence en k : [début, fin[, null s'il n'est pas lu en entier.
  const endingAt = (k) => {
    let span = null;
    if (r.isOp(k, ")") && opening.has(k)) span = [opening.get(k) - (callName(opening.get(k) - 1) ? 1 : 0), k + 1];
    else if (r.isWord(k, "END")) span = caseEdge(k, -1) >= 0 ? [caseEdge(k, -1), k + 1] : null;
    else if (["num", "str"].includes(t[k]?.kind)) span = [k, k + 1];
    else span = k >= 0 ? columnEndingAt(r, k) : null;
    return span && !r.isOp(span[0] - 1, ...ARITHMETIC, ".") ? span : null;
  };
  const startingAt = (k) => {
    if (r.isOp(k, "-", "+")) { const x = startingAt(k + 1); return x ? [k, x[1]] : null; }
    let span = null;
    if (callName(k)) span = close(k + 1) >= 0 ? [k, close(k + 1) + 1] : null;
    else if (r.isOp(k, "(")) span = close(k) >= 0 ? [k, close(k) + 1] : null;
    else if (r.isWord(k, "CASE")) span = caseEdge(k, 1) >= 0 ? [k, caseEdge(k, 1) + 1] : null;
    else if (["num", "str"].includes(t[k]?.kind)) span = [k, k + 1];
    else span = k < t.length ? columnStartingAt(r, k) : null;
    return span && !r.isOp(span[1], ...ARITHMETIC) && !r.isWord(span[1], "OVER") ? span : null;
  };
  return { close, callName, caseEdge, kindOf, yields, branches, endingAt, startingAt, column };
}

// Types (NUMBER, CHAR, DATE ou null) des colonnes cols que rend une requête traduite.
export function outputKinds(sql, schema, cols) {
  const r = new SqlReader(sql);
  const { kindOf, column, close } = operandTypes(r, schema);
  let at = 0;
  if (r.isWord(0, "WITH")) while (at < r.t.length && !r.isWord(at, "SELECT")) at = r.isOp(at, "(") ? close(at) + 1 : at + 1;
  else while (r.isOp(at, "(")) at++;
  const sel = r.reading().selects.find((x) => x.k === at);
  if (!sel) return cols.map(() => null);
  if (!sel.items.some(([, b]) => r.isOp(b - 1, "*"))) {
    return cols.map((c, i) => (sel.items.length === cols.length ? kindOf(sel.items[i][0], sel.items[i][1]) : null));
  }
  return cols.map((c) => column(sel, c));
}

export function rewriteMixedOperands(sql, schema) {
  if (!schema?.[TYPES]) return sql;
  const r = new SqlReader(sql);
  const t = r.t;
  if (!t.some((x, k) => (x.kind === "op" && COMPARE.includes(x.text)) || r.isWord(k, "IN", "BETWEEN") || r.isOp(k, "-"))) return sql;
  if (r.isWord(0, "ALTER") || (r.isWord(0, "CREATE") && !t.some((x, m) => r.isWord(m, "VIEW")))) return sql;
  const reading = r.reading();
  const { close, callName, kindOf, branches, endingAt, startingAt } = operandTypes(r, schema);
  const wraps = new Map();
  const outer = new Map();   // « ( » d'une sous-requête à convertir autour : conversion de chaque colonne
  const CONVERT = { NUMBER: "ORA_TEXT_NUM(", DATE: "ORA_TEXT_DATE(" };
  const isColumn = ([a, b]) => b - a <= 3 && ["id", "qid"].includes(t[a].kind) && !r.isOp(a + 1, "(");
  // - d'un texte : converti en nombre (SQLite rend 0 pour un texte qui n'en est pas un).
  const isUnary = (k) => k === 0 || (t[k - 1].kind === "op" && !r.isOp(k - 1, ")")) ||
    (t[k - 1].kind === "id" && KEYWORD_LIKE.has(t[k - 1].upper) && !r.isWord(k - 1, "END", "NULL", "SYSDATE", "LEVEL", "ROWNUM"));
  const convert = (span, to) => {
    const [a, b] = span;
    // x > ALL (SELECT …) réécrit avec MAX(q_) : la conversion se fait avant le MAX.
    if (quantified(a)) { convertItems(reading.ctes.find((c) => c.name === a + 2).body, 0, to); return; }
    wraps.set(`${a},${b}`, [a, b, CONVERT[to], ")"]);
  };
  const quantified = (a) => r.isOp(a, "(") && r.isWord(a + 1, "WITH") && /^q_/i.test(t[a + 2]?.text ?? "") &&
    reading.ctes.some((c) => c.name === a + 2 && c.columns.length === 1 && nameAt(r, c.columns[0]) === nameAt(r, c.name));
  // Colonne i d'une sous-requête : convertie dans chaque branche ; si la sous-requête trie ou limite
  // ses lignes, autour d'elle, car ORDER BY porte sur le texte.
  const convertItems = (open, i, to) => {
    const sels = branches(open);
    if (sels.some((sel) => sel.items.some(([, b]) => r.isOp(b - 1, "*")))) return;
    for (let k = open + 1; k < close(open); k++) {
      if (r.isOp(k, "(")) k = close(k);
      else if (r.isWord(k, "ORDER", "LIMIT")) {
        const columns = outer.get(open) ?? outer.set(open, sels[0].items.map(() => null)).get(open);
        columns[i] = to;
        return;
      }
    }
    for (const sel of sels) {
      const item = sel.items[i];
      if (item && kindOf(item[0], item[1]) === "CHAR") wraps.set(`${item[0]},${item[1]}`, [item[0], item[1], CONVERT[to], ")"]);
    }
  };
  const target = (k) => (k === "NUMBER" || k === "DATE" ? k : null);
  const constant = (span) => span[1] - span[0] === 1 && t[span[0]].kind === "str";
  // Compare deux opérandes : celui des deux qui est un texte est converti au type de l'autre.
  // Un texte constant comparé à une colonne numérique est laissé à rewriteTextLiterals et à SQLite.
  const compare = (left, right) => {
    const x = kindOf(...left), y = kindOf(...right);
    if (x === "CHAR" && target(y) && !(constant(left) && isColumn(right) && y === "NUMBER")) convert(left, y);
    else if (y === "CHAR" && target(x) && !(constant(right) && isColumn(left) && x === "NUMBER")) convert(right, x);
  };
  const isSub = (open) => r.isOp(open, "(") && r.isWord(open + 1, "SELECT", "WITH");
  const parts = ([a, b]) => (r.isOp(a, "(") && close(a) === b - 1 && !isSub(a) ? r.splitTop(a + 1, b - 1) : []);
  // Opérande (ou liste (x, y)) comparé aux colonnes d'une sous-requête.
  const compareSub = (left, open) => {
    const sel = branches(open)[0];
    const list = parts(left).length > 1 ? parts(left) : [left];
    if (!sel || sel.items.length !== list.length) return;
    list.forEach((span, i) => {
      const x = kindOf(...span), y = kindOf(sel.items[i][0], sel.items[i][1]);
      if (x === "CHAR" && target(y)) convert(span, y);
      else if (y === "CHAR" && target(x)) convertItems(open, i, x);
    });
  };
  // x IN (v1, v2, …) : x est converti si une des valeurs est un nombre ou une date, et inversement.
  const compareList = (left, list) => {
    const x = kindOf(...left), kinds = list.map((s) => kindOf(...s));
    const to = target(x) ?? (x === "CHAR" ? target(kinds.find(target)) : null);
    if (!to) return;
    if (x === "CHAR") convert(left, to);
    list.forEach((s, i) => { if (kinds[i] === "CHAR" && !(constant(s) && isColumn(left) && x === "NUMBER")) convert(s, to); });
  };
  for (let k = 1; k < t.length; k++) {
    if (r.isOp(k, "-") && isUnary(k)) {
      const span = startingAt(k + 1);
      if (span && !r.isOp(span[0], "-", "+") && kindOf(...span) === "CHAR") {
        wraps.set(`-${span}`, [...span, "ORA_ARG_NUM(", ", 'l''opposé (-)')"]);
      }
    } else if (t[k].kind === "op" && COMPARE.includes(t[k].text)) {
      if (inSet(r, k)) continue;
      const left = endingAt(k - 1), right = startingAt(k + 1);
      if (!left || !right) continue;
      if (parts(left).length > 1 && isSub(right[0])) compareSub(left, right[0]);
      else compare(left, right);
    } else if (r.isWord(k, "IN") && r.isOp(k + 1, "(") && close(k + 1) >= 0) {
      const left = endingAt(r.isWord(k - 1, "NOT") ? k - 2 : k - 1);
      if (!left) continue;
      if (isSub(k + 1)) { compareSub(left, k + 1); continue; }
      const list = r.splitTop(k + 2, close(k + 1));
      const columns = parts(left);
      if (columns.length > 1) {
        // (a, b) IN ((1, 2), …) : chaque position comparée à la sienne.
        const rows = list.map(parts).filter((row) => row.length === columns.length);
        columns.forEach((c, i) => compareList(c, rows.map((row) => row[i])));
      } else compareList(left, list);
    } else if (r.isWord(k, "BETWEEN")) {
      const left = endingAt(r.isWord(k - 1, "NOT") ? k - 2 : k - 1), low = startingAt(k + 1);
      if (!left || !low || !r.isWord(low[1], "AND")) continue;
      const high = startingAt(low[1] + 1);
      if (!high) continue;
      const x = kindOf(...left), y = kindOf(...low), z = kindOf(...high);
      if (x === "CHAR") { if (target(y) && y === z) convert(left, y); }
      else if (target(x)) {
        for (const [s, w] of [[low, y], [high, z]]) if (w === "CHAR" && !(constant(s) && isColumn(left) && x === "NUMBER")) convert(s, x);
      }
    }
  }
  for (const [open, columns] of outer) {
    const names = columns.map((to, i) => `ora__c${i + 1}`);
    wraps.set(`(${open}`, [open + 1, close(open), `WITH ora__sub(${names.join(", ")}) AS (`,
      `) SELECT ${columns.map((to, i) => (to ? `${CONVERT[to]}${names[i]})` : names[i])).join(", ")} FROM ora__sub`]);
  }
  return wraps.size ? applyWraps(sql, t, [...wraps.values()]) : sql;
}

// numeric : noms des colonnes numériques (numericColumns) ; seule une colonne de ce nom est
// enveloppée, pour ne pas changer le plan de SQLite (ni l'ordre des lignes) des autres requêtes.
export function rewriteTextLiterals(sql, numeric) {
  if (!numeric?.size) return sql;
  const r = new SqlReader(sql);
  const t = r.t;
  if (!t.length || r.isWord(0, "CREATE", "ALTER")) return sql;
  const edits = [];   // [début du texte constant, colonne [début, fin[, fin du texte]
  const name = (col) => { const w = t[col[1] - 1].text; return (w.startsWith('"') ? w.slice(1, -1) : w).toUpperCase(); };
  const wrap = (lit, col) => {
    const text = constantText(r, lit);
    if (text && !NUMERIC_TEXT.test(text.value) && numeric.has(name(col))) edits.push([lit, col, text.end]);
  };
  for (let k = 0; k < t.length; k++) {
    if (t[k].kind === "op" && COMPARE.includes(t[k].text)) {
      const left = columnEndingAt(r, k - 1);
      if (left && !inSet(r, k)) wrap(k + 1, left);
      if (isText(r, k - 1) && !r.isOp(k - 2, ".")) {
        const right = columnStartingAt(r, k + 1);
        if (right) wrap(k - 1, right);
      } else if (r.isOp(k - 1, ")")) {
        // 'a' || 'b' = colonne : concaténation de textes constants à gauche.
        let o = k - 2;
        for (let depth = 1; o > 0 && depth; o--) depth += (r.isOp(o, ")") ? 1 : 0) - (r.isOp(o, "(") ? 1 : 0);
        const right = constantText(r, o)?.end === k && !r.isOp(o - 1, "||", "+", "-", "*", "/") && columnStartingAt(r, k + 1);
        if (right) wrap(o, right);
      }
    } else if (r.isWord(k, "IN") && r.isOp(k + 1, "(")) {
      const left = columnEndingAt(r, k > 0 && r.isWord(k - 1, "NOT") ? k - 2 : k - 1);
      if (!left || r.isWord(k + 2, "SELECT", "WITH")) continue;
      const close = r.matchParen(k + 1, t.length);
      if (close === null) continue;
      // Un élément de la liste réduit à un littéral (ORA_NUM_TEXT(k, 'a') n'est pas réécrit deux fois).
      for (const [s, e] of r.splitTop(k + 2, close)) if (constantText(r, s)?.end === e) wrap(s, left);
    } else if (r.isWord(k, "BETWEEN")) {
      const left = columnEndingAt(r, k > 0 && r.isWord(k - 1, "NOT") ? k - 2 : k - 1);
      if (!left) continue;
      wrap(k + 1, left);
      if (r.isWord(k + 2, "AND")) wrap(k + 3, left);
    }
  }
  if (!edits.length) return sql;
  let out = "", at = 0;
  for (const [lit, [a, b], end] of edits.sort((x, y) => x[0] - y[0])) {
    out += sql.slice(at, t[lit].start) + `ORA_NUM_TEXT(${sql.slice(t[a].start, t[b - 1].end)}, ${sql.slice(t[lit].start, t[end - 1].end)})`;
    at = t[end - 1].end;
  }
  return out + sql.slice(at);
}

// ── Comparaison complétée par des blancs (CHAR) ──────────────────────────────
// Oracle compare deux valeurs CHAR (colonne CHAR ou NCHAR, littéral, UPPER/LOWER/INITCAP d'une
// telle valeur, MAX, MIN ou concaténation de telles valeurs) en complétant la plus courte par des blancs : 'ab ' = 'ab' est vrai ; dès qu'un
// côté est VARCHAR2 (colonne, TRIM, SUBSTR…), la comparaison est stricte. Le SQL
// traduit compare alors avec COLLATE RTRIM (blancs de fin ignorés), sur =, <>, <, >, IN, BETWEEN,
// CASE s WHEN et NULLIF, ces deux-là seulement si un côté lit une colonne (readsColumn). DECODE, lui,
// compare toujours strictement (relevé sous Oracle 23ai). IN (sous-requête ensembliste) : colonne CHAR
// dans toutes les branches (selected) ; condition entière d'un WHEN entre constantes : voir wholeWhen.
// chars : Map(relation → Map(colonne → CHAR ?)), noms d'Oracle (majuscules, sauf entre guillemets).
// Une colonne se résout par sa portée, comme Oracle : son qualificatif (alias, sinon nom de table),
// sinon les relations du FROM de sa requête, puis, pour une sous-requête, celles des requêtes qui
// l'englobent, puis la cible d'un UPDATE ou d'un DELETE ; texte sans relation (condition d'un
// CHECK) : toutes les relations de chars. Dans le doute (table dérivée, WITH, relation inconnue,
// nom ambigu), la comparaison reste stricte. Limite : RTRIM ignore les blancs de
// fin au lieu de compléter, ce qui ne classe autrement qu'un caractère inférieur à l'espace (tabulation).
const CONCAT_CALLS = ["ORA_CONCAT", "CONCAT"];
// ORA_HOUR_TEXT('1', c) : texte d'un ou deux chiffres comparé à la colonne c, rendu tel quel.
const PADDED_CALLS = new Set([...CONCAT_CALLS, "ORA_HOUR_TEXT", "MAX", "MIN", "ORA_UPPER", "ORA_LOWER", "ORA_INITCAP", "UPPER", "LOWER"]);
export function rewriteBlankPadded(sql, chars = null) {
  const r = new SqlReader(sql);
  const t = r.t;
  if (!t.length || (!chars?.size && !t.some(({ kind }) => kind === "str"))) return sql;
  const name = (k) => {
    const w = t[k].text;
    return /^["[]/.test(w) ? w.slice(1, -1) : w.toUpperCase();
  };
  // Portées d'une colonne, de la plus proche à la plus lointaine : [{ qualifier, cols }], cols
  // null pour une relation dont les colonnes sont inconnues ici.
  const reading = chars?.size ? r.reading() : null;
  const ctes = new Set(reading ? reading.ctes.map((c) => name(c.name)) : []);
  const level = (rels) => rels.map((rel) => {
    const table = rel.table === null || rel.table === undefined || rel.schema !== null ? null : name(rel.table);
    const cols = table === null || ctes.has(table) ? null : chars.get(table) ?? (table === "DUAL" ? new Map() : null);
    return { qualifier: rel.alias !== null && rel.alias !== undefined ? name(rel.alias) : table, cols };
  });
  const levels = (k) => {
    const outside = reading.relations.filter((rel) => !reading.selectOf(rel.start ?? rel.at));
    let sel = reading.selectOf(k);
    if (!sel) {
      if (outside.length) return [level(outside)];
      return reading.relations.length ? [] : [[...chars.values()].map((cols) => ({ qualifier: null, cols }))];
    }
    const out = [level(sel.from)];
    // Bloc de sous-requête qui englobe k, ou -1. On traverse les parenthèses en trop (ORA_AS_NUM((SELECT …)) :
    // bloc « branch ») et l'enveloppe des sous-requêtes scalaires (WITH [ora-01427 #N] … AS (SELECT …)).
    const enclosingSub = (k) => {
      let b = reading.blockOf(k);
      for (;;) {
        const block = reading.blocks[b], parent = reading.blocks[block?.parent];
        if (!block || !parent) return -1;
        const wrapper = block.kind === "cte" && ["sub", "branch"].includes(parent.kind) &&
          r.isWord(parent.open + 1, "WITH") && t[parent.open + 2]?.text.startsWith("[ora-01427");
        if (wrapper) { b = block.parent; continue; }
        if (block.kind === "branch") {
          // F((SELECT …)) : la parenthèse de l'appel n'ouvre pas de bloc ; une « branche » du niveau
          // principal qui est à l'intérieur d'une requête est une sous-requête.
          if (parent.kind === "top" && reading.selectOf(block.open)) return b;
          b = block.parent;
          continue;
        }
        return block.kind === "sub" ? b : -1;
      }
    };
    for (let b = enclosingSub(sel.k); b >= 0; b = enclosingSub(sel.k)) {
      sel = reading.selectOf(reading.blocks[b].open);
      if (!sel) { out.push(level(outside)); break; }
      out.push(level(sel.from));
    }
    return out;
  };
  const charColumn = (a, b) => {
    if (!reading) return false;
    const col = name(b - 1);
    const qualifier = b - a === 3 ? name(a) : null;
    for (const lv of levels(a)) {
      if (qualifier !== null) {
        const rel = lv.find((x) => x.qualifier === qualifier);
        if (rel) return rel.cols?.get(col) === true;
        continue;
      }
      if (lv.some((x) => !x.cols)) return false;
      const hits = lv.filter((x) => x.cols.has(col));
      if (hits.length) return hits.length === 1 && hits[0].cols.get(col) === true;
    }
    return false;
  };
  const isColumn = (a, b) => (b - a === 1 || (b - a === 3 && r.isOp(a + 1, "."))) && ["id", "qid"].includes(t[b - 1].kind) &&
    !(t[b - 1].kind === "id" && KEYWORD_LIKE.has(t[b - 1].upper));
  // Valeur CHAR ? [a, b[ : littéral, colonne CHAR, UPPER/LOWER/INITCAP, MAX, MIN ou || de valeurs CHAR, l'une
  // d'elles entre parenthèses, ou sous-requête qui n'en rend qu'une colonne.
  const padded = (a, b) => {
    if (r.isOp(a, "(") && r.matchParen(a, t.length) === b - 1) {
      return r.isWord(a + 1, "SELECT", "WITH") ? (selected(a, b) ?? []).join() === "true" : padded(a + 1, b - 1);
    }
    if (b - a === 1 && isText(r, a)) return true;
    if (isColumn(a, b)) return charColumn(a, b);
    if (t[a].kind === "id" && PADDED_CALLS.has(t[a].upper) && r.isOp(a + 1, "(") &&
        r.matchParen(a + 1, t.length) === b - 1) {
      // s || '' reste CHAR (la traduction garde ''), s || NULL non (mesuré sous Oracle 23ai).
      const args = r.splitTop(a + 2, b - 1);
      return args.length > 0 && args.every(([s, e]) => padded(s, e));
    }
    return false;
  };
  // [a, b[ lit-il une colonne CHAR (ou une sous-requête), et pas seulement des littéraux ? Dans
  // NULLIF et dans un CASE d'un seul WHEN, Oracle 23ai ne complète par des blancs que si l'un des deux
  // côtés en lit une : CASE 'a ' WHEN 'a', NULLIF('a ', 'a') et UPPER('x ') y restent stricts.
  const readsColumn = (a, b) => {
    if (r.isOp(a, "(") && r.matchParen(a, t.length) === b - 1) {
      return r.isWord(a + 1, "SELECT", "WITH") || readsColumn(a + 1, b - 1);
    }
    if (isColumn(a, b)) return true;
    if (t[a].kind === "id" && PADDED_CALLS.has(t[a].upper) && r.isOp(a + 1, "(")) {
      return r.splitTop(a + 2, b - 1).some(([s, e]) => readsColumn(s, e));
    }
    return false;
  };
  // Les deux côtés sont CHAR, et l'un lit une colonne (NULLIF, CASE simple d'un seul WHEN).
  const paddedPair = (x, y) => padded(...x) && padded(...y) && (readsColumn(...x) || readsColumn(...y));
  // Colonnes de la sous-requête (SELECT …) de [a, b[ : CHAR ou non, null si elle n'est pas lue
  // (UNION, *). Une sous-requête scalaire est déjà enveloppée (WITH [ora-01427 #N]… AS (SELECT …).
  const selected = (a, b) => {
    if (!reading) return null;
    let k = a + 1;
    if (r.isWord(k, "WITH")) {
      const quantified = quantifiedBound(k, b);
      if (quantified) return quantified;
      if (!t[k + 1]?.text.startsWith("[ora-01427")) return null;
      while (k < b && !(r.isWord(k, "AS") && r.isOp(k + 1, "("))) k++;
      return k < b ? selected(k + 1, r.matchParen(k + 1, t.length) + 1) : null;
    }
    // Opération ensembliste (UNION, INTERSECT, MINUS traduit en EXCEPT) : Oracle compare à chaque
    // branche, complétée pour une colonne CHAR ; une colonne n'est CHAR que si elle l'est dans
    // toutes les branches (branches mêlées : comparaison stricte).
    let cols = null;
    for (;;) {
      const sel = reading.selects.find((x) => x.k === k);
      if (!sel || sel.items.some(([, e]) => r.isOp(e - 1, "*"))) return null;
      const row = sel.items.map(([s, e]) => padded(s, e));
      if (cols && cols.length !== row.length) return null;
      cols = cols ? cols.map((x, i) => x && row[i]) : row;
      if (sel.end === b - 1) return cols;
      if (!r.isWord(sel.end, "UNION", "INTERSECT", "EXCEPT", "MINUS")) return null;
      k = sel.end + (r.isWord(sel.end + 1, "ALL") ? 2 : 1);
    }
  };
  // Borne d'une comparaison quantifiée (sql-quantifiers.js) : WITH q_(q_1, …) AS (S) SELECT MAX(q_j)
  // FROM q_, qui commence en k (WITH) et finit en b - 1 : la colonne j de S, CHAR ou non ; sinon null.
  const quantifiedBound = (k, b) => {
    const name = t[k + 1]?.kind === "id" ? t[k + 1].upper : null;
    if (!name || !/^Q_(\d+X)?$/.test(name) || !r.isOp(k + 2, "(")) return null;
    const close = r.matchParen(k + 2, t.length);
    const cols = [];
    for (let m = k + 3; m < close; m += 2) {
      if (t[m].kind !== "id" || !(m + 1 === close || r.isOp(m + 1, ","))) return null;
      cols.push(t[m].upper);
    }
    if (close == null || !r.isWord(close + 1, "AS") || !r.isOp(close + 2, "(")) return null;
    const end = r.matchParen(close + 2, t.length);
    if (end == null) return null;
    const m = end + 1;
    if (!r.isWord(m, "SELECT") || !r.isWord(m + 1, "MAX", "MIN") || !r.isOp(m + 2, "(") ||
        !r.isOp(m + 4, ")") || !r.isWord(m + 5, "FROM") || t[m + 6]?.upper !== name ||
        m + 7 !== b - 1) return null;
    const j = cols.indexOf(t[m + 3].upper);
    const inner = j < 0 ? null : selected(close + 2, end + 1);
    return inner && inner.length === cols.length ? [inner[j]] : null;
  };
  // Opérande qui finit en k (inclus) / commence en k : [début, fin[ ou null.
  const ending = (k) => {
    if (k < 0) return null;
    if (r.isOp(k, ")")) {
      let open = null;
      for (let m = k - 1, depth = 0; m >= 0; m--) {
        if (r.isOp(m, ")")) depth++;
        else if (r.isOp(m, "(")) { if (depth === 0) { open = m; break; } depth--; }
      }
      if (open === null) return null;
      const before = open > 0 ? t[open - 1] : null;
      if (before?.kind === "id" && PADDED_CALLS.has(before.upper)) return [open - 1, k + 1];
      // Parenthèses autour de l'opérande, pas celles d'un appel (SUBSTR(s, 1)) ou d'un IN (…).
      const call = before && (before.kind === "qid" || (before.kind === "id" && (!KEYWORD_LIKE.has(before.upper) || r.isWord(open - 1, "IN", "USING"))));
      return call ? null : [open, k + 1];
    }
    if (isText(r, k)) return [k, k + 1];
    return columnEndingAt(r, k);
  };
  const starting = (k) => {
    if (k >= t.length) return null;
    if (isText(r, k)) return [k, k + 1];
    if (t[k].kind === "id" && PADDED_CALLS.has(t[k].upper) && r.isOp(k + 1, "(")) {
      const close = r.matchParen(k + 1, t.length);
      return close === null || r.isWord(close + 1, "OVER", "KEEP", "FILTER") ? null : [k, close + 1];
    }
    if (r.isOp(k, "(")) {
      const close = r.matchParen(k, t.length);
      return close === null ? null : [k, close + 1];
    }
    return columnStartingAt(r, k);
  };
  // Opérande isolé : ni précédé ni suivi d'un opérateur qui en ferait une partie d'expression.
  const ARITH = ["+", "-", "*", "/", "||"];
  const alone = ([a, b]) => !(a > 0 && r.isOp(a - 1, ...ARITH, ".")) && !r.isOp(b, ...ARITH, ".", "(");
  const inserts = [];   // positions de jeton après lesquelles insérer COLLATE RTRIM
  // Liste entre parenthèses de [a, b[ : ses éléments, null sinon.
  const tuple = (a, b) => (r.isOp(a, "(") && r.matchParen(a, t.length) === b - 1 ? r.splitTop(a + 1, b - 1) : null);
  // (a, b) comparé à des lignes (colonnes CHAR ou non de chacune) : chaque colonne à part.
  const byColumn = (items, rows) => {
    if (rows.some((row) => row?.length !== items.length)) return;
    items.forEach((x, i) => { if (padded(...x) && rows.every((row) => row[i])) inserts.push(x[1] - 1); });
  };
  const row = (a, b) => {
    const items = tuple(a, b);
    return items?.length === 1 ? row(...items[0]) : items?.map((x) => padded(...x)) ?? null;
  };
  // Nombre de WHEN du CASE de chaque WHEN (indice du jeton → nombre).
  const whens = new Map();
  {
    const stack = [];
    for (let m = 0; m < t.length; m++) {
      if (r.isOp(m, "(")) stack.push(null);
      else if (r.isOp(m, ")")) { while (stack.length && stack.pop() !== null); }
      else if (r.isWord(m, "CASE")) stack.push([]);
      else if (r.isWord(m, "END") && Array.isArray(stack[stack.length - 1])) {
        const list = stack.pop();
        for (const w of list) whens.set(w, list.length);
      } else if (r.isWord(m, "WHEN") && Array.isArray(stack[stack.length - 1])) stack[stack.length - 1].push(m);
    }
  }
  // Mesuré sous Oracle 23ai : dans un CASE d'un seul WHEN, une égalité entre valeurs dont aucune ne
  // lit de colonne est stricte (CASE WHEN 'a ' = 'a' THEN, CASE 'a ' WHEN 'a', IN ('a'), NULLIF('a ', 'a')) ;
  // avec deux WHEN ou plus, ou <>, NOT IN, <, BETWEEN, IN de plusieurs valeurs, = dans un AND ou un
  // OR, elle reste complétée, comme WHERE 'a ' = 'a'.
  const single = (w) => whens.get(w) === 1;
  // [a, b[ est-il toute la condition d'un WHEN seul de son CASE (parenthèses comprises) ?
  const wholeWhen = (a, b) => {
    while (a > 0 && b < t.length && r.isOp(a - 1, "(") && r.isOp(b, ")") && r.matchParen(a - 1, t.length) === b) { a--; b++; }
    return a > 0 && b < t.length && r.isWord(a - 1, "WHEN") && r.isWord(b, "THEN") && single(a - 1);
  };
  for (let k = 0; k < t.length - 1; k++) {   // 0 : condition d'un CHECK, « CASE s WHEN … »
    if (t[k].kind === "op" && COMPARE.includes(t[k].text)) {
      const left = ending(k - 1), right = starting(k + 1);
      if (!left || !right || !alone(left) || !alone(right) || inSet(r, k)) continue;
      const items = tuple(...left);
      if (items?.length > 1) {
        byColumn(items, [r.isWord(right[0] + 1, "SELECT", "WITH") ? selected(...right) : row(...right)]);
      } else if (padded(...left) && padded(...right) && !(t[k].text === "=" && wholeWhen(left[0], right[1]) &&
          !readsColumn(...left) && !readsColumn(...right))) inserts.push(right[1] - 1);
    } else if (r.isWord(k, "IN") && r.isOp(k + 1, "(")) {
      const at = r.isWord(k - 1, "NOT") ? k - 2 : k - 1;
      const left = ending(at);
      const close = r.matchParen(k + 1, t.length);
      if (!left || close === null || !alone(left)) continue;
      const query = r.isWord(k + 2, "SELECT", "WITH");
      const items = tuple(...left) ?? [left];
      if (items.length < 2) {
        const list = query ? null : r.splitTop(k + 2, close);
        const constants = list?.length === 1 && !r.isWord(k - 1, "NOT") && wholeWhen(left[0], close + 1) &&
          !readsColumn(...left) && list.every(([s, e]) => !readsColumn(s, e));
        if (padded(...left) && !constants && (query ? padded(k + 1, close + 1) : list.every(([s, e]) => padded(s, e)))) {
          inserts.push(left[1] - 1);
        }
        continue;
      }
      // (a, b) IN ((x, y), …) ou (SELECT x, y …) : chaque colonne se compare à part.
      byColumn(items, query ? [selected(k + 1, close + 1)] : r.splitTop(k + 2, close).map((x) => row(...x)));
    } else if (r.isWord(k, "CASE") && !r.isWord(k + 1, "WHEN")) {
      // CASE s WHEN 'x' THEN … : s se compare à chaque valeur.
      let from = null, value = null, at = null;
      for (let m = k + 1, depth = 0, nested = 0; m < t.length; m++) {
        if (r.isOp(m, "(")) depth++;
        else if (r.isOp(m, ")")) { if (--depth < 0) break; }
        else if (depth) continue;
        else if (r.isWord(m, "CASE")) nested++;
        else if (r.isWord(m, "END")) { if (--nested < 0) break; }
        else if (nested) continue;
        else if (r.isWord(m, "WHEN")) { value ??= [k + 1, m]; from = m + 1; at = m; }
        else if (r.isWord(m, "THEN") && from !== null) {
          if (single(at) ? paddedPair(value, [from, m]) : padded(...value) && padded(from, m)) inserts.push(m - 1);
          from = null;
        }
      }
    } else if (r.isWord(k, "NULLIF") && r.isOp(k + 1, "(")) {
      const close = r.matchParen(k + 1, t.length);
      const args = close === null ? [] : r.splitTop(k + 2, close);
      if (args.length === 2 && paddedPair(...args)) inserts.push(args[0][1] - 1);
    } else if (r.isWord(k, "BETWEEN")) {
      const at = r.isWord(k - 1, "NOT") ? k - 2 : k - 1;
      const left = ending(at), low = starting(k + 1);
      const high = low && r.isWord(low[1], "AND") ? starting(low[1] + 1) : null;
      if (left && low && high && alone(left) && padded(...left) && padded(...low) && padded(...high)) {
        inserts.push(left[1] - 1);
      }
    }
  }
  if (!inserts.length) return sql;
  let out = "", at = 0;
  for (const k of [...new Set(inserts)].sort((x, y) => x - y)) {
    out += sql.slice(at, t[k].end) + " COLLATE RTRIM";
    at = t[k].end;
  }
  return out + sql.slice(at);
}

// = dans la liste SET d'un UPDATE (affectation, pas comparaison).
function inSet(r, k) {
  let depth = 0;
  for (let m = k - 1; m >= 0; m--) {
    if (r.isOp(m, ")")) depth++;
    else if (r.isOp(m, "(")) { if (depth === 0) return false; depth--; }
    else if (depth === 0 && r.isWord(m, "WHERE", "SELECT", "FROM", "ON", "HAVING", "WHEN", "AND", "OR")) return false;
    else if (depth === 0 && r.isWord(m, "SET")) return true;
  }
  return false;
}

// ── a JOIN b JOIN c ON x ON y → a JOIN (b JOIN c ON x) ON y ──────────────────
// Oracle lie chaque ON (ou USING) à la jointure ouverte la plus récente qui n'a pas encore sa
// condition, comme des parenthèses ; SQLite refuse deux conditions de suite. Quand une condition
// ferme une jointure et qu'une autre condition la suit aussitôt, la jointure fermée et
// l'opérande qui la précède sont mis entre parenthèses.
export function rewriteNestedJoins(sql) {
  const r = new SqlReader(sql);
  const t = r.t;
  if (!t.some((x, m) => r.isWord(m, "ON") && m > 0)) return sql;
  const reading = r.reading();
  const wraps = [];   // [début, fin[ en jetons
  for (const sel of reading.selects) {
    const frm = sel.region("FROM");
    if (!frm) continue;
    const [a, b] = frm;
    // Premier niveau du FROM : jointures sans condition (début de l'opérande gauche, de droite).
    const stack = [];
    let operand = a;   // début de l'opérande courant (gauche de la prochaine jointure)
    const condEnd = (k) => {
      // Fin d'une condition ON … ou USING (…) qui commence en k.
      if (r.isWord(k, "USING")) { const c = r.matchParen(k + 1, b); return c === null ? null : c + 1; }
      let m = k + 1, depth = 0;
      for (; m < b; m++) {
        if (r.isOp(m, "(")) depth++;
        else if (r.isOp(m, ")")) depth--;
        else if (depth === 0 && (r.isWord(m, "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL", "ON", "USING") || r.isOp(m, ","))) break;
      }
      return m;
    };
    for (let m = a; m < b; m++) {
      if (r.isOp(m, "(")) { const c = r.matchParen(m, b); if (c === null) break; m = c; continue; }
      if (r.isOp(m, ",")) { stack.length = 0; operand = m + 1; continue; }
      if (r.isWord(m, "NATURAL", "CROSS")) {
        while (m < b && !r.isWord(m, "JOIN")) m++;
        continue;
      }
      if (r.isWord(m, "JOIN")) { stack.push({ left: operand, right: m + 1 }); continue; }
      if (r.isWord(m, "ON", "USING")) {
        const e = condEnd(m);
        if (e === null) break;
        const join = stack.pop();
        if (join && stack.length && r.isWord(e, "ON", "USING")) wraps.push([join.left, e]);
        // La jointure fermée devient l'opérande gauche de celle qui suit.
        if (join) operand = join.left;
        m = e - 1;
        continue;
      }
      // Début d'un opérande : après JOIN, c'est la droite de la jointure en attente.
      if (stack.length && r.isWord(m - 1, "JOIN")) operand = stack[stack.length - 1].right;
    }
  }
  if (!wraps.length) return sql;
  const marks = [];
  for (const [s, e] of wraps) { marks.push([t[s].start, "("]); marks.push([t[e - 1].end, ")"]); }
  marks.sort((x, y) => x[0] - y[0] || (x[1] === ")" ? -1 : 1));
  let out = "", at = 0;
  for (const [pos, text] of marks) { out += sql.slice(at, pos) + text; at = pos; }
  return out + sql.slice(at);
}

// ── a, b JOIN c ON … → a, (b JOIN c ON …) ───────────────────────────────────

export function rewriteCommaJoins(sql) {
  for (;;) {
    const r = new SqlReader(sql);
    const t = r.t;
    const reading = r.reading();
    let done = true;
    for (const sel of reading.selects) {
      const frm = sel.region("FROM");
      if (!frm) continue;
      // Éléments séparés par des virgules au premier niveau ; un élément qui suit une virgule et
      // contient une jointure (non NATURAL/CROSS) devient une jointure entre parenthèses.
      const parts = r.splitTop(frm[0], frm[1]);
      for (let i = 1; i < parts.length; i++) {
        const [a, b] = parts[i];
        if (r.isOp(a, "(") && reading.match(a) === b - 1) continue;
        let join = false;
        for (let m = a, depth = 0; m < b; m++) {
          if (r.isOp(m, "(")) depth++;
          else if (r.isOp(m, ")")) depth--;
          else if (depth === 0 && r.isWord(m, "JOIN")) join = true;
        }
        if (!join) continue;
        sql = sql.slice(0, t[a].start) + `(${sql.slice(t[a].start, t[b - 1].end)})` + sql.slice(t[b - 1].end);
        done = false;
        break;
      }
      if (!done) break;
    }
    if (done) return sql;
  }
}

// ── Contrôles stricts ────────────────────────────────────────────────────────

const FAMILY = (declared) => {
  const d = String(declared ?? "").toUpperCase();
  if (/DATE|TIMESTAMP/.test(d)) return "DATE";
  if (/CHAR|TEXT|CLOB|STRING/.test(d)) return "CHAR";
  if (/NUM|INT|DEC|FLOAT|REAL|DOUB/.test(d)) return "NUMBER";
  return null;
};

// Familles des colonnes d'après les types déclarés (schema[TYPES]) et le FROM : types
// ({ TABLE: { COL: famille } }), ctes (noms), relation(sel, n, k) (relation nommée n vue depuis
// sel ou une requête englobante : { name, table }), owner(sel, c, k) (seule table du bloc, ou d'un
// englobant, qui a la colonne c) ; null si ce n'est pas sûr (table dérivée, CTE, vue sans types).
// Hors de tout SELECT (UPDATE … WHERE, DELETE, VALUES), k désigne l'instruction : sa table cible.
function resolver(r, reading, schema, { exactDate = false, express = null } = {}) {
  const types = {};
  // exactDate : TIMESTAMP à part (format par défaut différent), pour les conversions implicites.
  const kind = (d) => (exactDate && /TIMESTAMP/i.test(String(d ?? "")) ? "TIMESTAMP" : FAMILY(d));
  if (schema && schema[TYPES]) {
    for (const [table, cols] of Object.entries(schema)) {
      const decl = schema[TYPES][table] ?? [];
      types[table.toUpperCase()] = Object.fromEntries(cols.map((c, i) => [c.toUpperCase(), kind(decl[i])]));
    }
  }
  const ctes = new Set(reading.ctes.map((c) => nameAt(r, c.name)));
  const scopes = (sel, k) => {
    const out = [];
    for (let s = sel; s; s = reading.selectOf(s.k)) out.push(s.from);
    if (k !== undefined) {
      const statement = reading.statementOf(k);
      out.push(reading.relations.filter((i) => reading.statementOf(i.at) === statement && reading.selectOf(i.at) === null &&
        r.isWord(i.at, "UPDATE", "DELETE", "FROM", "INTO")));
    }
    return out;
  };
  const relation = (sel, n, k) => {
    for (const from of scopes(sel, k)) {
      for (const i of from) {
        const name = i.alias !== null ? nameAt(r, i.alias) : i.table !== null ? nameAt(r, i.table) : null;
        if (name === n) return i.table !== null && i.schema === null && !ctes.has(nameAt(r, i.table)) ? { name, table: nameAt(r, i.table) } : null;
      }
    }
    return null;
  };
  const owner = (sel, c, k) => {
    for (const from of scopes(sel, k)) {
      const hits = [];
      for (const i of from) {
        if (i.table === null || i.schema !== null || ctes.has(nameAt(r, i.table))) { if (i.table === null || ctes.has(nameAt(r, i.table ?? 0))) return null; continue; }
        const tb = nameAt(r, i.table);
        if (types[tb] && c in types[tb]) hits.push({ name: i.alias !== null ? nameAt(r, i.alias) : tb, table: tb });
        else if (!types[tb]) return null;
      }
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) return null;
    }
    return null;
  };
  // Famille de la colonne [a, b[ (c ou t.c), null si inconnue. Une colonne d'une table dérivée
  // ou d'un WITH a la famille de l'élément qu'elle projette quand c'est une colonne (d, x.d, d AS e,
  // *) ; une colonne que la relation n'a pas : undefined (cherchée plus loin).
  const bodyOf = (open) => reading.selects.find((x) => x.k === open + 1) ?? null;
  const columnRef = (a, b) => {
    const col = b - a === 1 ? [null, a] : b - a === 3 && r.isOp(a + 1, ".") ? [a, a + 2] : null;
    if (!col || !["id", "qid"].includes(r.t[col[1]].kind) || (col[0] !== null && !["id", "qid"].includes(r.t[col[0]].kind))) return null;
    if (r.t[col[1]].kind === "id" && KEYWORD_LIKE.has(r.t[col[1]].upper)) return null;
    return { q: col[0] !== null ? nameAt(r, col[0]) : null, c: nameAt(r, col[1]) };
  };
  const projected = (sel, c, listed, depth) => {
    if (!sel) return null;
    if (listed.length) {
      // * ou t.* donne plusieurs colonnes : la position dans la liste ne désigne plus un élément.
      if (sel.items.some(([a, b]) => r.isOp(b - 1, "*"))) return null;
      const i = listed.findIndex((k) => nameAt(r, k) === c);
      if (i < 0) return undefined;
      const item = sel.items[i];
      return item ? itemFamily(item, depth) : null;
    }
    for (const item of sel.items) {
      const [a, b, alias] = item;
      if (alias !== null && alias !== undefined) { if (alias === c) return itemFamily(item, depth); continue; }
      if (r.isOp(b - 1, "*")) {
        const f = b - 1 === a ? lookup(sel, null, c, undefined, depth, true) :
          b - a === 3 ? lookup(sel, nameAt(r, a), c, undefined, depth, true) : null;
        if (f !== undefined) return f;
        continue;
      }
      if (columnRef(a, b)?.c === c) return itemFamily(item, depth);
    }
    return undefined;
  };
  const itemFamily = ([a, b], depth) => {
    const ref = columnRef(a, b);
    return ref ? lookup(reading.selectOf(a), ref.q, ref.c, a, depth) ?? null : express?.(a, b) ?? null;
  };
  // Famille de la colonne c dans la relation i du FROM : famille, null (inconnue), undefined (absente).
  const famIn = (i, c, depth) => {
    if (depth > 8) return null;
    if (i.table !== null && i.table !== undefined) {
      if (i.schema !== null && i.schema !== undefined) return null;
      const tb = nameAt(r, i.table);
      const cte = reading.ctes.find((x) => nameAt(r, x.name) === tb);
      if (cte) return projected(bodyOf(cte.body), c, cte.columns, depth + 1);
      if (tb === "DUAL" && !types.DUAL) return c === "DUMMY" ? "CHAR" : undefined;
      if (!types[tb]) return null;
      const key = c in types[tb] ? c : c.toUpperCase();   // "Id" : types rangés en majuscules
      return key in types[tb] ? types[tb][key] : undefined;
    }
    return i.open !== null && i.open !== undefined ? projected(bodyOf(i.open), c, [], depth + 1) : null;
  };
  const nameOf = (i) => (i.alias !== null && i.alias !== undefined ? nameAt(r, i.alias) : i.table !== null && i.table !== undefined ? nameAt(r, i.table) : null);
  // Colonne c (qualifiée par q) vue depuis sel : famille, null (inconnue), undefined (absente).
  // local : le seul FROM de sel (développement de *).
  const lookup = (sel, q, c, k, depth = 0, local = false) => {
    const all = local ? (sel ? [sel.from] : []) : scopes(sel, k);
    for (const from of all) {
      if (q !== null) {
        const i = from.find((x) => nameOf(x) === q);
        if (i) return famIn(i, c, depth) ?? null;
        continue;
      }
      const hits = [];
      for (const i of from) {
        const f = famIn(i, c, depth);
        if (f === null) return null;
        if (f !== undefined) hits.push(f);
      }
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) return null;
    }
    return local ? undefined : null;
  };
  const family = (a, b) => {
    const ref = columnRef(a, b);
    return ref ? lookup(reading.selectOf(a), ref.q, ref.c, a) ?? null : null;
  };
  // Famille de la colonne que le SELECT sel projette par un * sous ce nom (écrit comme dans le résultat).
  const column = (sel, name) => {
    const plain = String(name);
    return lookup(sel, null, plain.toUpperCase(), undefined, 0, true) ?? lookup(sel, null, plain, undefined, 0, true) ?? null;
  };
  return { types, ctes, relation, owner, family, column };
}

// Le même, pour un autre jeu de types (oracle-conditions.js) : express(a, b), type d'une expression projetée.
export const columnResolver = (r, reading, schema, express) => resolver(r, reading, schema, { exactDate: true, express });

// ── Contrôles de types ───────────────────────────────────────────────────────

// Refus de types d'une requête, avec le message d'Oracle, ou null.
export function checkTypes(r, schema) {
  const refused = joinChecks(r, r.reading()) || intervalChecks(r, schema);
  if (refused) return refused;
  const types = expressionTypes(r, schema);
  for (let k = 1; k < r.t.length - 1; k++) {
    for (const check of TYPE_CHECKS) {
      const message = check(r, k, types);
      if (message) return message;
    }
  }
  return setOperationTypes(r, types);
}

// Contrôles d'une position k. Le premier refus du texte, de gauche à droite, est celui qu'on rend.
const TYPE_CHECKS = [listAfterComparison, comparedTypes, quantifiedTypes, inTypes, caseWhenTypes, caseResultTypes];

// typeOf(a, b) : type d'une expression, { family, text } (text : écriture d'Oracle dans ses messages),
// ou null (inconnu, ou NULL). columnsOf(sel) : types des colonnes d'un SELECT.
function expressionTypes(r, schema) {
  const { t } = r;
  const reading = r.reading();
  const { types, ctes, relation, owner, family: familyOf } = resolver(r, reading, schema);
  const written = ({ start, end }) => t.slice(start, end).map(({ text }) => text).join("").toUpperCase();

  const BY_KIND = {
    number: ({ text }) => ({ family: "NUMBER", text }),
    // '' (NULL) garde le type CHAR pour Oracle : '' UNION nombre donne ORA-01790.
    string: ({ start }) => (/^[Nn]?'/.test(t[start].text) ? { family: "CHAR", text: t[start].text } : null),
    clock: (node) => (r.isWord(node.start, "SYSDATE") ? { family: "DATE", text: "SYSDATE" } : columnType(node)),
    date: ({ start }) => {
      const day = t[start + 1].text.slice(1, -1);
      return /^\d{4}-\d{2}-\d{2}$/.test(day) ? { family: "DATE", text: `TO_DATE(' ${day} 00:00:00', 'syyyy-mm-dd hh24:mi:ss')` } : null;
    },
    call: (node) => {
      const family = node.windowed ? null : callFamily(node);
      return family ? { family, text: written(node) } : null;
    },
    subquery: ({ start }) => {
      const sub = reading.selects.find((x) => x.k === start);
      if (!sub || sub.items.length !== 1 || (sub.end < t.length && r.isWord(sub.end, ...SET_OPS))) return null;
      const column = typeOf(...sub.items[0]);
      return column ? { family: column.family, text: "(SELECT …)" } : null;
    },
    name: (node) => columnType(node),
  };
  // MIN(colonne), MAX(colonne) : type de la colonne ; COUNT, SUM, AVG : nombre.
  const callFamily = ({ name, args }) => {
    if (["COUNT", "SUM", "AVG"].includes(name)) return "NUMBER";
    if (!["MIN", "MAX", "MEDIAN"].includes(name) || args.length !== 1) return null;
    return typeOfNode(args[0])?.family ?? null;
  };

  const typeOf = (a, b) => {
    // Unité d'un INTERVAL '2' DAY [TO SECOND], pas une colonne DAY.
    if (a > 0 && (t[a - 1].kind === "str" || (r.isWord(a - 1, "TO") && r.isWord(a, "MONTH", "HOUR", "MINUTE", "SECOND")))) return null;
    return typeOfNode(readExpression(r, a, b));
  };
  // Entre parenthèses, seule une sous-requête est typée.
  const typeOfNode = (node) => (node.parentheses === (node.kind === "subquery" ? 1 : 0) ? BY_KIND[node.kind]?.(node) ?? null : null);

  // Colonne d'une table, d'une table dérivée ou d'un WITH.
  const columnType = ({ start, end }) => {
    const qualifier = end - start === 3 ? start : null, name = end - 1;
    const isName = (k) => ["id", "qid"].includes(t[k].kind);
    if (!isName(name) || (qualifier !== null && !isName(qualifier))) return null;
    if (t[name].kind === "id" && KEYWORD_LIKE.has(t[name].upper)) return null;
    const sel = reading.selectOf(start);
    if (!sel) return null;
    const c = nameAt(r, name);
    const rel = qualifier !== null ? relation(sel, nameAt(r, qualifier)) : owner(sel, c);
    const declared = rel && types[rel.table]?.[c];
    if (declared) return { family: declared, text: `"${rel.name}"."${c}"` };
    const projected = rel ? null : familyOf(start, end);
    return projected ? { family: projected, text: qualifier !== null ? `"${nameAt(r, qualifier)}"."${c}"` : `"${c}"` } : null;
  };

  // Types des colonnes rendues, * et t.* développés dans l'ordre des tables ; null si leur nombre est inconnu.
  const columnsOf = (sel) => {
    const out = [];
    for (const [a, b] of sel.items) {
      const everything = r.isOp(b - 1, "*") && (b - 1 === a || r.isOp(b - 2, "."));
      if (!everything) { out.push(typeOf(a, b)); continue; }
      const expanded = starColumns(sel, b - 1 === a ? null : nameAt(r, a));
      if (!expanded) return null;
      out.push(...expanded);
    }
    return out;
  };
  const starColumns = (sel, qualifier) => {
    const from = sel.region("FROM");
    // USING et NATURAL fusionnent la colonne commune, placée en tête : ordre et nombre non lus.
    if (!from || t.slice(...from).some((x, i) => r.isWord(from[0] + i, "USING", "NATURAL"))) return null;
    const out = [];
    for (const item of sel.from) {
      const name = item.alias ?? item.table;
      if (qualifier !== null && (name === null || nameAt(r, name) !== qualifier)) continue;
      const table = item.table !== null && item.schema === null ? nameAt(r, item.table) : null;
      if (!table || !types[table] || ctes.has(table)) return null;
      for (const [c, family] of Object.entries(types[table])) {
        out.push(family ? { family, text: `"${nameAt(r, name)}"."${c}"` } : null);
      }
    }
    return out;
  };
  return { typeOf, columnsOf };
}

const clash = (x, y) => x && y && x.family !== y.family;
const numberWithDate = (x, y) => x && y && [x.family, y.family].sort().join() === "DATE,NUMBER";
const inconsistent = (found, expected) =>
  `ORA-00932: expression (${found.text}) is of data type ${found.family}, which is incompatible with expected data type ${expected.family}`;
// Premier des types ys qu'Oracle ne compare pas à x (une date et un nombre), avec son message.
function refusedComparison(x, ys) {
  const y = ys.find((type) => numberWithDate(x, type));
  return y ? inconsistent(y, x) + " - un nombre et une date ne se comparent pas : comparez une date à une date (DATE '2024-01-31', " +
    "TO_DATE(…)), ou un nombre à un nombre (EXTRACT(YEAR FROM …))." : null;
}

const isComparison = (r, k) => r.isOp(k, ...COMPARE);

// Opérande qui finit juste avant k, ou null s'il n'est pas lu en entier (a + b = …).
function operandBefore(r, k) {
  const start = () => {
    if (r.isOp(k - 1, ")")) {   // (SELECT …) comparé : la sous-requête entière
      const open = r.t.findLastIndex((x, m) => m < k - 1 && r.isOp(m, "(") && r.reading().match(m) === k - 1);
      return open >= 0 && r.isWord(open + 1, "SELECT") ? open : null;
    }
    if (k >= 3 && r.isOp(k - 2, ".")) return k - 3;
    if (k >= 2 && r.isWord(k - 2, "DATE") && r.t[k - 1].kind === "str") return k - 2;
    return k >= 1 ? k - 1 : null;
  };
  const a = start();
  return a === null || r.isOp(a - 1, ...ARITHMETIC) ? null : [a, k];
}

// Opérande qui commence en k, ou null s'il n'est pas lu en entier.
function operandAfter(r, k) {
  const { match } = r.reading();
  const end = () => {
    if (r.isWord(k, "DATE") && r.t[k + 1]?.kind === "str") return k + 2;
    if (r.isOp(k + 1, ".") && !r.isOp(k + 3, "(")) return k + 3;
    if (r.isOp(k, "(") && r.isWord(k + 1, "SELECT")) return match(k) + 1;
    if (r.isOp(k + 1, "(")) return r.isWord(k, "COUNT", "MIN", "MAX", "SUM", "AVG") ? match(k + 1) + 1 : null;
    return k < r.t.length ? k + 1 : null;
  };
  const b = end();
  return b === null || r.isOp(b, ...ARITHMETIC) ? null : [k, b];
}

// Valeurs entre parenthèses en open : (1, 2), ou la colonne de (SELECT colonne …).
function valuesIn(r, open) {
  if (r.isWord(open + 1, "SELECT")) {
    const sub = r.reading().selects.find((x) => x.k === open + 1);
    return sub?.items.length === 1 ? [sub.items[0]] : [];
  }
  return r.isWord(open + 1, "WITH") ? [] : r.splitTop(open + 1, r.reading().match(open));
}

// a = (x, y)
function listAfterComparison(r, k) {
  if (!isComparison(r, k) || !r.isOp(k + 1, "(") || r.isWord(k + 2, "SELECT", "WITH") || r.isOp(k - 1, ")")) return null;
  const close = r.reading().match(k + 1);
  if (!(close > k) || r.splitTop(k + 2, close).length < 2) return null;
  return "ORA-01797: this operator must be followed by ANY or ALL - une valeur se compare à une seule " +
    "valeur : pour une liste, écrivez IN (…) (ou = ANY (…)).";
}

// date = nombre
function comparedTypes(r, k, { typeOf }) {
  if (!isComparison(r, k) || isQuantified(r, k)) return null;
  const left = operandBefore(r, k), right = operandAfter(r, k + 1);
  return left && right ? refusedComparison(typeOf(...left), [typeOf(...right)]) : null;
}

// d > ANY (SELECT nombre …), d = ANY (1, 2) : chaque valeur comparée a le type de l'opérande.
const isQuantified = (r, k) => r.isWord(k + 1, "ANY", "ALL", "SOME") && r.isOp(k + 2, "(");
function quantifiedTypes(r, k, types) {
  return isComparison(r, k) && isQuantified(r, k) ? refusedValues(r, operandBefore(r, k), k + 2, types) : null;
}

// d IN (1, 2), d NOT IN (SELECT nombre …)
function inTypes(r, k, types) {
  if (!r.isWord(k, "IN") || !r.isOp(k + 1, "(")) return null;
  return refusedValues(r, operandBefore(r, r.isWord(k - 1, "NOT") ? k - 1 : k), k + 1, types);
}

function refusedValues(r, left, open, { typeOf }) {
  const x = left && typeOf(...left);
  return x ? refusedComparison(x, valuesIn(r, open).map(([a, b]) => typeOf(a, b))) : null;
}

// CASE expression WHEN valeur : chaque valeur a le type de l'expression, sans conversion
// (une date comparée à '30-JUN-85' : ORA-00932, alors que d = '30-JUN-85' convertit).
function caseWhenTypes(r, k, { typeOf }) {
  if (!r.isWord(k, "CASE") || r.isWord(k + 1, "WHEN")) return null;
  const parts = readCase(r, k);
  const x = parts && typeOf(...parts.compared);
  const y = x && parts.whens.map((span) => typeOf(...span)).find((type) => clash(x, type));
  return y ? inconsistent(y, x) + " - dans CASE expression WHEN valeur, chaque valeur a le type de " +
    "l'expression, sans conversion : écrivez une valeur de ce type (DATE '2024-01-31', TO_DATE(…), " +
    "nombre ou texte), ou CASE WHEN expression = valeur." : null;
}

// CASE WHEN … THEN a … ELSE b END : chaque résultat a le type du premier.
function caseResultTypes(r, k, { typeOf }) {
  if (!r.isWord(k, "CASE")) return null;
  const [first, ...others] = (readCase(r, k)?.results ?? []).map((span) => typeOf(...span));
  const y = others.find((type) => clash(first, type));
  return y ? inconsistent(y, first) + " - toutes les branches d'un CASE ont le même type que la " +
    "première (nombre, texte ou date) : convertissez-les (TO_CHAR, TO_NUMBER, TO_DATE)." : null;
}

// UNION, INTERSECT, MINUS : les deux opérandes de chaque opérateur, chacun représenté par sa
// première requête ((SELECT … UNION SELECT …) MINUS …), dont il a les types.
function setOperationTypes(r, { columnsOf }) {
  const { selects, match } = r.reading();
  const firstSelect = (k) => {
    while (r.isOp(k, "(")) k++;
    return selects.find((s) => s.k === k) ?? null;
  };
  const operandEndingAt = (op) => {
    const sel = selects.find((s) => s.end === op);
    if (sel || !r.isOp(op - 1, ")")) return sel ?? null;
    const open = r.t.findLastIndex((x, k) => k < op - 1 && r.isOp(k, "(") && match(k) === op - 1);
    return open >= 0 ? firstSelect(open) : null;
  };
  for (let op = 1; op < r.t.length - 1; op++) {
    if (!r.isWord(op, ...SET_OPS)) continue;
    const left = operandEndingAt(op), right = left && firstSelect(r.isWord(op + 1, "ALL") ? op + 2 : op + 1);
    const xs = right && columnsOf(left), ys = xs && columnsOf(right);
    if (!ys) continue;
    // Largeurs différentes : SQLite refuse aussi, et explainError donne ORA-01789.
    if (xs.length !== ys.length) return null;
    const i = xs.findIndex((x, n) => clash(x, ys[n]));
    if (i >= 0) {
      return "ORA-01790: expression must have same datatype as corresponding expression - la colonne " +
        `${i + 1} est de type ${xs[i].family} d'un côté du ${r.t[op].upper}, ${ys[i].family} de l'autre : ` +
        "les colonnes réunies doivent avoir le même type, dans le même ordre (convertissez avec TO_CHAR au besoin).";
    }
  }
  return null;
}

// TO_TIMESTAMP, NUMTODSINTERVAL, NUMTOYMINTERVAL : simulés dans une comparaison ou un calcul avec une
// date, pas affichés (format propre aux horodatages et aux intervalles), ni la différence de deux
// horodatages, qui est un intervalle.
function intervalCalls(r) {
  const t = r.t;
  const call = (k) => (r.isWord(k, "TO_TIMESTAMP", "NUMTODSINTERVAL", "NUMTOYMINTERVAL") && r.isOp(k + 1, "(") && !r.isOp(k - 1, ".")
    ? r.matchParen(k + 1, t.length) : null);
  if (!t.some((x, k) => call(k) !== null)) return null;
  for (const sel of r.reading().selects) {
    for (const [a, b] of sel.items) {
      if (call(a) !== b - 1) continue;
      return r.isWord(a, "TO_TIMESTAMP")
        ? "non simulé : l'affichage d'un horodatage (01-JAN-26 06.00.00.000000000 PM). Écrivez TO_DATE(texte, format), " +
          "ou affichez-le avec TO_CHAR(…, format)."
        : "non simulé : l'affichage d'un intervalle (+02 00:00:00). Ajoutez-le à une date (date + NUMTODSINTERVAL(2, 'HOUR')), " +
          "ou affichez un nombre.";
    }
  }
  const interval = (k) => r.isWord(k, "INTERVAL", "NUMTODSINTERVAL", "NUMTOYMINTERVAL");
  for (let k = 0; k < t.length; k++) {
    const end = call(k);
    if (end === null) continue;
    if (!r.isWord(k, "TO_TIMESTAMP")) {
      // Intervalle : seulement ajouté à une date ou retranché d'elle (date ± intervalle [* n]).
      const added = r.isOp(k - 1, "+", "-");
      if (added && t[k - 2]?.kind === "num" && !r.isOp(k - 3, "+", "-", "*", "/")) {
        return "ORA-30081: invalid data type for datetime/interval arithmetic - un intervalle s'ajoute à une date ou " +
          "à un autre intervalle, pas à un nombre.";
      }
      const scaled = r.isOp(end + 1, "*", "/");
      if ((added || r.isOp(end + 1, "+")) && !(scaled && r.isWord(k, "NUMTOYMINTERVAL"))) continue;
      return `non simulé : ${t[k].upper} ailleurs que dans date + intervalle ou date - intervalle. Ajoutez-le à une ` +
        "date, ou calculez avec un nombre de jours.";
    }
    const args = r.splitTop(k + 2, end);
    if (args.length === 1) {
      return "non simulé : TO_TIMESTAMP sans format, qui lit le format par défaut des horodatages. Donnez le format : " +
        "TO_TIMESTAMP(texte, 'DD/MM/YYYY HH24:MI'), ou TO_DATE(texte, format).";
    }
    if (t.slice(args[1][0], args[1][1]).some(({ kind, text }) => kind === "str" && /FF|TZ/i.test(text.replace(/"[^"]*"/g, "")))) {
      return "non simulé : les fractions de seconde (FF) et les fuseaux (TZ) d'un horodatage. Écrivez le format jusqu'aux secondes (SS).";
    }
    if (r.isWord(k - 1, "FROM")) {
      return "non simulé : EXTRACT sur un horodatage. Pour l'heure d'une date, écrivez TO_CHAR(date, 'HH24').";
    }
    const shift = r.isOp(end + 1, "-") && t[end + 2]?.kind === "num";
    if (r.isOp(k - 1, "-") || (r.isOp(end + 1, "-") && !shift) || (r.isOp(end + 1, "+") && interval(end + 2))) {
      return "non simulé : la différence de deux horodatages (un intervalle sous Oracle) et un horodatage plus un intervalle. " +
        "Avec TO_DATE, la différence est un nombre de jours, et date + intervalle une date.";
    }
  }
  return null;
}

// L'élément [a, b[ d'un SELECT est-il un intervalle : INTERVAL '3' MONTH, multiplié ou divisé par des nombres ?
// Son unité (DAY) en fin d'élément est lue comme un alias : elle suit b.
function isInterval(r, a, b) {
  let found = false;
  for (let k = a; k < b; k++) {
    const next = r.isWord(k, "INTERVAL") && r.t[k + 1]?.kind === "str" ? r.interval(k, r.t.length)?.nxt : undefined;
    if (next !== undefined) { found = true; k = next - 1; continue; }
    if (r.t[k].kind !== "num" && !r.isOp(k, "(", ")", "*", "/")) return false;
  }
  return found;
}

// Opposé d'un intervalle (-INTERVAL '1' MONTH, -(INTERVAL '1' DAY)) : Oracle n'oppose que des nombres.
function negatedInterval(r) {
  for (let k = 0; k < r.t.length; k++) {
    if (!r.isOp(k, "-") || !isSign(r, k)) continue;
    let m = k + 1;
    while (r.isOp(m, "(")) m++;
    let months = null;
    if (r.isWord(m, "INTERVAL") && r.t[m + 1]?.kind === "str" && r.interval(m, r.t.length)) months = r.isWord(m + 2, "YEAR", "MONTH");
    else if (r.isWord(m, "NUMTOYMINTERVAL", "NUMTODSINTERVAL") && r.isOp(m + 1, "(")) months = r.isWord(m, "NUMTOYMINTERVAL");
    if (months === null) continue;
    return `ORA-00932: expression is of data type INTERVAL ${months ? "YEAR TO MONTH" : "DAY TO SECOND"}, which is incompatible with ` +
      "expected data type NUMBER - un intervalle n'a pas d'opposé : retranchez-le (date - INTERVAL '1' DAY), ou mettez le signe dans le texte (INTERVAL '-1' DAY).";
  }
  return null;
}

// Même contrôle pour une condition CHECK, que la session lit à part.
export const intervalSignError = (sql) => negatedInterval(new SqlReader(sql));

// Littéral INTERVAL mal employé : ajouté à un nombre littéral (ORA-30081), ou comparé à autre chose
// qu'un intervalle (ORA-00932) : sous Oracle, date - date est un nombre de jours. Rien n'est refusé
// si la comparaison ou le schéma parle de TIMESTAMP, dont la différence est un intervalle.
function intervalChecks(r, schema) {
  const t = r.t;
  const negative = negatedInterval(r);
  if (negative) return negative;
  const calls = intervalCalls(r);
  if (calls) return calls;
  if (!t.some((x, k) => r.isWord(k, "INTERVAL") && t[k + 1]?.kind === "str")) return null;
  for (const sel of r.reading().selects) {
    for (const [a, b] of sel.items) {
      if (isInterval(r, a, b)) {
        return "non simulé : l'affichage d'un intervalle (+02 00:00:00). Ajoutez-le à une date (date + INTERVAL '2' DAY), " +
          "ou affichez un nombre de jours.";
      }
    }
  }
  const stamps = Object.values(schema?.[TYPES] ?? {}).some((types) => (types ?? []).some((d) => /TIMESTAMP|INTERVAL/i.test(String(d ?? ""))));
  const STOP = ["AND", "OR", "NOT", "WHERE", "ON", "HAVING", "WHEN", "THEN", "SELECT", "GROUP", "ORDER", "FETCH", "OFFSET"];
  for (let k = 0; k < t.length; k++) {
    if (!r.isWord(k, "INTERVAL") || t[k + 1]?.kind !== "str") continue;
    const end = r.interval(k, t.length)?.nxt;
    if (end === undefined) continue;
    if (r.isWord(end, "PRECEDING", "FOLLOWING")) {
      return "non simulé : une fenêtre bornée par un intervalle (RANGE INTERVAL '1' DAY PRECEDING). Comptez les lignes voisines avec une " +
        "sous-requête corrélée ou une jointure de la table avec elle-même.";
    }
    const operator = (m) => t[m]?.kind === "op" && COMPARE.includes(t[m].text);
    // Nombre littéral à gauche (1 + INTERVAL '1' DAY), s'il n'est pas lui-même la suite d'un calcul (d + 1 + INTERVAL…).
    const added = r.isOp(k - 1, "+", "-") && t[k - 2]?.kind === "num" && !r.isOp(k - 3, "+", "-", "*", "/") && !r.isOp(end, "*", "/");
    if (added || (!r.isOp(k - 1, "+", "-", "*", "/") && r.isOp(end, "+", "-") && t[end + 1]?.kind === "num" && !r.isOp(end + 2, "*"))) {
      return "ORA-30081: invalid data type for datetime/interval arithmetic - un intervalle s'ajoute à une date ou " +
        "à un autre intervalle, pas à un nombre : écrivez date + 2, ou date + INTERVAL '2' DAY.";
    }
    const left = operator(k - 1) && !r.isOp(end, "+", "-", "*", "/"), right = operator(end) && !r.isOp(k - 1, "+", "-", "*", "/");
    if (stamps || (!left && !right)) continue;
    // Autre opérande : jusqu'au mot de liaison, à la virgule ou à la parenthèse qui le borne.
    let a = left ? k - 2 : end + 1, depth = 0, known = true;
    const step = left ? -1 : 1, inner = left ? ")" : "(", outer = left ? "(" : ")";
    for (; a >= 0 && a < t.length; a += step) {
      if (r.isOp(a, inner)) depth++;
      else if (r.isOp(a, outer)) { if (depth-- === 0) break; }
      else if (depth === 0 && (r.isOp(a, ",", ";") || r.isWord(a, ...STOP))) break;
      if (r.isWord(a, "INTERVAL", "TIMESTAMP", "SYSTIMESTAMP", "CURRENT_TIMESTAMP", "LOCALTIMESTAMP", "SELECT", "CASE", "NULL", "BETWEEN")) known = false;
    }
    if (!known) continue;
    const text = r.src.slice(t[k].start, t[end - 1].end);
    return `ORA-00932: expression (${text}) is of data type INTERVAL, which is incompatible with expected data type NUMBER - ` +
      "sous Oracle, la différence de deux dates est un nombre de jours : comparez-la à un nombre (d2 - d1 > 2), ou " +
      "comparez des dates (d2 > d1 + INTERVAL '2' DAY).";
  }
  return null;
}

// JOIN sans ON ni USING (ORA-02000) ; a, b JOIN c ON … qui cite a (ORA-00904).
function joinChecks(r, reading) {
  const t = r.t;
  for (const sel of reading.selects) {
    const frm = sel.region("FROM");
    if (!frm) continue;
    // Pile des JOIN qui attendent leur ON ou USING, au premier niveau du FROM.
    let pending = 0;
    for (let m = frm[0], depth = 0; m < frm[1]; m++) {
      if (r.isOp(m, "(")) { depth++; continue; }
      if (r.isOp(m, ")")) { depth--; continue; }
      if (depth) continue;
      if (r.isWord(m, "JOIN")) {
        let j = m - 1;
        while (j >= frm[0] && r.isWord(j, ...JOIN_HEAD)) j--;
        const words = [];
        for (let x = j + 1; x < m; x++) words.push(t[x].upper);
        if (!words.includes("NATURAL") && !words.includes("CROSS")) pending++;
      } else if (r.isWord(m, "ON", "USING")) pending = Math.max(0, pending - 1);
      else if (r.isOp(m, ",") && pending) break;
    }
    if (pending) {
      return "ORA-02000: missing ON or USING keyword - une jointure (JOIN, LEFT JOIN…) est suivie de sa " +
        "condition : … JOIN table ON condition (ou USING (colonnes)) ; WHERE ne la remplace pas.";
    }
    // a, b JOIN c ON … : la condition ON ne voit que les tables de sa jointure.
    const parts = r.splitTop(frm[0], frm[1]);
    for (let i = 1; i < parts.length; i++) {
      const [a, b] = parts[i];
      const mine = new Set(sel.from.filter((f) => f.start >= a && f.start < b)
        .map((f) => (f.alias !== null ? nameAt(r, f.alias) : f.table !== null ? nameAt(r, f.table) : null)));
      const earlier = new Set(sel.from.filter((f) => f.start < a)
        .map((f) => (f.alias !== null ? nameAt(r, f.alias) : f.table !== null ? nameAt(r, f.table) : null)));
      for (const [s, e] of sel.ons) {
        if (s < a || s >= b) continue;
        for (let m = s; m < e - 2; m++) {
          if (!["id", "qid"].includes(t[m].kind) || !r.isOp(m + 1, ".") || (m > 0 && r.isOp(m - 1, "."))) continue;
          const q = nameAt(r, m);
          if (earlier.has(q) && !mine.has(q) && reading.selectOf(m) === sel && ["id", "qid"].includes(t[m + 2].kind)) {
            return `ORA-00904: "${q}"."${nameAt(r, m + 2)}": invalid identifier - la virgule sépare ${q} de la ` +
              "jointure qui suit : sa condition ON ne voit que les tables de cette jointure. Joignez " +
              `${q} par JOIN … ON au lieu de la virgule.`;
          }
        }
      }
    }
  }
  return null;
}
