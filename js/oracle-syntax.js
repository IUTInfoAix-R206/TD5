// oracle-syntax.js - fautes de syntaxe lues comme Oracle 23ai, avant que SQLite n'en donne
// un autre code ou un message brut (codes relevés sous Oracle, sondes de scripts/test-oracle-syntax.mjs) :
// - point-virgule suivi, sur la même ligne, de la suite de la requête (« SELECT a; FROM t ») : ORA-03405 ;
// - parenthèse non fermée : ORA-00921 pour une sous-requête comparée (« = (SELECT … »), ORA-00907
//   ailleurs, avant tout autre contrôle ;
// - opérateur sans opérande droit (« AND » en dernier, « a + FROM ») : ORA-00936 ;
// - opérateur sans opérande gauche (« OR < 3 », « WHERE NOT IN (…) ») : ORA-00936 ;
// - IS suivi d'autre chose que [NOT] NULL, TRUE, FALSE… (IS '', IS 'Lyon') : ORA-00908 ; ISNULL et
//   NOTNULL de SQLite et PostgreSQL : ORA-03049 (ORA-02000 dans un CASE WHEN) ; x NOT NULL : ORA-00920 ;
// - « * » en argument d'une autre fonction que COUNT, ou COUNT(DISTINCT *) : ORA-00936 ;
// - chaîne à la place d'un alias ou après un opérande (SELECT n 'Nom', n AS 'Nom') : ORA-00923 dans la
//   liste du SELECT ; après elle (FROM t 'x', WHERE a = 1 'x') ORA-03046, ORA-00907 dans une
//   sous-requête, ORA-02000 pour l'alias d'une table jointe avant son ON ;
// - deux chaînes accolées ('a'q'[b]', 'a'N'b') dans des parenthèses ou un CASE : ORA-00923 ;
// - texte ou nombre à la place d'un nom de table (FROM 'px') ou de requête WITH : ORA-00903 ; dans la
//   liste de colonnes d'un WITH : ORA-03050, ORA-03054 ;
// - deux signes de suite (- -1) : ORA-00936 ;
// - DISTINCT après une expression du SELECT (« COUNT DISTINCT a ») : ORA-00923 ;
// - UNION, INTERSECT, MINUS non suivi d'un SELECT : ORA-00928 ;
// - INNER, LEFT, RIGHT, FULL, CROSS sans JOIN après une table et son alias : ORA-02000 (NATURAL :
//   ORA-00905) ; sans alias, Oracle lit le mot comme l'alias et refuse le mot suivant (ORA-03049) ;
// - liste comparée à une sous-requête d'un autre nombre de colonnes : ORA-00947 ou ORA-00913.
//   checkSyntax (contrôle strict, appelé en tête de checkOracle).

import { RESERVED } from "./oracle-functions.js";

const COMPARISONS = ["=", "<>", "!=", "<", "<=", ">", ">=", "^="];
const BINARY = [...COMPARISONS, "+", "-", "/", "||"];
const SET_OPS = ["UNION", "INTERSECT", "MINUS", "EXCEPT"];
const JOIN_WORDS = ["INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL"];
// Mots qui ne peuvent que continuer une requête : après un point-virgule, ORA-03405.
const CONTINUATIONS = ["FROM", "WHERE", "GROUP", "HAVING", "ORDER", "UNION", "INTERSECT", "MINUS",
  "EXCEPT", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL", "ON", "USING", "AND", "OR",
  "CONNECT", "FETCH", "OFFSET"];
// Mots réservés qui ne peuvent pas commencer un opérande (END, FETCH, OFFSET peuvent être des noms
// de colonne : ils n'y sont pas).
const ENDS = ["FROM", "WHERE", "GROUP", "HAVING", "ORDER", "UNION", "INTERSECT", "MINUS", "EXCEPT",
  "CONNECT", "START", "THEN", "ELSE"];

// Mots de structure, jamais un nom de table, d'alias ou de fonction ici.
const STRUCTURE = new Set([...RESERVED, ...JOIN_WORDS, "JOIN", "OUTER", "USING", "LATERAL", "APPLY"]);
const name = (r, m) => m >= 0 && m < r.t.length && (r.t[m].kind === "qid" ||
  (r.t[m].kind === "id" && !STRUCTURE.has(r.t[m].upper)));

// Distance d'édition (JION, JOINT → JOIN).
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}
// Explication d'un JOIN absent : le mot qui suit est-il JOIN mal écrit ?
const misspelt = (r, m) => r.t[m]?.kind === "id" && distance(r.t[m].upper, "JOIN") <= 2
  ? ` (${r.t[m].text} : vouliez-vous dire JOIN ?)` : "";

export function checkSyntax(r) {
  return valueAsQueryName(r) ?? continuation(r) ?? quotedAlias(r) ?? valueAsTable(r) ?? parentheses(r) ?? missingOperand(r) ?? doubledSign(r) ?? missingLeft(r) ?? misplacedString(r) ?? joinedStrings(r) ?? isPredicate(r) ?? nullWord(r) ?? starArgument(r) ??
    misplacedDistinct(r) ?? setOperand(r) ?? joinKeyword(r) ?? emptyList(r) ?? tupleArity(r) ?? subqueryThenList(r);
}

// Mots qu'une chaîne peut suivre (WHERE 'a' = v, LIKE 'a', THEN 'b') : ils ne terminent pas un opérande.
const BEFORE_STRING = new Set(["SELECT", "DISTINCT", "UNIQUE", "ALL", "ANY", "SOME", "PRIOR", "CONNECT_BY_ROOT", "FROM", "JOIN",
  "WHERE", "HAVING", "ON", "BY", "WITH", "AND", "OR", "NOT", "IN", "IS", "LIKE", "LIKEC", "LIKE2", "LIKE4", "ESCAPE", "BETWEEN", "CASE",
  "WHEN", "THEN", "ELSE", "ZONE", "COLLATE", "TO", "DEFAULT", "SET", "VALUES", "FIRST", "NEXT", "OFFSET", "LIMIT", "REGEXP",
  "GLOB", "MATCH"]);

// Texte ou nombre à la place d'un nom : WITH 'c' AS (…), FROM 'px' (SQLite y lit le nom).
const isValue = (r, m) => ["str", "num"].includes(r.t[m]?.kind);
function notTable(r, m, what) {
  if (r.t[m].kind === "num") return `ORA-00903: invalid table name - ${r.t[m].text} est un nombre : ${what} est attendu ici.`;
  const name = r.textOf(m);
  return `ORA-00903: invalid table name - '${name}' entre apostrophes est un texte, pas un nom : ${what} s'écrit ` +
    (isPlainName(name) ? `sans apostrophes (${name}).` : "sans apostrophes.");
}

// WITH 'c' AS (…), WITH c ('x') AS (…).
function valueAsQueryName(r) {
  for (let m = 1; m < r.t.length; m++) {
    const first = r.isWord(m - 1, "WITH") && !r.isWord(m - 2, "START");
    const next = r.isOp(m - 1, ",") && r.isOp(m - 2, ")");
    if (!first && !next) continue;
    const list = r.isOp(m + 1, "(") ? r.matchParen(m + 1, r.t.length) : null;
    const body = list === null ? m + 1 : list + 1;
    const defined = r.isWord(body, "AS") && r.isOp(body + 1, "(");
    // v STARTS WITH 'a' : ce WITH n'ouvre pas une requête.
    const opens = first && (defined || m === 1 || r.isOp(m - 2, "(", ";") || r.isWord(m - 2, "AS"));
    if (isValue(r, m) && (opens || (next && defined))) return notTable(r, m, "le nom d'une requête WITH");
    if (list === null || !defined) continue;
    for (let c = m + 2; c < list; c++) {
      if (!isValue(r, c)) continue;
      return r.t[c].kind === "num" ? `ORA-03054: invalid identifier: "${r.t[c].text}" is a number - un nom de colonne est attendu ici.`
        : `ORA-03050: invalid identifier: "${r.textOf(c)}" is a reserved word - un nom de colonne s'écrit sans apostrophes.`;
    }
  }
  return null;
}

// FROM 'px', JOIN 'pk', FROM px, 'pk' : au début d'un élément du FROM, jointures entre parenthèses comprises.
function valueAsTable(r) {
  for (const sel of r.reading().selects) {
    const from = sel.region("FROM");
    if (!from) continue;
    let starts = true;   // un élément commence-t-il en m ?
    for (let m = from[0]; m < from[1]; m++) {
      if (r.isOp(m, "(") && !(starts && !r.isWord(m + 1, "SELECT", "WITH"))) {
        m = r.matchParen(m, from[1]) ?? from[1];
        starts = false;
        continue;
      }
      if (starts && isValue(r, m)) return notTable(r, m, "le nom d'une table");
      starts = r.isWord(m, "JOIN") || r.isOp(m, ",") || (starts && r.isOp(m, "("));
    }
  }
  return null;
}

// Le signe en k est-il celui d'un opérande (-1, a * -b), et non une addition ou une soustraction ?
export const isSign = (r, k) => r.isOp(k, "+", "-") && !endsOperand(r, k - 1);

// Deux signes de suite devant un opérande : - -1, 1 - - -1 (requête, ou expression d'un CREATE TABLE).
export function doubledSign(r) {
  for (let k = 0; k < r.t.length; k++) {
    if (isSign(r, k) && r.isOp(k + 1, "+", "-") && !r.isOp(k + 2, ")")) {
      return `ORA-00936: missing expression - deux signes se suivent : il manque une expression après ${r.t[k].text}, ou des parenthèses (-(-1)).`;
    }
  }
  return null;
}

// Le jeton m termine-t-il un opérande (nom, valeur, parenthèse, END, * du SELECT) ?
function endsOperand(r, m) {
  const token = r.t[m];
  if (!token) return false;
  if (token.kind === "op") {
    return token.text === ")" || (token.text === "*" && (r.isOp(m - 1, ".", ",") || r.isWord(m - 1, "SELECT", "DISTINCT", "UNIQUE", "ALL")));
  }
  if (token.kind !== "id" || r.isOp(m - 1, ".")) return true;
  if (token.upper === "AS") return endsOperand(r, m - 1);
  // DATE '…', TIMESTAMP '…', INTERVAL '…' : littéral, sauf après un opérande (n date '…').
  if (["DATE", "TIMESTAMP", "INTERVAL"].includes(token.upper)) return endsOperand(r, m - 1);
  return !BEFORE_STRING.has(token.upper);
}

// Chaînes qui suivent un opérande entre les jetons from et to, hors des parenthèses et des CASE.
function* stringsAfterOperand(r, from, to) {
  for (let m = from, depth = 0, cases = 0; m < to; m++) {
    if (r.isOp(m, "(")) depth++;
    else if (r.isOp(m, ")")) depth--;
    else if (depth !== 0 || r.isOp(m - 1, ".")) continue;
    else if (r.isWord(m, "CASE")) cases++;
    else if (r.isWord(m, "END") && cases > 0) cases--;
    else if (cases === 0 && r.t[m].kind === "str" && endsOperand(r, m - 1)) yield m;
  }
}

// SELECT n 'Nom', SELECT n AS 'Nom' : SQLite y lit un alias.
function quotedAlias(r) {
  for (const sel of r.reading().selects) {
    for (const m of stringsAfterOperand(r, sel.k + 1, sel.first)) {
      const name = r.textOf(m), cited = `'${name}' entre apostrophes est un texte, pas un nom : un alias s'écrit `;
      const advice = r.t[m - 1].kind === "str" ? "deux chaînes se suivent : reliez-les par ||, ou séparez-les par une virgule."
        : name === "" ? "'' est un texte vide, pas un nom : un alias s'écrit sans apostrophes."
          : isPlainName(name) ? `${cited}sans apostrophes (${name}) ou entre guillemets ("${name}").`
            : `${cited}entre guillemets ("${name}").`;
      return `ORA-00923: FROM keyword not found where expected - ${advice}`;
    }
  }
  return null;
}
const isPlainName = (text) => /^\p{L}[\p{L}\d_$#]*$/u.test(text) && !RESERVED.has(text.toUpperCase());

// FROM t 'x', WHERE a = 1 'x' : chaîne de trop après la liste du SELECT.
function misplacedString(r) {
  for (const sel of r.reading().selects) {
    for (const m of stringsAfterOperand(r, sel.first, sel.end)) {
      if (r.isWord(m - 1, "AS")) continue;   // FROM t AS 'x' : c'est AS qu'Oracle refuse
      const nested = r.isOp(sel.end, ")") ? "ORA-00907: missing right parenthesis" : null;
      const name = r.textOf(m);
      const inFrom = r.isWord(sel.first, "FROM") && !Object.values(sel.clauses).some((c) => c > sel.first && c < m);
      const join = inFrom ? pendingJoin(r, sel.first, m) : "none";
      const inTables = inFrom && join !== "on";
      // v ILIKE 'a' : un mot qui ne peut pas suivre l'opérande est refusé avant la chaîne.
      if (unknownWord(r, m - 1) && (!inTables || unknownWord(r, m - 2))) {
        const word = r.t[m - 1].text;
        return `${nested ?? r.notValid(m - 1)} - ${inTables ? `${word} est de trop après l'alias ${r.t[m - 2].text}` : `${word} ne peut pas suivre cette expression : Oracle n'a pas cet opérateur, ou il manque une virgule`}.`;
      }
      if (r.isWord(m - 2, "NOT") && endsOperand(r, m - 3) && endsOperand(r, m - 1)) {   // v NOT ILIKE 'a'
        return `${nested ?? "ORA-00920: invalid relational operator"} - NOT est suivi de IN, LIKE ou BETWEEN, pas de ${r.t[m - 1].text}.`;
      }
      const advice = !inTables ? "une chaîne ne peut pas suivre cette expression : il manque un opérateur (=, ||, AND…) ou une virgule."
        : `'${name}' entre apostrophes est un texte, pas un nom : l'alias d'une table s'écrit sans apostrophes${isPlainName(name) ? ` (${name})` : ""}.`;
      const code = join === "open" ? "ORA-02000: missing ON or USING keyword"
        : nested ?? r.notValid(m);
      return `${code} - ${advice}`;
    }
  }
  return null;
}

// Mots qui terminent une clause après un opérande (ORDER BY n DESC, INTERVAL '1' DAY, ROWS ONLY).
const TAIL_WORDS = ["ASC", "DESC", "LAST", "ONLY", "ROW", "ROWS", "END", "YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND"];
// Le mot m suit-il un opérande sans pouvoir le continuer (v ILIKE, t alias mot) ?
const unknownWord = (r, m) => r.t[m]?.kind === "id" && !r.isOp(m - 1, ".") && !r.isWord(m, "AS", ...TAIL_WORDS) && endsOperand(r, m) &&
  endsOperand(r, m - 1);

// Dernière jointure du FROM avant le jeton m : "open" si son ON ou USING manque encore, "on" si m suit
// sa condition, "none" sinon (virgule, CROSS JOIN, NATURAL JOIN).
function pendingJoin(r, from, m) {
  let state = "none";
  for (let k = from, depth = 0; k < m; k++) {
    if (r.isOp(k, "(")) depth++;
    else if (r.isOp(k, ")")) depth--;
    else if (depth !== 0) continue;
    else if (r.isWord(k, "ON")) state = "on";
    else if (r.isOp(k, ",") || r.isWord(k, "USING")) state = "none";
    else if (r.isWord(k, "JOIN")) {
      const start = r.isWord(k - 1, "INNER", "OUTER") ? k - 2 : k - 1;
      state = r.isWord(k - 1, "CROSS") || r.isWord(start, "NATURAL") || r.isWord(start - 1, "NATURAL") ? "none" : "open";
    }
  }
  return state;
}

// 'a'q'[b]' : la traduction les écrirait 'a''b', une seule chaîne pour SQLite.
function joinedStrings(r) {
  const joined = r.t.some((x, k) => x.kind === "str" && r.t[k + 1]?.kind === "str" && x.end === r.t[k + 1].start);
  return joined ? "ORA-00923: FROM keyword not found where expected - deux chaînes se suivent : reliez-les par ||, ou séparez-les par une virgule." : null;
}

function continuation(r) {
  if (r.t.some(({ kind, upper }) => kind === "id" && ["BEGIN", "DECLARE"].includes(upper))) return null;
  let depth = 0;
  for (let m = 0; m < r.t.length; m++) {
    if (r.isOp(m, "(")) depth++;
    else if (r.isOp(m, ")")) depth--;
    else if (depth === 0 && r.isOp(m, ";") && m > 0 && r.isWord(m + 1, ...CONTINUATIONS) &&
      !(r.isWord(m + 1, "CONNECT") && !r.isWord(m + 2, "BY")) &&   // CONNECT utilisateur : SQL*Plus
      // En fin de ligne, le point-virgule termine l'instruction pour SQL*Plus (la suite est une autre
      // instruction) ; au milieu d'une ligne, il est envoyé à Oracle avec elle.
      !r.src.slice(r.t[m].end, r.t[m + 1].start).includes("\n")) {
      return "ORA-03405: End of query reached; no additional text should follow. - le point-virgule " +
        `termine la requête : ${r.t[m + 1].text} qui le suit en fait partie, retirez ce point-virgule.`;
    }
  }
  return null;
}

// Parenthèses de chaque instruction (jusqu'au point-virgule).
function parentheses(r) {
  let open = [];
  for (let m = 0; m <= r.t.length; m++) {
    if (m < r.t.length && r.isOp(m, "(")) open.push(m);
    else if (m < r.t.length && r.isOp(m, ")")) {
      if (open.pop() === undefined) return null;   // parenthèse en trop : expliquée ailleurs
    } else if (m === r.t.length || r.isOp(m, ";")) {
      if (open.length) return unclosed(r, open);
      open = [];
    }
  }
  return null;
}

function unclosed(r, open) {
  const k = open[open.length - 1];
  if (k > 0 && r.t[k - 1].kind === "op" && COMPARISONS.includes(r.t[k - 1].text) && r.isWord(k + 1, "SELECT", "WITH")) {
    return "ORA-00921: unexpected end of SQL command - la sous-requête comparée n'est pas refermée : " +
      "ajoutez la parenthèse fermante à la fin.";
  }
  const n = open.length;
  return `ORA-00907: missing right parenthesis - il manque ${n} parenthèse${n > 1 ? "s" : ""} ` +
    "fermante" + (n > 1 ? "s." : ".");
}

function missingOperand(r) {
  const n = r.t.length;
  for (let m = 0; m < n; m++) {
    const { kind, text } = r.t[m];
    const binary = (kind === "op" && BINARY.includes(text)) || r.isWord(m, "AND", "OR");
    if (!binary) continue;
    // (+) : jointure externe d'Oracle, refusée ailleurs ; « / » seul : fin de script SQL*Plus.
    if (r.isOp(m, "+") && r.isOp(m - 1, "(") && r.isOp(m + 1, ")")) continue;
    if (r.isOp(m, "/") && (m === 0 || m === n - 1 || r.isOp(m - 1, ";"))) continue;
    const next = m + 1;
    const ends = next >= n || r.isOp(next, ";") || r.isOp(next, ")") || r.isOp(next, ",") || r.isWord(next, ...ENDS);
    if (!ends) continue;
    // « - » ou « + » d'un nombre en tête de liste (SELECT -1) : opérande présent à droite.
    return next >= n || r.isOp(next, ";")
      ? `ORA-00936: missing expression - la requête s'arrête après ${text} : il manque la suite.`
      : `ORA-00936: missing expression - il manque une expression après ${text}.`;
  }
  return null;
}

// Opérateur de comparaison sans opérande gauche : la colonne n'est pas répétée après AND ou OR.
function missingLeft(r) {
  for (let m = 1; m < r.t.length; m++) {
    const word = r.isWord(m, "IN", "LIKE", "BETWEEN", "IS", "AND", "OR");
    if (!word && !(r.t[m].kind === "op" && COMPARISONS.includes(r.t[m].text))) continue;
    const p = word && r.isWord(m - 1, "NOT") ? m - 2 : m - 1;
    if (p < 0 || !(r.isOp(p, "(") || r.isWord(p, "WHERE", "HAVING", "AND", "OR", "NOT", "ON", "WHEN"))) continue;
    const op = r.src.slice(r.t[p + 1].start, r.t[m].end).toUpperCase();
    if (["AND", "OR"].includes(op)) {
      return `ORA-00936: missing expression - ${op} relie deux conditions : il manque celle de gauche, après ${r.t[p].upper}.`;
    }
    return `ORA-00936: missing expression - il manque ce qui est comparé avant ${op} : après AND, OR ou WHERE, une ` +
      `condition s'écrit en entier (colonne ${op} …), même si c'est la même colonne que la précédente.`;
  }
  return null;
}

// IS [NOT] suivi d'autre chose qu'un prédicat. COMMENT … IS 'texte' et PL/SQL (… IS BEGIN) à part.
const PREDICATES = ["NULL", "TRUE", "FALSE", "JSON", "EMPTY", "OF", "A", "NAN", "INFINITE", "DANGLING", "PRESENT"];
function isPredicate(r) {
  const block = r.t.some((x, m) => r.isWord(m, "BEGIN", "DECLARE", "PROCEDURE", "FUNCTION", "PACKAGE", "TRIGGER", "TYPE"));
  if (block) return null;
  for (const { start, end } of r.reading().statements) {
    if (r.isWord(start, "COMMENT")) continue;
    for (let k = start + 1; k < end; k++) {
      if (!r.isWord(k, "IS") || r.isOp(k - 1, ".")) continue;
      const not = r.isWord(k + 1, "NOT");
      const m = k + (not ? 2 : 1);
      if (m < end && r.isWord(m, ...PREDICATES)) continue;
      const { kind, text, upper } = r.t[m < end ? m : m - 1];
      const token = kind === "str" ? text.replace(/^[Nn]?'|'$/g, "") : kind === "qid" ? text.slice(1, -1) : upper;
      const near = kind === "id" && m < end && distance(token, "NULL") <= 2 ? ` (${text} : vouliez-vous dire NULL ?)` : "";
      const hint = kind === "str" && token === ""
        ? `sous Oracle, la chaîne vide '' est NULL : écrivez IS ${not ? "NOT " : ""}NULL.`
        : `IS ${not ? "NOT " : ""}s'emploie avec NULL${near} ; pour comparer à une valeur, écrivez ${not ? "<>" : "="}.`;
      return `ORA-00908: Unexpected token ${token} after IS or IS NOT, when expecting a predicate, like NULL or TRUE. - ${hint}`;
    }
  }
  return null;
}

// v ISNULL, v NOTNULL, v NOT NULL dans une condition (dans un SELECT, ISNULL serait l'alias de v).
function nullWord(r) {
  for (let k = 1; k < r.t.length; k++) {
    const two = r.isWord(k, "NOT") && r.isWord(k + 1, "NULL");
    if (!(two || r.isWord(k, "ISNULL", "NOTNULL")) || r.isOp(k + 1, "(", ".") || r.isOp(k - 1, ".")) continue;
    if (!name(r, k - 1) && !r.isOp(k - 1, ")") && !["num", "str"].includes(r.t[k - 1].kind)) continue;
    let m = k - 1;
    for (let depth = 0; m >= 0; m--) {
      if (r.isOp(m, ")")) depth++;
      else if (r.isOp(m, "(")) depth = Math.max(0, depth - 1);
      else if (depth === 0 && r.isWord(m, "WHERE", "HAVING", "ON", "WHEN", "SELECT", "FROM", "THEN", "ELSE", "BY")) break;
    }
    if (m < 0 || !r.isWord(m, "WHERE", "HAVING", "ON", "WHEN")) continue;
    const code = two ? "ORA-00920: invalid relational operator" : r.isWord(m, "WHEN") ? "ORA-02000: missing THEN keyword" : r.notValid(k);
    return `${code} - sous Oracle, une valeur absente se teste par IS ${r.isWord(k, "ISNULL") ? "" : "NOT "}NULL.`;
  }
  return null;
}

function starArgument(r) {
  for (let m = 0; m + 3 < r.t.length; m++) {
    if (r.t[m].kind !== "id" || !r.isOp(m + 1, "(")) continue;
    const fn = r.t[m].upper;
    const quantified = r.isWord(m + 2, "DISTINCT", "ALL", "UNIQUE");
    const star = m + 2 + (quantified ? 1 : 0);
    if (!r.isOp(star, "*") || !r.isOp(star + 1, ")")) continue;
    if (fn === "COUNT" && !quantified) continue;
    if (fn === "COUNT") {
      return "ORA-00936: missing expression - COUNT(*) compte les lignes ; pour compter des valeurs " +
        `distinctes, nommez la colonne : COUNT(${r.t[m + 2].upper} colonne).`;
    }
    return `ORA-00936: missing expression - * ne s'emploie qu'avec COUNT (COUNT(*)) : écrivez ${fn}(colonne).`;
  }
  return null;
}

function misplacedDistinct(r) {
  for (let k = 0; k < r.t.length; k++) {
    if (!r.isWord(k, "SELECT")) continue;
    const sel = r.selectAt(k);
    let depth = 0;
    for (let m = k + 1; m < sel.first && m < r.t.length; m++) {
      if (r.isOp(m, "(")) depth++;
      else if (r.isOp(m, ")")) depth--;
      if (depth !== 0 || !r.isWord(m, "DISTINCT", "UNIQUE")) continue;
      const { kind } = r.t[m - 1];
      if (r.isWord(m - 1, "SELECT", "ALL")) continue;
      if (["id", "qid", "num", "str"].includes(kind) || r.isOp(m - 1, ")")) {
        const word = r.t[m].upper;
        return `ORA-00923: FROM keyword not found where expected - ${word} se place juste après SELECT ` +
          `(SELECT ${word} a, b) ou dans les parenthèses d'un agrégat (COUNT(${word} a)).`;
      }
    }
  }
  return null;
}

function setOperand(r) {
  for (let m = 0; m < r.t.length; m++) {
    if (!r.isWord(m, ...SET_OPS)) continue;
    let next = m + 1;
    if (r.isWord(m, "UNION") && r.isWord(next, "ALL")) next++;
    if (r.isWord(next, "SELECT", "WITH") || r.isOp(next, "(")) continue;
    const op = r.t[m].upper;
    return `ORA-00928: SELECT keyword missing - ${op} relie deux requêtes complètes : ` +
      `SELECT … FROM … ${op} SELECT … FROM ….`;
  }
  return null;
}

function joinKeyword(r) {
  for (let k = 0; k < r.t.length; k++) {
    if (!r.isWord(k, "SELECT")) continue;
    const frm = r.selectAt(k).region("FROM");
    if (!frm) continue;
    let depth = 0;
    for (let m = frm[0]; m < frm[1]; m++) {
      if (r.isOp(m, "(")) depth++;
      else if (r.isOp(m, ")")) depth--;
      if (depth !== 0 || !r.isWord(m, ...JOIN_WORDS) || r.isWord(m + 1, "JOIN")) continue;
      const word = r.t[m].upper;
      // NATURAL [INNER | LEFT | RIGHT | FULL [OUTER]] JOIN : la suite est contrôlée sur son propre mot.
      if (word === "NATURAL" && r.isWord(m + 1, "INNER", "LEFT", "RIGHT", "FULL")) continue;
      if (r.isWord(m + 1, "OUTER")) {
        if (r.isWord(m + 2, "JOIN") || !["LEFT", "RIGHT", "FULL"].includes(word)) continue;
        return `ORA-02000: missing JOIN keyword - ${word} OUTER JOIN table ON … : JOIN manque ou est mal écrit${misspelt(r, m + 2)}.`;
      }
      // Table suivie de son alias : le mot ne peut qu'ouvrir une jointure.
      const aliased = name(r, m - 1) && (name(r, m - 2) || r.isOp(m - 2, ")")) && !r.isOp(m - 2, ".");
      if (aliased) {
        if (word === "NATURAL") return `ORA-00905: missing keyword - NATURAL JOIN table : JOIN manque ou est mal écrit${misspelt(r, m + 1)}.`;
        return `ORA-02000: missing JOIN keyword - ${word} JOIN table … : JOIN manque ou est mal écrit${misspelt(r, m + 1)}.`;
      }
      // Sans alias, le mot est l'alias de la table ; un nom qui le suit est de trop.
      if (r.t[m + 1]?.kind === "id" && !r.isWord(m + 1, "ON", "USING", "WHERE", "GROUP", "HAVING", "ORDER",
        "CONNECT", "START", "UNION", "INTERSECT", "MINUS", "EXCEPT", "FETCH", "OFFSET", "JOIN")) {
        return `${r.notValid(m + 1)} - ${word} n'est suivi de JOIN : Oracle le lit comme l'alias de la table ` +
          `qui précède ; écrivez ${word === "CROSS" || word === "NATURAL" ? word : `${word} [OUTER]`} JOIN.`;
      }
    }
  }
  return null;
}

// Nombre d'éléments d'une liste comparée à une sous-requête.
// (SELECT a, b …) = (x, y) : Oracle n'admet la sous-requête de plusieurs colonnes qu'à droite.
function subqueryThenList(r) {
  for (let m = 1; m + 1 < r.t.length; m++) {
    if (!(r.t[m].kind === "op" && COMPARISONS.includes(r.t[m].text)) || !r.isOp(m - 1, ")") || !r.isOp(m + 1, "(")) continue;
    if (r.isWord(m + 2, "SELECT", "WITH")) continue;
    const open = r.openOf(m - 1);
    if (open === null || open < 0 || !r.isWord(open + 1, "SELECT")) continue;
    const close = r.matchParen(m + 1, r.t.length);
    if (close === null || r.splitTop(m + 2, close).length < 2) continue;
    const items = r.selectAt(open + 1).items;
    if (items.length < 2 && !items.some(([, e]) => r.isOp(e - 1, "*"))) continue;
    return "ORA-00936: missing expression - une liste se compare à une sous-requête écrite à droite : " +
      "(x, y) = (SELECT a, b …), pas l'inverse.";
  }
  return null;
}

// IN (), = ALL () : liste vide.
function emptyList(r) {
  for (let m = 1; m + 1 < r.t.length; m++) {
    if (!r.isOp(m, "(") || !r.isOp(m + 1, ")")) continue;
    const quantified = r.isWord(m - 1, "ANY", "ALL", "SOME") && r.t[m - 2]?.kind === "op" && COMPARISONS.includes(r.t[m - 2].text);
    if (!quantified && !r.isWord(m - 1, "IN")) continue;
    return `ORA-00936: missing expression - la liste après ${r.t[m - 1].upper} est vide : ` +
      "écrivez au moins une valeur entre les parenthèses.";
  }
  return null;
}

const ORDERING = ["<", "<=", ">", ">="];

function tupleArity(r) {
  for (let m = 1; m < r.t.length; m++) {
    if (!r.isOp(m, "(")) continue;
    let p = m - 1;
    const quantified = r.isWord(p, "ANY", "ALL", "SOME");
    if (quantified) p--;
    const comparison = r.t[p].kind === "op" && COMPARISONS.includes(r.t[p].text);
    if (!comparison && !r.isWord(p, "IN")) continue;
    const select = r.isWord(m + 1, "SELECT");
    if (!select && !(quantified && r.isOp(m + 1, "("))) continue;
    const items = select ? r.selectAt(m + 1).items : null;
    const star = select && items.some(([, e]) => r.isOp(e - 1, "*"));
    if (r.isWord(p, "IN") && r.isWord(p - 1, "NOT")) p--;
    const group = r.isOp(p - 1, ")") ? r.openOf(p - 1) : null;
    // Appel de fonction, ou sous-requête à gauche.
    const tuple = group !== null && group >= 0 && !name(r, group - 1) && !r.isWord(group + 1, "SELECT", "WITH");
    const left = tuple ? r.splitTop(group + 1, p - 1).length : 1;
    // x op ALL (SELECT a, b …) : une seule valeur comparée.
    if (left < 2) {
      if (quantified && select && !star && items.length > 1) {
        return `ORA-00913: too many values - la sous-requête de ${r.t[m - 1].upper} renvoie ` +
          `${items.length} colonnes alors qu'il n'en faut qu'une : gardez une seule colonne dans son SELECT, ` +
          "ou comparez une liste, (a, b) = ALL (SELECT a, b …).";
      }
      continue;
    }
    // (a, b) > ALL (…), (a, b) < (SELECT …) : Oracle ne compare une liste que par =, <> ou IN.
    if (comparison && ORDERING.includes(r.t[p].text)) {
      return "ORA-01796: this operator cannot be used with lists - une liste (a, b) ne se compare à " +
        "une sous-requête ou par ALL, ANY qu'avec =, <> ou IN, pas avec <, >, <= ou >=.";
    }
    if (!select || star || items.length === left) continue;
    return items.length < left
      ? `ORA-00947: not enough values - la liste compare ${left} valeurs, la sous-requête n'en renvoie que ` +
        `${items.length} : son SELECT doit avoir ${left} colonnes, dans le même ordre.`
      : `ORA-00913: too many values - la liste compare ${left} valeurs, la sous-requête en renvoie ` +
        `${items.length} : son SELECT doit avoir ${left} colonnes, dans le même ordre.`;
  }
  return null;
}
