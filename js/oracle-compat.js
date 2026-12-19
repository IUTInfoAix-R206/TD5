// oracle-compat.js - couche de compatibilité Oracle → SQLite (navigateur).
//
// Les pages web des TD simulent Oracle, SGBD du cours, avec SQLite (sql.js). Ce module est
// la seule implémentation de cette traduction (docs/adr/0001-simulation-oracle-en-javascript.md) :
// la page l'exécute, le générateur aussi (scripts/webtd-run.mjs) pour précalculer les
// empreintes attendues. Le comportement attendu est défini par Oracle lui-même
// (scripts/oracle-compat-probes.json, vérifié par scripts/verify-oracle-parity.py) ; tests
// sans Oracle : scripts/test-oracle-compat.mjs.
//
// translateOracle(sql), idempotente, laisse intacts chaînes, identifiants entre guillemets,
// commentaires et instructions CREATE TABLE / ALTER TABLE (SQLite y interdit les fonctions
// non déterministes, que sql.js ne sait pas déclarer), sauf la requête d'un CREATE TABLE … AS :
//   - comparaisons quantifiées ALL / ANY / SOME (sql-quantifiers.js) ;
//   - opérateurs binaires + - * / || → ORA_ADD, ORA_SUB, ORA_MUL, ORA_DIV, ORA_CONCAT, en respectant
//     les priorités d'Oracle (* / % > + - ||), l'associativité à gauche et le moins unaire ;
//   - fonctions Oracle → ORA_<NOM>(…) avec arguments optionnels complétés (NVL, NVL2, MOD,
//     LPAD, RPAD, INITCAP, SUBSTR, INSTR, REGEXP_LIKE, TO_NUMBER, TO_CHAR, TO_DATE,
//     ADD_MONTHS, MONTHS_BETWEEN, LAST_DAY, TRUNC) ; DECODE → CASE ; GREATEST / LEAST →
//     MAX / MIN scalaires ; EXTRACT(YEAR FROM d) → ORA_EXTRACT('YEAR', d) ;
//     TRIM([LEADING|TRAILING|BOTH] [c] FROM s), TRIM(s) → ORA_TRIM(mode, c, s) ;
//   - opérande comparé à une date → ORA_AS_DATE, à un nombre → ORA_AS_NUM ;
//   - SYSDATE → ORA_SYSDATE() ; littéral DATE '…' → ('…') ; '' → NULL (Oracle) ;
//   - requête entre parenthèses en tête d'instruction ou autour d'une opération ensembliste
//     ((SELECT …) UNION (SELECT …)) : parenthèses retirées, ou SELECT * FROM (…) si le membre
//     a son propre ORDER BY / FETCH, une opération ensembliste ou un WITH ;
//   - MINUS → EXCEPT ; OFFSET n ROWS / FETCH FIRST n ROWS ONLY → LIMIT / OFFSET ;
//   - ORDER BY : NULL en dernier en ordre croissant, en premier en décroissant (Oracle) ;
//   - START WITH / CONNECT BY → WITH RECURSIVE (classe Hierarchy).
// Les fonctions ORA_… sont posées sur la base par setupOracle (oracle-install.js) et écrites dans
// oracle-values.js, oracle-calendar.js, oracle-formats.js et oracle-text.js.

import { rewriteQuantifiers } from "./sql-quantifiers.js";
import { RESERVED, FUNCTIONS, AGGREGATES, functionError } from "./oracle-functions.js";
import { readQuery, ALIAS_WORDS } from "./query-reading.js";
import { rewriteAnalytic, rewriteNullTreatment, checkWindows, withoutNullTreatment } from "./oracle-analytic.js";
import { rewriteClauseOrder, checkClauses, checkWithPlace, rewriteDoubledParens } from "./oracle-clauses.js";
import { rewriteRecursive, checkRecursive } from "./oracle-recursive.js";
import { checkJoins } from "./oracle-joins.js";
import { checkNames } from "./oracle-names.js";
import { checkSyntax } from "./oracle-syntax.js";
import { checkTypes, FOREIGN, rewriteCommaJoins, rewriteNestedJoins } from "./oracle-types.js";
import { emptyGrouping, flattenGrouping, rewriteGrouping, unwrapGroupBy } from "./oracle-grouping.js";
import { timestampLiteral } from "./oracle-calendar.js";

// Catalogue des fonctions (oracle-functions.js), relu ici par les modules qui importent ce fichier.
export { FUNCTIONS, AGGREGATES };

// ── Tokenisation ─────────────────────────────────────────────────────────────

export const TOKEN_RE = new RegExp(
  "(?<ws>\\s+)" +
  "|(?<comment>--[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$))" +
  "|(?<str>(?:[Nn](?='))?'(?:[^']|'')*'?)" +   // N'…' : littéral national (NCHAR), une chaîne
  "|(?<qid>\"(?:[^\"]|\"\")*\"?|`[^`]*`?|\\[[^\\]]*\\]?)" +
  "|(?<num>(?:[0-9]+\\.?[0-9]*|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?)" +
  "|(?<id>[A-Za-z_\\u00C0-\\u024F][A-Za-z0-9_$#\\u00C0-\\u024F]*)" +
  "|(?<op>\\|\\||<=|>=|<>|!=|==|->>|->|::|[^\\s])",
  "y");

// Mots réservés qui ne peuvent pas être un opérande (ils terminent une expression).
export const KEYWORDS = new Set(`
  SELECT FROM WHERE GROUP BY HAVING ORDER ASC DESC AND OR NOT IN IS LIKE GLOB REGEXP
  MATCH ESCAPE BETWEEN EXISTS AS ON USING JOIN INNER LEFT RIGHT FULL OUTER CROSS
  NATURAL UNION ALL ANY SOME INTERSECT EXCEPT MINUS DISTINCT WHEN THEN ELSE END WITH
  RECURSIVE LIMIT OFFSET FETCH FIRST NEXT ROWS ROW ONLY OVER PARTITION WINDOW FILTER
  RANGE PRECEDING FOLLOWING UNBOUNDED CURRENT INSERT INTO VALUES UPDATE SET DELETE
  CREATE TABLE VIEW DROP ALTER ADD CONSTRAINT PRIMARY FOREIGN KEY REFERENCES UNIQUE
  CHECK DEFAULT INDEX BEGIN COMMIT ROLLBACK START CONNECT PRIOR NULLS COLLATE
  RETURNING ISNULL NOTNULL
`.split(/\s+/).filter(Boolean));

const HOUR_LITERAL = /^'\s*[0-9]{1,2}\s*(?:[:hH]\s*[0-9]{0,2}(?::[0-9]{0,2})?)?\s*'$/;
const COMPARISONS = ["=", "<>", "!=", "<", "<=", ">", ">="];
const LEVELS = [["*", "/", "%"], ["+", "-", "||"]];
const SET_OPS = ["UNION", "INTERSECT", "EXCEPT", "MINUS"];
const WRAP = { "+": "ORA_ADD", "-": "ORA_SUB", "*": "ORA_MUL", "/": "ORA_DIV", "||": "ORA_CONCAT" };
// Fonctions calculées par SQLite en flottant : leur résultat passe par ORA_SNAP (0.1 + 0.2 = 0.3).
const FLOATING = ["SUM", "AVG", "POWER"];
// Une fonction JavaScript rend toujours un réel à SQLite (12.0 pour 12). ORA_MUL et ORA_SNAP rendent
// l'écriture du nombre, que ce CAST relit : 12 reste un entier (LENGTH(q * 4)), et la comparaison
// avec un texte se fait en nombre (q * 4 = '12').
const numeric = (call) => `CAST(${call} AS NUMERIC)`;

const NUMBER_TYPES = ["NUMBER", "NUMERIC", "DECIMAL", "DEC"];
// Types et mots suivis d'une parenthèse sans être des appels de fonction (functionCalls).
const TYPE_NAMES = new Set(`NUMBER NUMERIC DECIMAL DEC INTEGER INT SMALLINT FLOAT REAL DOUBLE
  BINARY_DOUBLE BINARY_FLOAT VARCHAR2 VARCHAR NVARCHAR2 CHAR NCHAR RAW TIMESTAMP INTERVAL UROWID ROWID`.split(/\s+/));
const NOT_CALLS = new Set(["MODIFY", "KEEP", "PIVOT", "UNPIVOT", "LATERAL", "RENAME", "CYCLE", "SEARCH",
  "CASE", "ROLLUP", "CUBE", "SETS", "IDENTITY", "STORAGE", "NOCYCLE", "APPLY", "SAMPLE", "MEASURES",
  "DIMENSION", "RULES", "MATCH_RECOGNIZE", "VARYING", "LEADING", "TRAILING", "BOTH",
  // Requêtes hiérarchiques : leur contrôle propre donne un message plus précis.
  "SYS_CONNECT_BY_PATH", "CONNECT_BY_ROOT"]);
// Mots réservés qui ouvrent ou relient des clauses : jamais pris pour un nom mal choisi.
const STRUCTURE_WORDS = new Set(["FROM", "WHERE", "GROUP", "ORDER", "HAVING", "UNION", "INTERSECT",
  "MINUS", "EXCEPT", "CONNECT", "START", "FOR", "INTO"]);
const TIME_UNITS = new Set(["YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND"]);
const FLOAT_TYPES = ["FLOAT", "REAL", "DOUBLE", "BINARY_DOUBLE", "BINARY_FLOAT"];
const EXTRACT_FIELDS = ["YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND"];

// "X" → [X] : SQLite prend "X" pour une chaîne si aucune colonne X n'existe ; [X] est
// toujours un identifiant, comme "X" sous Oracle.
function bracket(text) {
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    const inner = text.slice(1, -1).replace(/""/g, '"');
    if (!inner.includes("]")) return `[${inner}]`;
  }
  return text;
}

// Jetons d'un texte SQL, sans blancs ni commentaires : { kind, text, upper, start, end }.
//   kind   "id" (mot ou nom), "qid" (nom entre guillemets), "str", "num" ou "op" ;
//   text   le jeton tel qu'écrit, upper le même en majuscules ;
//   start, end   ses bornes [début, fin[ dans le texte.
function tokenize(sql) {
  const toks = [];
  let pos = 0;
  while (pos < sql.length) {
    TOKEN_RE.lastIndex = pos;
    const m = TOKEN_RE.exec(sql);
    const kind = Object.keys(m.groups).find((g) => m.groups[g] !== undefined);
    if (kind !== "ws" && kind !== "comment") {
      toks.push({ kind, text: m[0], upper: m[0].toUpperCase(), start: m.index, end: m.index + m[0].length });
    }
    pos = m.index + m[0].length;
  }
  return toks;
}

// Opérateurs de comparaison qu'Oracle admet et que SQLite ne lit pas : ^= (synonyme de <>), et les
// deux signes séparés par un blanc (> =, < >, ! =). Récrits sans changer la longueur du texte : les
// positions des jetons, citées dans les erreurs, restent celles de l'étudiant. Idempotente.
export function joinOperators(sql) {
  if (!/\^\s*=|[!<>]\s+[=>]/.test(sql)) return sql;
  const t = tokenize(sql);
  let out = sql;
  for (let k = 0; k + 1 < t.length; k++) {
    const [a, b] = [t[k], t[k + 1]];
    if (a.kind !== "op" || b.kind !== "op" || !["^=", "!=", "<=", ">=", "<>"].includes(a.text + b.text)) continue;
    if (sql.slice(a.end, b.start).trim() !== "") continue;   // commentaire entre les deux signes
    const text = a.text === "^" ? "!=" : a.text + b.text;
    out = out.slice(0, a.start) + text + " ".repeat(b.end - a.start - 2) + out.slice(b.end);
  }
  return out;
}

// Mots qui ouvrent une contrainte dans une liste de colonnes (après le nom : contrainte en ligne).
const COLUMN_CONSTRAINT_STARTS = ["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK"];

// Refus d'une colonne sans type, texte d'Oracle 23ai (la page y ajoute une explication).
export const UNTYPED_COLUMN = "ORA-02263: need to specify the data type for this column";

export class Rewriter {
  constructor(sql) {
    this.src = sql;
    this.t = tokenize(sql);
  }

  // Éléments [x, y) d'une liste de CREATE TABLE ou d'ALTER TABLE … ADD, classés comme Oracle :
  // "empty", "constraint", "typed", "inherited" (sans type, admise : colonne virtuelle AS (…) /
  // GENERATED, ou visée par une clé étrangère, REFERENCES en ligne ou FOREIGN KEY (col) de la
  // liste, qui lui donne le type de la colonne référencée) ou "untyped" (ORA-02263).
  columnKinds(items) {
    const key = (m) => (this.t[m].kind === "qid" ? this.t[m].text.slice(1, -1) : this.t[m].upper);
    const referenced = new Set();
    for (const [x, y] of items) {
      const f = this.isWord(x, "CONSTRAINT") ? x + 2 : x;
      if (!this.isWord(f, "FOREIGN") || !this.isWord(f + 1, "KEY") || !this.isOp(f + 2, "(")) continue;
      const close = this.matchParen(f + 2, y);
      for (let m = f + 3; close !== null && m < close; m++) if (this.t[m].kind !== "op") referenced.add(key(m));
    }
    return items.map(([x, y]) => {
      if (x >= y) return "empty";
      if (this.isWord(x, ...COLUMN_CONSTRAINT_STARTS, "FOREIGN")) return "constraint";
      if (x + 1 < y && !this.isWord(x + 1, ...COLUMN_CONSTRAINT_STARTS, "NOT", "NULL", "DEFAULT",
          "REFERENCES", "AS", "GENERATED", "VISIBLE", "INVISIBLE")) return "typed";
      if (this.isWord(x + 1, "AS", "GENERATED") || referenced.has(key(x))) return "inherited";
      let depth = 0;
      for (let m = x + 1; m < y; m++) {
        if (this.isOp(m, "(")) depth++;
        else if (this.isOp(m, ")")) depth--;
        else if (depth === 0 && this.isWord(m, "REFERENCES")) return "inherited";
      }
      return "untyped";
    });
  }

  // Utilitaires sur les jetons
  isOp(k, ...texts) {
    return k >= 0 && k < this.t.length && this.t[k].kind === "op" && texts.includes(this.t[k].text);
  }

  // TRIM( … ) est un appel de fonction, pas une table ou un CTE nommés trim (INSERT INTO trim(a),
  // WITH trim(a) AS (…), CREATE TABLE IF NOT EXISTS trim(…), CREATE INDEX ix ON trim(a)).
  trimCall(k) {
    if (!this.isWord(k, "TRIM") || !this.isOp(k + 1, "(")) return false;
    if (k > 0 && (this.isOp(k - 1, ".") ||
        this.isWord(k - 1, "INTO", "TABLE", "VIEW", "UPDATE", "WITH", "REFERENCES", "EXISTS"))) return false;
    // ON d'un CREATE INDEX (l'expression d'un index n'a pas de ON), pas celui d'une jointure.
    if (this.isWord(k - 1, "ON") && this.inCreateIndex(k)) return false;
    const m = this.matchParen(k + 1, this.t.length);
    return !(m !== null && this.isWord(m + 1, "AS") && this.isOp(m + 2, "("));
  }

  // Le jeton k appartient-il à une instruction CREATE [UNIQUE|BITMAP] INDEX ? SQLite n'admet
  // pas les fonctions ORA_* (non déterministes) dans l'expression d'un index.
  inCreateIndex(k) {
    let s = k;
    while (s > 0 && !this.isOp(s - 1, ";")) s--;
    const i = s + (this.isWord(s + 1, "UNIQUE", "BITMAP") ? 2 : 1);
    return this.isWord(s, "CREATE") && this.isWord(i, "INDEX");
  }

  // Mot du jeton k en majuscules, null si ce n'est pas un mot (opérateur, texte, nom entre guillemets…).
  word(k) {
    return k >= 0 && k < this.t.length && this.t[k].kind === "id" ? this.t[k].upper : null;
  }

  isWord(k, ...words) {
    return k >= 0 && k < this.t.length && this.t[k].kind === "id" && words.includes(this.t[k].upper);
  }

  // Texte qui précède le jeton k, comme Oracle le cite dans ses erreurs de syntaxe : ses 30
  // derniers caractères après « ... », sans le nom coupé en tête ni les blancs qui le suivent
  // (« '...Pilote WHERE ' », « '..., COUNT(*) FROM Vol GROUPE ' »).
  before(k) {
    const text = this.src.slice(0, k < this.t.length ? this.t[k].start : this.src.length);
    if (text.length <= 30) return text;
    const tail = text.slice(-30);
    return `...${/[\w$#]/.test(text[text.length - 31]) ? tail.replace(/^[\w$#]*\s*/, "") : tail}`;
  }

  // Littéral INTERVAL 'v' UNITÉ [(p)] [TO UNITÉ [(p)]] en k (avant j) : { nxt, out }, null s'il ne
  // se lit pas. Jours à secondes : nombre de jours ; années et mois : ORA_YM(mois), qu'ORA_ADD et
  // ORA_SUB ajoutent à une date comme Oracle (jour inexistant : ORA-01839).
  interval(k, j) {
    const precision = (m) => (this.isOp(m, "(") && this.t[m + 1]?.kind === "num" && this.isOp(m + 2, ")") ? m + 3 : m);
    const units = ["YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND"];
    let m = k + 2;
    if (m >= j || !this.isWord(m, ...units)) return null;
    const first = units.indexOf(this.t[m].upper);
    m = precision(m + 1);
    let last = first;
    if (this.isWord(m, "TO") && m + 1 < j && this.isWord(m + 1, ...units)) {
      last = units.indexOf(this.t[m + 1].upper);
      m = precision(m + 2);
    }
    if (last < first || (first < 2) !== (last < 2)) return null;
    const raw = this.t[k + 1].text.replace(/^[Nn]/, "").slice(1, -1).replace(/''/g, "'").trim();
    const sign = raw.startsWith("-") ? -1 : 1;
    const parts = raw.replace(/^[+-]/, "").split(first < 2 ? "-" : /[\s:]+/);
    if (parts.length !== last - first + 1 || !parts.every((x) => /^\d+(\.\d+)?$/.test(x))) return null;
    if (first < 2) {
      const months = parts.reduce((s, x, i) => s + Number(x) * (first + i === 0 ? 12 : 1), 0);
      return { nxt: m, out: `ORA_YM(${sign * months})` };
    }
    const seconds = [86400, 3600, 60, 1];
    const total = parts.reduce((s, x, i) => s + Number(x) * seconds[first - 2 + i], 0);
    return { nxt: m, out: `(${sign * total / 86400})` };
  }

  // Erreur de syntaxe d'Oracle 23ai sur le jeton k (ORA-03047/03048/03049).
  notValid(k) {
    const { kind, text, upper: word } = this.t[k];
    const what = kind === "num" ? `ORA-03047: number '${text}'`
      : kind === "id" && !RESERVED.has(word) ? `ORA-03049: SQL keyword '${word}'`
        : `ORA-03048: SQL reserved word '${kind === "id" ? word : text}'`;
    return `${what} is not syntactically valid following '${this.before(k)}'`;
  }

  gap(a, b) {
    return this.src.slice(this.t[a].end, this.t[b].start);
  }

  // Lecture du texte (query-reading.js), faite une fois : les contrôles et les réécritures
  // ne changent pas les jetons d'une instance.
  reading() {
    return (this.queryReading ??= readQuery(this));
  }

  // Requête SELECT dont le mot SELECT est en k.
  selectAt(k) {
    return this.reading().selects.find((s) => s.k === k);
  }

  // Parenthèse ouvrante qui correspond à la fermante k.
  openOf(k) {
    let depth = 0;
    for (let m = k; m >= 0; m--) {
      if (this.isOp(m, ")")) depth++;
      else if (this.isOp(m, "(") && --depth === 0) return m;
    }
    return null;
  }

  matchParen(k, j) {
    let depth = 0;
    for (let m = k; m < j; m++) {
      if (this.isOp(m, "(")) depth++;
      else if (this.isOp(m, ")")) {
        depth--;
        if (depth === 0) return m;
      }
    }
    return null;
  }

  matchCase(k, j) {
    let depth = 0;
    for (let m = k; m < j; m++) {
      if (this.isWord(m, "CASE")) depth++;
      else if (this.isWord(m, "END")) {
        depth--;
        if (depth === 0) return m;
      }
    }
    return null;
  }

  splitTop(a, b) {
    const parts = [];
    let start = a, depth = 0;
    for (let m = a; m < b; m++) {
      if (this.isOp(m, "(")) depth++;
      else if (this.isOp(m, ")")) depth--;
      else if (depth === 0 && this.isOp(m, ",")) {
        parts.push([start, m]);
        start = m + 1;
      }
    }
    parts.push([start, b]);
    return parts;
  }

  group(k, m) {
    if (m === k + 1) return this.t[k].text + this.gap(k, m) + this.t[m].text;
    return this.t[k].text + this.gap(k, k + 1) + this.transform(k + 1, m) +
      this.gap(m - 1, m) + this.t[m].text;
  }

  string(k) {
    return /^[Nn]?''$/.test(this.t[k].text) ? "NULL" : this.t[k].text.replace(/^[Nn]/, "");
  }

  call(name, k, m) {
    if (name === "EXTRACT") {
      if (m - k >= 4 && this.t[k + 1].kind === "id" &&
          EXTRACT_FIELDS.includes(this.t[k + 1].upper) && this.isWord(k + 2, "FROM")) {
        return `ORA_EXTRACT('${this.t[k + 1].upper}', ${this.transform(k + 3, m)})`;
      }
      return null;
    }
    if (name === "CAST") return this.cast(k, m);
    if (name === "TRIM") return this.trim(k, m);
    if (m === k + 1) return null;
    const args = this.splitTop(k + 1, m);
    if (args.some(([a, b]) => a === b)) return null;
    const texts = args.map(([a, b]) => this.transform(a, b));
    const n = texts.length;
    if (name === "DECODE") {
      if (n < 3) return null;
      const expr = texts[0], rest = texts.slice(1);
      const whens = [];
      for (let i = 0; i < rest.length - 1; i += 2) whens.push(`WHEN (${expr}) IS (${rest[i]}) THEN ${rest[i + 1]}`);
      const other = rest.length % 2 ? ` ELSE ${rest[rest.length - 1]}` : "";
      return `CASE ${whens.join(" ")}${other} END`;
    }
    if ((name === "CONCAT" || name === "ORA_CONCAT") && n === 2) {
      // CONCAT d'Oracle = || : NULL ignoré, résultat vide → NULL (concat de SQLite rend '').
      const kept = args.map(([a, b], i) => (b === a + 1 && /^[Nn]?''$/.test(this.t[a].text) ? "''" : texts[i]));
      return `ORA_CONCAT(${kept.join(", ")})`;
    }
    if (name === "GREATEST" || name === "LEAST") {
      if (n === 1) return `(${texts[0]})`;
      return `${name === "GREATEST" ? "MAX" : "MIN"}(${texts.join(", ")})`;
    }
    const { target, min, max, defaults = [], nls } = FUNCTIONS[name];
    if (n > 1 && GIVEN_ARGS[name] < n) texts[GIVEN_ARGS[name]] = this.given(args[GIVEN_ARGS[name]], texts[GIVEN_ARGS[name]]);
    if (n === 3 && nls) return `${nls}(${texts.join(", ")})`;
    if (n < min || n > max) return null;
    return `${target}(${texts.concat(defaults.slice(n - min)).join(", ")})`;
  }

  // Argument facultatif écrit par l'étudiant : NULL y rend NULL sous Oracle, alors que le NULL
  // ajouté pour un argument omis veut dire « valeur par défaut » : ORA_GIVEN les distingue.
  given([a, b], text) {
    const alone = b === a + 1 ? this.t[a] : null;
    if (alone?.kind === "num") return text;
    if (alone?.kind === "str") return /^[Nn]?''$/.test(alone.text) ? "''" : text;
    return `ORA_GIVEN(${text})`;
  }

  // TRIM([LEADING|TRAILING|BOTH] [c] FROM s) et TRIM(s) → ORA_TRIM(mode, c, s) : SQLite ne
  // connaît pas la première forme ; Oracle rend NULL une chaîne vidée et n'admet qu'un
  // caractère (ORA-30001). Une forme invalide (TRIM(FROM s), TRIM(s, c)…) reste à SQLite.
  trim(k, m) {
    let i = k + 1;
    const mode = this.isWord(i, "LEADING", "TRAILING", "BOTH") ? this.t[i++].upper : null;
    let from = null, depth = 0;
    for (let x = i; x < m && from === null; x++) {
      depth += (this.isOp(x, "(") ? 1 : 0) - (this.isOp(x, ")") ? 1 : 0);
      if (depth === 0 && this.isWord(x, "FROM")) from = x;
    }
    if (from === null) {
      if (mode || i === m || this.splitTop(i, m).length !== 1) return null;
      return `ORA_TRIM('BOTH', ' ', ${this.transform(i, m)})`;
    }
    if (from + 1 >= m || (!mode && from === i) || this.splitTop(from + 1, m).length !== 1) return null;
    const set = from === i ? "' '" : this.transform(i, from);
    return `ORA_TRIM('${mode ?? "BOTH"}', ${set}, ${this.transform(from + 1, m)})`;
  }

  // CAST(expr AS type) avec sémantique Oracle (NUMBER(p,s) arrondit, etc.).
  cast(k, m) {
    let depth = 0, asIdx = null;
    for (let x = k + 1; x < m; x++) {
      depth += (this.isOp(x, "(") ? 1 : 0) - (this.isOp(x, ")") ? 1 : 0);
      if (depth === 0 && this.isWord(x, "AS")) asIdx = x;
    }
    if (asIdx === null || asIdx === k + 1 || asIdx + 1 >= m || this.t[asIdx + 1].kind !== "id") return null;
    const expr = this.transform(k + 1, asIdx), tname = this.t[asIdx + 1].upper;
    if (this.isWord(k + 1, "ORA_MUL", "ORA_SNAP")) return numeric(expr);   // SQL déjà traduit
    let params = [];
    if (this.isOp(asIdx + 2, "(")) {
      const g = this.matchParen(asIdx + 2, m);
      if (g !== null) {
        for (let x = asIdx + 3; x < g; x++) if (this.t[x].kind === "num") params.push(this.t[x].text);
      }
    }
    if (NUMBER_TYPES.includes(tname)) {
      if (params.length) return `ORA_ROUND(${expr}, ${params.length > 1 ? params[1] : "0"})`;
      return `ORA_TO_NUMBER(${expr})`;
    }
    if (["INTEGER", "INT", "SMALLINT"].includes(tname)) return `ORA_ROUND(${expr}, 0)`;
    if (FLOAT_TYPES.includes(tname)) return `ORA_TO_NUMBER(${expr})`;
    // Texte : coupé à la taille du type, en octets, ou en caractères (n CHAR, types nationaux).
    // unit : 1 pour des caractères, plus 2 pour un type complété par des blancs.
    const unit = (tname.startsWith("N") || (this.isOp(asIdx + 2, "(") && this.isWord(asIdx + 4, "CHAR")) ? 1 : 0) +
      (tname.endsWith("CHAR") && tname !== "VARCHAR" ? 2 : 0);
    const cut = (size) => `ORA_CAST_TEXT(${expr}, ${size}, ${unit})`;
    if (["VARCHAR2", "VARCHAR", "NVARCHAR2"].includes(tname)) {
      return params.length ? cut(params[0]) : `ORA_TO_CHAR(${expr}, NULL)`;
    }
    if (["CHAR", "NCHAR"].includes(tname)) {
      const size = params.length ? params[0] : "1";
      return `ORA_RPAD(${cut(size)}, ${size}, ' ')`;
    }
    // TIMESTAMP : rangé comme une DATE, sans fraction de seconde ni fuseau.
    if (["DATE", "TIMESTAMP"].includes(tname)) return `ORA_CAST_DATE(${expr})`;
    return null;
  }

  // Analyse d'expression arithmétique
  atom(k, j) {
    if (k >= j) return null;
    const { kind, text, upper: up } = this.t[k];
    let nxt, out, callable = false;
    if (this.isOp(k, "(")) {
      const m = this.matchParen(k, j);
      if (m === null) return null;
      nxt = m + 1; out = this.group(k, m);
    } else if (kind === "num") {
      nxt = k + 1; out = text;
    } else if (kind === "str") {
      nxt = k + 1; out = this.string(k);
    } else if (kind === "qid") {
      nxt = k + 1; out = bracket(text); callable = true;
    } else if (kind === "id") {
      if (up === "CASE") {
        const m = this.matchCase(k, j);
        if (m === null) return null;
        nxt = m + 1; out = this.group(k, m);
      } else if (up === "TIMESTAMP" && k + 1 < j && this.t[k + 1].kind === "str" && timestampLiteral(this.t[k + 1].text) !== null) {
        // Littéral TIMESTAMP '…' : texte ISO, minuit réduit à la date (forme des DATE stockées).
        nxt = k + 2; out = `(${timestampLiteral(this.t[k + 1].text)})`;
      } else if (up === "INTERVAL" && k + 1 < j && this.t[k + 1].kind === "str" && this.interval(k, j) !== null) {
        ({ nxt, out } = this.interval(k, j));
      } else if (KEYWORDS.has(up)) {
        return null;
      } else if (up === "DATE" && k + 1 < j && this.t[k + 1].kind === "str") {
        // Littéral DATE '…' entre parenthèses : rewriteDateOperands ne le prend pas pour un texte.
        nxt = k + 2; out = `(${this.string(k + 1)})`;
      } else if (CLOCK.includes(up) && !this.isOp(k + 1, "(", ".")) {
        nxt = k + 1; out = "ORA_SYSDATE()";
      } else {
        nxt = k + 1; out = text; callable = true;
        const special = FUNCTIONS[up]?.target || ["DECODE", "CONCAT", "ORA_CONCAT", "GREATEST", "LEAST", "EXTRACT", "CAST", "TRIM"].includes(up);
        if (special && this.isOp(k + 1, "(") && !(k > 0 && this.isOp(k - 1, ".")) &&
            (up !== "TRIM" || (this.trimCall(k) && !this.inCreateIndex(k)))) {
          const m = this.matchParen(k + 1, j);
          const translated = m !== null ? this.call(up, k + 1, m) : null;
          if (translated !== null) {
            nxt = m + 1; out = translated; callable = false;
          }
        }
      }
    } else {
      return null;
    }
    while (nxt < j) {
      if (this.isOp(nxt, ".") && nxt + 1 < j &&
          (this.t[nxt + 1].kind === "id" || this.t[nxt + 1].kind === "qid" || this.isOp(nxt + 1, "*"))) {
        out += this.gap(nxt - 1, nxt) + "." + this.gap(nxt, nxt + 1) + this.t[nxt + 1].text;
        nxt += 2;
      } else if (callable && this.isOp(nxt, "(")) {
        const m = this.matchParen(nxt, j);
        if (m === null) break;
        out += this.gap(nxt - 1, nxt) + this.group(nxt, m);
        nxt = m + 1; callable = false;
        // Fonction de fenêtrage / agrégat filtré : OVER (…), OVER nom, FILTER (…)
        while (this.isWord(nxt, "OVER", "FILTER") && nxt + 1 < j) {
          if (this.isOp(nxt + 1, "(")) {
            const m2 = this.matchParen(nxt + 1, j);
            if (m2 === null) break;
            out += this.gap(nxt - 1, nxt) + this.t[nxt].text + this.gap(nxt, nxt + 1) + this.group(nxt + 1, m2);
            nxt = m2 + 1;
          } else if (this.t[nxt + 1].kind === "id" && this.isWord(nxt, "OVER")) {
            out += this.gap(nxt - 1, nxt) + this.t[nxt].text + this.gap(nxt, nxt + 1) + this.t[nxt + 1].text;
            nxt += 2;
          } else {
            break;
          }
        }
        if (kind === "id" && nxt > k + 1 && FLOATING.includes(up) && !this.isOp(k - 1, ".") &&
            !(this.isOp(k - 1, "(") && this.isWord(k - 2, "ORA_SNAP"))) out = numeric(`ORA_SNAP(${out})`);
      } else {
        break;
      }
    }
    return [nxt, out];
  }

  unary(k, j) {
    const start = k;
    while (this.isOp(k, "+", "-")) k++;
    const res = this.atom(k, j);
    if (res === null) return null;
    let [nxt, out] = res;
    if (k > start) out = this.src.slice(this.t[start].start, this.t[k].start) + out;
    return [nxt, out];
  }

  expression(k, j) {
    const first = this.unary(k, j);
    if (first === null) return null;
    let [nxt, text] = first;
    // '' opérande de || reste '' (ORA_CONCAT rend NULL pour un résultat vide) : Oracle garde CHAR à
    // c || '' (comparaison complétée par des blancs), pas à c || NULL (rewriteBlankPadded).
    const empty = (a, b) => b === a + 1 && /^[Nn]?''$/.test(this.t[a].text);
    let items = [text], ops = [], raw = [empty(k, nxt) ? "''" : null];
    while (nxt < j && this.isOp(nxt, "||", "*", "/", "%", "+", "-")) {
      const right = this.unary(nxt + 1, j);
      if (right === null) break;
      ops.push([this.t[nxt].text, this.gap(nxt - 1, nxt), this.gap(nxt, nxt + 1)]);
      items.push(right[1]);
      raw.push(empty(nxt + 1, right[0]) ? "''" : null);
      nxt = right[0];
    }
    // Opérandes '' gardés pour || seulement (ailleurs, '' vaut NULL).
    items = items.map((x, i) => (raw[i] && (ops[i - 1]?.[0] === "||" || ops[i]?.[0] === "||") ? raw[i] : x));
    for (const level of LEVELS) {
      const merged = [items[0]], kept = [];
      ops.forEach(([op, g1, g2], i) => {
        const item = items[i + 1];
        if (level.includes(op)) {
          const left = merged[merged.length - 1];
          const call = op in WRAP ? `${WRAP[op]}(${left}, ${item})` : `${left}${g1}${op}${g2}${item}`;
          // 2 * INTERVAL '1' MONTH reste un intervalle, pas un nombre.
          const interval = [left, item].some((x) => x.startsWith("ORA_YM") || x.startsWith("ORA_MUL("));
          merged[merged.length - 1] = op === "*" && !interval ? numeric(call) : call;
        } else {
          kept.push([op, g1, g2]);
          merged.push(item);
        }
      });
      items = merged; ops = kept;
    }
    return [nxt, items[0]];
  }

  // Clauses
  orderBy(k, j) {
    let end = k + 2, depth = 0;
    while (end < j) {
      if (this.isOp(end, "(")) depth++;
      else if (this.isOp(end, ")")) {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && (this.isOp(end, ";") || this.isWord(end,
          "LIMIT", "OFFSET", "FETCH", "UNION", "EXCEPT", "INTERSECT", "MINUS", "ROWS", "RANGE", "GROUPS"))) {
        break;
      }
      end++;
    }
    if (end === k + 2) return null;
    let out = this.t[k].text + this.gap(k, k + 1) + this.t[k + 1].text + this.gap(k + 1, k + 2);
    const parts = this.splitTop(k + 2, end);
    for (let idx = 0; idx < parts.length; idx++) {
      const [a, b] = parts[idx];
      if (a === b) return null;
      let text = this.transform(a, b);
      let d = 0, hasNulls = false;
      for (let m = a; m < b; m++) {
        d += (this.isOp(m, "(") ? 1 : 0) - (this.isOp(m, ")") ? 1 : 0);
        hasNulls = hasNulls || (d === 0 && this.isWord(m, "NULLS"));
      }
      if (!hasNulls) text += this.isWord(b - 1, "DESC") ? " NULLS FIRST" : " NULLS LAST";
      out += text;
      if (idx < parts.length - 1) out += this.gap(b - 1, b) + "," + this.gap(b, parts[idx + 1][0]);
    }
    return [end, out];
  }

  fetch(k, j) {
    if (!(this.isWord(k, "FETCH") && this.isWord(k + 1, "FIRST", "NEXT"))) return null;
    let p = k + 2, count;
    if (this.isWord(p, "ROW", "ROWS")) {
      count = "1"; p += 1;
    } else {
      const res = this.expression(p, j);
      if (res === null || !this.isWord(res[0], "ROW", "ROWS")) return null;
      count = res[1]; p = res[0] + 1;
    }
    if (!this.isWord(p, "ONLY")) return null;
    return [p + 1, count];
  }

  // Conversion qu'Oracle impose à l'autre opérande d'une comparaison avec [k, nxt) : date
  // (TO_DATE(…), SYSDATE, DATE '…') ou nombre littéral ; null pour toute autre expression.
  conversion(k, nxt) {
    if (this.isWord(k, ...CLOCK)) return nxt === k + 1 ? "ORA_AS_DATE" : null;
    if (this.isWord(k, "DATE")) return nxt === k + 2 && this.t[k + 1].kind === "str" ? "ORA_AS_DATE" : null;
    if (this.isWord(k, "TO_DATE")) {
      return this.isOp(k + 1, "(") && this.matchParen(k + 1, nxt) === nxt - 1 ? "ORA_AS_DATE" : null;
    }
    const n = this.isOp(k, "+", "-") ? k + 1 : k;
    return nxt === n + 1 && this.t[n].kind === "num" ? "ORA_AS_NUM" : null;
  }

  // Conversion imposée à [k, nxt) par l'opérande situé à sa droite (comparaison ou BETWEEN).
  conversionFromRight(k, nxt, j) {
    let m = nxt;
    if (!this.isOp(m, ...COMPARISONS)) {
      if (this.isWord(m, "NOT")) m++;
      if (!this.isWord(m, "BETWEEN")) return null;
    }
    m++;
    if (m >= j || !(this.t[m].kind === "num" || this.isOp(m, "+", "-") ||
        this.isWord(m, "TO_DATE", "SYSDATE", "DATE"))) return null;
    const right = this.expression(m, j);
    return right === null ? null : this.conversion(m, right[0]);
  }

  // Texte littéral en k qui ressemble à une heure ('18', '18:00', '18h30') et comparé à une
  // expression : texte traduit de celle-ci, sinon null.
  hourOperand(k, j, prevText) {
    if (this.t[k].kind !== "str" || !HOUR_LITERAL.test(this.t[k].text)) return null;
    if (prevText !== null && (this.isOp(k - 1, ...COMPARISONS) || this.isWord(k - 1, "BETWEEN"))) return prevText;
    if (!this.isOp(k + 1, ...COMPARISONS) || k + 2 >= j) return null;
    const right = this.expression(k + 2, j);
    return right === null ? null : right[1];
  }

  // « x [NOT] LIKE … » et « x [NOT] IN ('18:00', …) » : x, s'il est une date, est converti en
  // texte (LIKE) ou refusé (IN). Renvoie la traduction de x, ou null si rien n'est à changer.
  textOperand(k, nxt, text) {
    if (this.isWord(k, "ORA_DATE_TEXT", "ORA_NOT_DATE")) return null;
    const m = this.isWord(nxt, "NOT") ? nxt + 1 : nxt;
    if (this.isWord(m, "LIKE")) return `ORA_DATE_TEXT(${text})`;
    if (!this.isWord(m, "IN") || !this.isOp(m + 1, "(")) return null;
    const close = this.matchParen(m + 1, this.t.length);
    if (close === null) return null;
    // Que des heures avec séparateur : un texte numérique ('18') doit garder la conversion de SQLite.
    const items = this.splitTop(m + 2, close);
    const hours = items.every(([a, b]) => b === a + 1 && this.t[a].kind === "str" &&
      HOUR_LITERAL.test(this.t[a].text) && /[:hH]/.test(this.t[a].text));
    return hours ? `ORA_NOT_DATE(${text}, ${this.t[m + 2].text})` : null;
  }

  transform(i, j) {
    const out = [];
    let k = i;
    let prev = null;        // début de l'expression précédente
    let prevText = null;    // et sa traduction
    let assigning = false;  // dans UPDATE … SET : « = » affecte, il ne compare pas
    while (k < j) {
      if (k > i) out.push(this.gap(k - 1, k));
      if (this.isWord(k, "ORDER") && this.isWord(k + 1, "BY")) {
        const res = this.orderBy(k, j);
        if (res !== null) {
          out.push(res[1]);
          k = res[0];
          continue;
        }
      }
      if (this.isWord(k, "OFFSET")) {
        const res = this.expression(k + 1, j);
        if (res !== null && this.isWord(res[0], "ROW", "ROWS")) {
          const fetched = this.fetch(res[0] + 1, j);
          if (fetched !== null) {
            out.push(`LIMIT ${fetched[1]} OFFSET ${res[1]}`);
            k = fetched[0];
          } else {
            out.push(`LIMIT -1 OFFSET ${res[1]}`);
            k = res[0] + 1;
          }
          continue;
        }
      }
      const fetched = this.fetch(k, j);
      if (fetched !== null) {
        out.push(`LIMIT ${fetched[1]}`);
        k = fetched[0];
        continue;
      }
      const res = this.expression(k, j);
      // ROWS 2 * 1 PRECEDING : SQLite refuse un appel de fonction, la constante reste telle quelle.
      if (res !== null && this.isWord(res[0], "PRECEDING", "FOLLOWING") &&
          this.t.slice(k, res[0]).every(({ kind }) => kind === "num" || kind === "op")) {
        res[1] = this.src.slice(this.t[k].start, this.t[res[0] - 1].end);
      }
      if (res === null) {
        if (this.isWord(k, "SET")) assigning = true;
        else if (this.isWord(k, "WHERE") || this.isOp(k, ";")) assigning = false;
        out.push(this.isWord(k, "MINUS") ? "EXCEPT" : this.t[k].text);
        k++;
      } else {
        let convert = null;
        if (!assigning && this.conversion(k, res[0]) === null && !this.isWord(k, "ORA_AS_NUM", "ORA_AS_DATE")) {
          convert = this.conversionFromRight(k, res[0], j);
          if (convert === null && prev !== null && this.isOp(k - 1, ...COMPARISONS)) convert = this.conversion(prev, k - 1);
        }
        const other = !assigning && res[0] === k + 1 ? this.hourOperand(k, j, prevText) : null;
        if (other !== null) out.push(`ORA_HOUR_TEXT(${res[1]}, ${other})`);
        else out.push(convert ? `${convert}(${res[1]})` : this.textOperand(k, res[0], res[1]) ?? res[1]);
        prevText = res[1];
        prev = k;
        k = res[0];
      }
    }
    return out.join("");
  }

  run() {
    if (this.t.length === 0) return this.src;
    const body = this.transform(0, this.t.length);
    return this.src.slice(0, this.t[0].start) + body + this.src.slice(this.t[this.t.length - 1].end);
  }
}

// ── Contrôles stricts : ce qu'Oracle refuse et que SQLite accepterait ─────────

const CONSTANTS = new Set(`
  NULL TRUE FALSE SYSDATE SYSTIMESTAMP CURRENT_DATE CURRENT_TIMESTAMP USER LEVEL ROWNUM
  LEADING TRAILING BOTH INTERVAL LOCALTIMESTAMP DBTIMEZONE SESSIONTIMEZONE
`.split(/\s+/).filter(Boolean));
// Pseudo-colonnes : jamais une colonne inconnue (unknownColumn).
const PSEUDO_COLUMNS = new Set([...CONSTANTS, "ROWID", "UID", "CONNECT_BY_ISLEAF", "CONNECT_BY_ISCYCLE", "ORA_ROWSCN"]);
// Opérateurs et pseudo-colonnes propres aux requêtes hiérarchiques, avec LEVEL (isLevel).
// Fonctions dont un argument facultatif écrit NULL rend NULL : sa place (voir given).
const GIVEN_ARGS = { SUBSTR: 2, ROUND: 1, TRUNC: 1, TO_CHAR: 1, TO_DATE: 1 };
const HIER_OPS = ["PRIOR", "CONNECT_BY_ROOT", "CONNECT_BY_ISLEAF", "CONNECT_BY_ISCYCLE", "SYS_CONNECT_BY_PATH"];
// Date et heure courantes : toutes l'heure locale à la seconde (SYSTIMESTAMP sans fraction ni fuseau).
// Deux colonnes peuvent-elles venir de la même relation (null : relation inconnue) ?
const sameRelation = (a, b) => a === null || a === undefined || b === null || b === undefined || a === b;
const CLOCK = ["SYSDATE", "SYSTIMESTAMP", "CURRENT_DATE", "CURRENT_TIMESTAMP", "LOCALTIMESTAMP"];
const ORA_00979 = (name, where) => `ORA-00979: "${name}": must appear in the GROUP BY clause or be used in an ` +
  `aggregate function - ${where}`;

class Checker extends Rewriter {
  text(a, b) {
    return b > a ? this.src.slice(this.t[a].start, this.t[b - 1].end) : "";
  }

  // Texte de [a, b) où f(m, b) remplace les jetons qu'il reconnaît : [suivant, texte], ou null.
  replace(a, b, f) {
    let out = "";
    for (let m = a; m < b;) {
      if (m > a) out += this.gap(m - 1, m);
      const r = f(m, b);
      if (r) [m, out] = [r[0], out + r[1]];
      else out += this.t[m++].text;
    }
    return out;
  }

  // Appels d'agrégat de [a, b), hors sous-requêtes et hors fonctions de fenêtrage (dont les
  // arguments sont lus) : [{ k, close, inner }], inner = ceux de leurs arguments.
  aggregateCalls(a, b) {
    const out = [];
    for (let m = a; m < b; m++) {
      if (this.isOp(m, "(") && this.isSubquery(m)) {
        m = this.matchParen(m, b) ?? b;
        continue;
      }
      if (this.t[m].kind !== "id" || !AGGREGATES.has(this.t[m].upper) || !this.isOp(m + 1, "(")) continue;
      const close = this.matchParen(m + 1, b);
      if (close === null) break;
      if (this.isWord(close + 1, "OVER")) continue;
      out.push({ k: m, close, inner: this.aggregateCalls(m + 2, close) });
      m = close;
    }
    return out;
  }

  // Le bloc SELECT agrège-t-il des agrégats (MAX(COUNT(*))) dans sa liste ou son ORDER BY ?
  // Dans ORDER BY, Oracle 23ai en fait aussi une requête d'une ligne (COUNT(*) y compte les groupes).
  nestedAggregates(sel) {
    const order = "ORDER" in sel.clauses && !this.isWord(sel.clauses.ORDER + 1, "SIBLINGS") ? [sel.region("ORDER", 2)] : [];
    return [...sel.items, ...order].some(([s, e]) => this.aggregateCalls(s, e).some((c) => c.inner.length > 0));
  }

  // bare : sans les qualificatifs de table (e.chef + 1 et chef + 1 ont alors le même texte).
  norm(a, b, bare = false) {
    let s = "";
    for (let m = a; m < b; m++) {
      if (bare && m + 2 < b && ["id", "qid"].includes(this.t[m].kind) && this.isOp(m + 1, ".")) { m++; continue; }
      s += this.t[m].kind === "str" ? this.t[m].text : this.t[m].upper;
    }
    return s;
  }

  // Pseudo-colonne LEVEL (ni appel de fonction, ni nom qualifié).
  isLevel(m) {
    return this.isWord(m, "LEVEL") && !this.isOp(m + 1, "(") && !(m > 0 && this.isOp(m - 1, "."));
  }

  // Requête hiérarchique incomplète : LEVEL, PRIOR, CONNECT_BY_… ou START WITH dans un bloc
  // SELECT sans CONNECT BY (ORA-01788) ; PRIOR dans START WITH (ORA-00976) ;
  // CONNECT_BY_ISCYCLE sans NOCYCLE (ORA-30930).
  hierarchyClauses() {
    const reading = this.reading();
    for (const sel of reading.selects) {
      const order = this.hierarchyOrder(sel);
      if (order) return order;
      const connect = "CONNECT" in sel.clauses, start = sel.region("START", 2);
      for (let m = sel.k + 1; m < sel.end; m++) {
        if (reading.selectOf(m) !== sel) continue;
        const word = this.isLevel(m) || this.isWord(m, ...HIER_OPS) ? this.t[m].upper : null;
        if (connect) {
          if (word === "PRIOR" && start && start[0] <= m && m < start[1]) {
            return "ORA-00976: Specified pseudocolumn or operator not allowed here. - PRIOR désigne la " +
              "ligne parent : il s'emploie dans CONNECT BY (ou la liste du SELECT), pas dans START WITH, " +
              "qui choisit les racines.";
          }
          if (word === "CONNECT_BY_ISCYCLE" && !this.isWord(sel.connects.at(-1) + 2, "NOCYCLE")) {
            return "ORA-30930: NOCYCLE keyword is required with CONNECT_BY_ISCYCLE pseudocolumn. - écrivez " +
              "CONNECT BY NOCYCLE … : sans NOCYCLE, une boucle arrête la requête (ORA-01436).";
          }
        } else if (word || (this.isWord(m, "START") && this.isWord(m + 1, "WITH"))) {
          return "ORA-01788: CONNECT BY clause required in this query block - " + (word
            ? `${word} n'existe que dans une requête hiérarchique : ajoutez CONNECT BY à ce bloc SELECT.`
            : "START WITH choisit les racines d'une requête hiérarchique : ajoutez CONNECT BY PRIOR … = …, " +
              "qui relie chaque ligne à son parent.");
        }
      }
    }
    return null;
  }

  // Place de la clause hiérarchique (messages d'Oracle 23ai) : après WHERE, avant ORDER BY et
  // FETCH ; GROUP BY et HAVING peuvent la précéder ou la suivre. START WITH … WHERE … CONNECT BY
  // est lu comme un START WITH seul (ORA-01788). Un WHERE qui suit START WITH et CONNECT BY est
  // cité après le premier mot de ce qui suit le FROM (« '...START' »), sinon comme d'ordinaire.
  hierarchyOrder(sel) {
    const c = { ...sel.clauses };
    if (!("CONNECT" in c) || !this.isWord(c.CONNECT + 1, "BY")) return null;
    // Clauses répétées au premier niveau du bloc (la Lecture ne garde que la première) : un
    // second START WITH est refusé (ORA-01787) ; le dernier WHERE est celui que juge l'ordre.
    const reading = this.reading();
    const own = (word) => {
      const at = [];
      for (let m = sel.k + 1; m < sel.end; m++) if (this.isWord(m, word) && reading.selectOf(m) === sel) at.push(m);
      return at;
    };
    if (own("START").filter((m) => this.isWord(m + 1, "WITH")).length > 1) {
      return "ORA-01787: only one clause allowed per query block - START WITH figure deux fois : " +
        "réunissez les conditions des racines dans un seul START WITH (… OR …).";
    }
    if (sel.connects.length > 1 && sel.connects.some((p) => sel.regionAt(p, 2)[0] >= sel.regionAt(p, 2)[1])) {
      return "ORA-00936: missing expression - CONNECT BY doit être suivi de la condition qui relie une ligne à son parent.";
    }
    if ("WHERE" in c) c.WHERE = own("WHERE").at(-1);
    const hint = " - ordre des clauses d'une requête hiérarchique : SELECT … FROM … WHERE … " +
      "START WITH … CONNECT BY … GROUP BY … HAVING … ORDER BY …";
    const first = Math.min(c.CONNECT, c.START ?? Infinity), last = Math.max(sel.connects.at(-1), c.START ?? -1);
    if (c.WHERE > first) {
      if ("START" in c && c.START < c.WHERE && c.WHERE < c.CONNECT) {
        return "ORA-01788: CONNECT BY clause required in this query block - WHERE sépare START WITH de " +
          "CONNECT BY : placez-le avant START WITH (SELECT … FROM … WHERE … START WITH … CONNECT BY …).";
      }
      if (c.WHERE > last && "START" in c) {
        const lead = Math.min(...["START", "CONNECT", "GROUP", "HAVING"].filter((x) => c[x] < c.WHERE).map((x) => c[x]));
        return "ORA-03048: SQL reserved word 'WHERE' is not syntactically valid following " +
          `'...${this.t[lead].upper}'${hint}`;
      }
      return `${this.notValid(c.WHERE)}${hint}`;
    }
    const tail = Math.min(...["ORDER", "FETCH", "OFFSET"].filter((x) => x in c).map((x) => c[x]));
    if (tail < last) return `${this.notValid([c.CONNECT, c.START].filter((p) => p > tail).sort((a, b) => a - b)[0])}${hint}`;
    return null;
  }

  isSubquery(m) {
    return this.isWord(m + 1, "SELECT", "WITH");
  }

  hasAggregate(a, b) {
    let m = a;
    while (m < b) {
      if (this.isOp(m, "(")) {
        const g = this.matchParen(m, b);
        if (g === null) return false;
        if (!this.isSubquery(m) && this.hasAggregate(m + 1, g)) return true;
        m = g + 1;
        continue;
      }
      if (this.t[m].kind === "id" && AGGREGATES.has(this.t[m].upper) && this.isOp(m + 1, "(")) {
        const g = this.matchParen(m + 1, b);
        if (g !== null && !this.isWord(g + 1, "OVER")) return true;
      }
      m++;
    }
    return false;
  }

  // Nom en m qui n'est pas une référence de colonne : mot-clé, constante, CASE, type après AS
  // (CAST), DATE '…', champ d'EXTRACT, unité d'INTERVAL '…' DAY. Rend le jeton suivant, ou null.
  notColumn(m, b) {
    const { kind, upper: up } = this.t[m];
    if (up === "NULLS" && this.isWord(m + 1, "FIRST", "LAST")) return m + 2;
    if ((kind === "id" && (KEYWORDS.has(up) || CONSTANTS.has(up) || up === "CASE")) || this.isWord(m - 1, "AS")) return m + 1;
    if (["DATE", "TIMESTAMP"].includes(up) && m + 1 < b && this.t[m + 1].kind === "str") return m + 2;
    if (EXTRACT_FIELDS.includes(up) && this.isWord(m + 1, "FROM")) return m + 1;
    if (TIME_UNITS.has(up) && m > 0 && (this.t[m - 1].kind === "str" || this.isWord(m - 1, "TO"))) return m + 1;
    return null;
  }

  // Première colonne de [a, b) hors agrégat et hors GROUP BY, ou null.
  uncovered(a, b, keys, columns) {
    let m = a;
    while (m < b) {
      const part = this.groupedPart(a, m, b, keys);
      if (part !== null) { m = part; continue; }
      const { kind, upper: up } = this.t[m];
      if (this.isOp(m, "(")) {
        const g = this.matchParen(m, b);
        if (g === null) return null;
        if (!this.isSubquery(m) && !this.isKey(keys, m, g + 1)) {
          const found = this.uncovered(m + 1, g, keys, columns);
          if (found) return found;
        }
        m = g + 1;
        continue;
      }
      if (kind === "id" && this.isOp(m + 1, "(") && !KEYWORDS.has(up)) {
        const g = this.matchParen(m + 1, b);
        if (g === null) return null;
        let nxt = g + 1;
        if (this.isWord(nxt, "OVER") && this.isOp(nxt + 1, "(")) {
          // Fonction de fenêtrage : calculée sur les groupes, arguments et fenêtre compris.
          const window = this.matchParen(nxt + 1, b);
          const found = this.uncovered(m + 2, g, keys, columns) ??
            (window !== null ? this.uncovered(nxt + 2, this.frameStart(nxt + 2, window), keys, columns) : null);
          if (found) return found;
          m = (window !== null ? window : g) + 1;
          continue;
        }
        if (!AGGREGATES.has(up) && !this.isKey(keys, m, g + 1)) {
          const found = this.uncovered(m + 2, g, keys, columns);
          if (found) return found;
        }
        m = nxt;
        continue;
      }
      if (kind === "id" || kind === "qid") {
        const skip = this.notColumn(m, b);
        if (skip !== null) {
          m = skip;
          continue;
        }
        let qual = null, name = up, end = m + 1;
        if (this.isOp(m + 1, ".") && m + 2 < b) {
          if (this.isOp(m + 2, "*")) {
            m += 3;
            continue;
          }
          qual = up; name = this.t[m + 2].upper; end = m + 3;
        }
        if (name.startsWith('"')) name = name.slice(1, -1);
        const rel = this.relationOf(keys.scope, qual, name);
        const covered = this.isKey(keys, m, end) || columns.some(([, n, from]) => (n === name && sameRelation(from, rel)) ||
          this.equated(keys.scope, rel, name, from, n));
        if (!covered) return name;
        m = end;
        continue;
      }
      m++;
    }
    return null;
  }

  // Début de la clause ROWS / RANGE / GROUPS d'une fenêtre [a, b[ (b s'il n'y en a pas).
  frameStart(a, b) {
    for (let m = a; m < b; m++) {
      if (this.isOp(m, "(")) m = this.matchParen(m, b) ?? b;
      else if (this.isWord(m, "ROWS", "RANGE", "GROUPS") && this.isWord(m + 1, "BETWEEN", "UNBOUNDED", "CURRENT")) return m;
    }
    return b;
  }

  // FROM de la requête sel, pour savoir de quelle relation vient une colonne : { sel, merged (USING
  // ou NATURAL : colonne commune sans relation propre), equal }. equal : égalités « clé étrangère =
  // clé » du WHERE d'une jointure par virgule, quand la requête ne lit que la clé de la table
  // parente. Oracle élimine alors cette table, et l'une vaut l'autre dans le GROUP BY ; jamais avec
  // JOIN … ON, ni sans clé étrangère, ni si une autre colonne de la table parente est lue.
  groupScope(sel) {
    const scope = { sel, merged: false, equal: [] };
    const frm = sel.region("FROM"), where = sel.region("WHERE");
    let joined = false;
    for (let m = frm ? frm[0] : 0; frm && m < frm[1]; m++) {
      if (this.isWord(m, "USING", "NATURAL")) scope.merged = true;
      if (this.isWord(m, "JOIN")) joined = true;
    }
    const column = (m) => ["id", "qid"].includes(this.t[m]?.kind);
    const bare = (m) => this.t[m].text.replace(/^"|"$/g, "").toUpperCase();
    for (let m = where ? where[0] : 0; where && !joined && m < where[1]; m++) {
      if (!this.isOp(m, "=") || !column(m - 1) || !column(m + 1) || this.isOp(m + 2, "(")) continue;
      const left = this.isOp(m - 2, ".") ? [bare(m - 3), bare(m - 1)] : [null, bare(m - 1)];
      const right = this.isOp(m + 2, ".") ? [bare(m + 1), bare(m + 3)] : [null, bare(m + 1)];
      const a = this.relationOf(scope, ...left), b = this.relationOf(scope, ...right);
      if (a === null || b === null || a === b) continue;
      if (this.parentKey(scope, b, right[1], a, left[1]) || this.parentKey(scope, a, left[1], b, right[1])) {
        scope.equal.push([a, left[1], b, right[1]]);
      }
    }
    return scope;
  }

  // La colonne x de la relation child référence-t-elle la clé y de la relation parent, dont la
  // requête ne lit aucune autre colonne ?
  parentKey(scope, child, x, parent, y) {
    const { sel } = scope;
    const bare = (m) => this.t[m].text.replace(/^"|"$/g, "").toUpperCase();
    const table = (i) => (sel.from[i].table !== null ? bare(sel.from[i].table) : null);
    const foreign = this.schema?.()[FOREIGN]?.();
    if (!foreign) return true;   // clés inconnues : dans le doute, pas de refus
    if (!foreign.some((f) => f.table === table(child) && f.column === x &&
        f.parent === table(parent) && (f.key === null || f.key === y))) return false;
    const [from, to] = sel.region("FROM");
    for (let m = sel.k + 1; m < sel.end; m++) {
      if (m >= from && m < to) continue;
      if (!["id", "qid"].includes(this.t[m].kind) || this.isOp(m - 1, ".") || this.isWord(m - 1, "AS")) continue;
      const qual = this.isOp(m + 1, ".") ? bare(m) : null;
      const name = qual !== null ? (this.isOp(m + 2, "*") ? "*" : bare(m + 2)) : bare(m);
      if (name !== y && this.relationOf(scope, qual, name) === parent) return false;
    }
    return true;
  }

  // Rang dans le FROM de la relation de la colonne q.name (q null : sans qualificatif), null si
  // ce n'est pas sûr (table dérivée, WITH, table absente du schéma, USING, NATURAL).
  relationOf(scope, q, name) {
    if (!scope) return null;
    const bare = (k) => this.t[k].text.replace(/^"|"$/g, "").toUpperCase();
    const from = scope.sel.from;
    if (q !== null) {
      const i = from.findIndex((rel) => (rel.alias !== null ? bare(rel.alias) : rel.table !== null ? bare(rel.table) : null) === q.replace(/^"|"$/g, ""));
      return i < 0 ? null : i;
    }
    if (scope.merged || !this.schema) return null;
    scope.columns ??= (() => {
      const schema = new Map(Object.entries(this.schema() ?? {}).map(([n, cols]) => [n.toUpperCase(), new Set(cols.map((c) => c.toUpperCase()))]));
      const ctes = new Set(this.reading().ctes.map((c) => bare(c.name)));
      return from.map((rel) => (rel.table !== null && rel.schema === null && !ctes.has(bare(rel.table)) ? schema.get(bare(rel.table)) ?? null : null));
    })();
    if (scope.columns.some((c) => c === null)) return null;
    const hits = scope.columns.flatMap((c, i) => (c.has(name) ? [i] : []));
    return hits.length === 1 ? hits[0] : null;
  }

  equated(scope, a, x, b, y) {
    return a !== null && b !== null && b !== undefined && !!scope?.equal.some(([i, c, j, d]) =>
      (i === a && c === x && j === b && d === y) || (i === b && c === y && j === a && d === x));
  }

  // Relations des noms de colonnes de [a, b[, dans l'ordre du texte.
  originsOf(scope, a, b) {
    const out = [];
    for (let m = a; m < b; m++) {
      if (!["id", "qid"].includes(this.t[m].kind)) continue;
      if (this.isOp(m + 1, ".") && m + 2 < b) { out.push(this.relationOf(scope, this.t[m].upper, this.t[m + 2].text.replace(/^"|"$/g, "").toUpperCase())); m += 2; continue; }
      out.push(this.relationOf(scope, null, this.t[m].text.replace(/^"|"$/g, "").toUpperCase()));
    }
    return out;
  }

  // [a, b[ est-elle une expression du GROUP BY (keys) ? Les qualificatifs peuvent manquer d'un
  // côté, pas désigner deux relations différentes (a.x + 1 et b.x + 1).
  isKey(keys, a, b) {
    const bare = this.norm(a, b, true);
    if (!keys.has(this.norm(a, b)) && !keys.has(bare)) return false;
    const origins = keys.origins?.get(bare);
    if (!origins || keys.scope.equal.length) return true;
    const mine = this.originsOf(keys.scope, a, b);
    return origins.some((list) => list.length !== mine.length || list.every((rel, i) => sameRelation(rel, mine[i])));
  }

  // Priorité de l'opérateur le moins prioritaire de [a, b[, hors parenthèses et CASE : 1 pour
  // + - ||, 2 pour * /, 3 sans opérateur à deux opérandes.
  weakest(a, b) {
    let depth = 0, low = 3;
    for (let m = a; m < b; m++) {
      if (this.isOp(m, "(") || this.isWord(m, "CASE")) depth++;
      else if (this.isOp(m, ")") || this.isWord(m, "END")) depth--;
      else if (depth === 0 && m > a && this.isOp(m, "+", "-", "||", "*", "/")) low = Math.min(low, this.isOp(m, "*", "/") ? 2 : 1);
    }
    return low;
  }

  // Fin de l'expression du GROUP BY (keys) reprise à partir de m dans [a, b[, null sans elle :
  // g + 1 est un opérande de g + 1 + COUNT(*), mais pas de 1 + g + 1, ni de g + 1 * 2 (Oracle
  // compare des sous-expressions, lues de gauche à droite avec la priorité des opérateurs).
  groupedPart(a, m, b, keys) {
    if (!keys.size) return null;
    const before = m > a && this.isOp(m - 1, "+", "-", "||", "*", "/");
    let text = "", end = null;
    for (let e = m; e < b; e++) {
      text += this.norm(e, e + 1);
      const bare = this.norm(m, e + 1, true);
      if (![...keys].some((k) => k.startsWith(text) || k.startsWith(bare) || k.startsWith(bare + "."))) {
        // « e . » : le qualificatif n'est retiré qu'une fois le nom de colonne lu.
        if (!this.isOp(e, ".") && !this.isOp(e + 1, ".")) break;
        continue;
      }
      if (e === m || !this.isKey(keys, m, e + 1) || this.isOp(e + 1, ".")) continue;
      const low = this.weakest(m, e + 1);
      if (before && (this.isOp(m - 1, "*", "/") ? low < 3 : low < 2)) continue;
      if (this.isOp(e + 1, "*", "/") && low < 2) continue;
      end = e + 1;
    }
    return end;
  }

  checkBlock(k) {
    const sel = this.selectAt(k);
    const frm = sel.region("FROM");
    if (frm) {
      let depth = 0;
      for (let m = frm[0]; m < frm[1]; m++) {
        depth += (this.isOp(m, "(") ? 1 : 0) - (this.isOp(m, ")") ? 1 : 0);
        if (depth === 0 && this.isWord(m, "AS")) {
          return `ORA-03048: SQL reserved word 'AS' is not syntactically valid following '${this.t[m - 1].text}' - ` +
            "en Oracle, un alias de table s'écrit sans AS : FROM Vol V";
        }
      }
    }
    const items = sel.items;
    const group = sel.region("GROUP", 2);
    const having = sel.region("HAVING");
    const nested = this.nestedChecks(sel, group, having);
    if (nested !== undefined) return nested;
    // GROUP BY : un agrégat, ou l'alias d'un agrégat du SELECT (Oracle 23ai lit les alias dans
    // GROUP BY) : ORA-00934.
    for (const [s, e] of group ? this.splitTop(...group) : []) {
      const alias = e - s === 1 && items.find(([, , a]) => a && a.replace(/^"|"$/g, "").toUpperCase() ===
        this.t[s].text.replace(/^"|"$/g, "").toUpperCase());
      if (this.hasAggregate(s, e) || (alias && this.hasAggregate(alias[0], alias[1]))) {
        return "ORA-00934: group function is not allowed here - GROUP BY définit les groupes avant " +
          "tout calcul : il porte sur des colonnes, pas sur COUNT, SUM… (ni sur l'alias d'un agrégat).";
      }
    }
    // Un HAVING sans GROUP BY fait de la table un seul groupe.
    const aggregated = group !== null || having !== null || items.some(([s, e]) => this.hasAggregate(s, e));
    if (!aggregated) return this.distinctOrder(sel);
    // GROUP BY 1 : Oracle regroupe par la constante, et le dit par ORA-03162 au lieu d'ORA-00979.
    const positional = group !== null && this.splitTop(...group).some(([s, e]) => e - s === 1 && this.t[s].kind === "num");
    const err = (message) => this.unknownColumn(message) ??
      (positional ? message.replace(/^ORA-00979/, "ORA-03162") : message);
    if (!group && having) {
      const name = this.uncovered(having[0], having[1], new Set(), []);
      if (name) return err(ORA_00979(name, "un HAVING sans GROUP BY fait de la table un seul groupe : " +
        "une colonne n'y est lue que dans un agrégat (ou ajoutez GROUP BY)"));
      const counted = items.some(([s, e]) => this.hasAggregate(s, e)) || this.hasAggregate(having[0], having[1]);
      if (!counted) return this.distinctOrder(sel);
      const star = items.find(([s, e]) => this.isOp(e - 1, "*"));
      if (star) {
        return "ORA-00937: not a single-group group function - avec un HAVING sans GROUP BY, le résultat " +
          "est une seule ligne : SELECT * n'y a pas de sens ; nommez des agrégats (COUNT(*), MAX(…)).";
      }
    }
    const keys = new Set(), columns = [];
    keys.scope = this.groupScope(sel);
    keys.origins = new Map();
    const origin = (text, rels) => keys.origins.set(text, [...(keys.origins.get(text) ?? []), rels]);
    if (group) {
      let exprs = [];
      for (const [s, e] of this.splitTop(group[0], group[1])) {
        if (this.isWord(s, "ROLLUP", "CUBE") && this.isOp(s + 1, "(")) {
          exprs = exprs.concat(this.splitTop(s + 2, e - 1));
        } else if (this.isWord(s, "GROUPING") && this.isWord(s + 1, "SETS")) {
          exprs = exprs.concat(this.splitTop(s + 3, e - 1).map(([x, y]) =>
            [x + (this.isOp(x, "(") ? 1 : 0), y - (this.isOp(y - 1, ")") ? 1 : 0)]));
        } else {
          exprs.push([s, e]);
        }
      }
      for (const [s, e] of exprs) {
        keys.add(this.norm(s, e)).add(this.norm(s, e, true));
        origin(this.norm(s, e, true), this.originsOf(keys.scope, s, e));
        // a + b et b + a, a * b et b * a : la même expression pour Oracle.
        const signs = [];
        for (let m = s + 1, depth = 0; m < e; m++) {
          depth += (this.isOp(m, "(") ? 1 : 0) - (this.isOp(m, ")") ? 1 : 0);
          if (depth === 0 && this.isOp(m, "+", "-", "||", "*", "/")) signs.push(m);
        }
        if (signs.length === 1 && this.isOp(signs[0], "+", "*")) {
          const swapped = this.norm(signs[0] + 1, e, true) + this.t[signs[0]].text + this.norm(s, signs[0], true);
          keys.add(swapped);
          origin(swapped, [...this.originsOf(keys.scope, signs[0] + 1, e), ...this.originsOf(keys.scope, s, signs[0])]);
        }
        if (e - s === 1 && ["id", "qid"].includes(this.t[s].kind)) {
          const name = this.t[s].upper.replace(/^"|"$/g, "");
          columns.push([null, name, this.relationOf(keys.scope, null, name)]);
        } else if (e - s === 3 && this.isOp(s + 1, ".")) {
          const qual = this.t[s].upper, name = this.t[s + 2].upper.replace(/^"|"$/g, "");
          columns.push([qual, name, this.relationOf(keys.scope, qual, name)]);
        }
      }
    }
    for (const [s, e, alias] of items) {
      if (this.isKey(keys, s, e) ||
          (alias && columns.some(([q, n]) => q === null && n === alias.replace(/^"|"$/g, "")))) continue;
      const name = this.uncovered(s, e, keys, columns);
      if (name) {
        if (group === null) {
          return err(`ORA-00937: not a single-group group function - « ${name} » n'est pas agrégé : ` +
            "ajoutez un GROUP BY sur cette colonne ou retirez-la du SELECT");
        }
        return err(ORA_00979(name, "toute colonne du SELECT hors fonction d'agrégat doit figurer dans le GROUP BY"));
      }
    }
    if (having) {
      // Oracle 23ai admet dans HAVING les alias de colonne du SELECT (« HAVING nb > 1 »).
      const aliases = items.filter(([, , a]) => a).map(([, , a]) => [null, a.replace(/^"|"$/g, "")]);
      // Une fonction analytique dans HAVING : ORA-30483, donnée à l'exécution (error-explain.js).
      const window = this.t.slice(...having).some((t, i) => this.isWord(having[0] + i, "OVER"));
      const name = window ? null : this.uncovered(having[0], having[1], keys, columns.concat(aliases));
      if (name) return err(ORA_00979(name, "dans HAVING, une colonne doit être groupée ou agrégée"));
    }
    const subquery = this.groupedSubqueries(sel, group, having, columns);
    if (subquery) return subquery;
    const distinct = this.distinctOrder(sel);
    if (distinct || !group) return distinct;
    // Tri d'une requête qui regroupe : numéro, alias du SELECT, expression groupée ou agrégat.
    const aliases = items.filter(([, , a]) => a).map(([, , a]) => [null, a.replace(/^"|"$/g, "").toUpperCase()]);
    for (const [s, e] of this.sortKeys(sel)) {
      const name = this.uncovered(s, e, keys, columns.concat(aliases));
      if (name) return err(ORA_00979(name, "ORDER BY trie les groupes : il ne lit que des colonnes du GROUP BY, des agrégats ou des alias du SELECT"));
    }
    return null;
  }

  // Clés de tri [a, b[ de la requête sel, sans ASC, DESC ni NULLS FIRST / LAST. Aucune après une
  // opération ensembliste : le tri est celui de l'ensemble.
  sortKeys(sel) {
    const order = sel.region("ORDER", 2);
    if (!order) return [];
    const setOp = (m) => m >= 0 && this.isWord(m, ...SET_OPS, "ALL");
    if (setOp(sel.end) || setOp(sel.k - 1) || (sel.k > 0 && this.isOp(sel.k - 1, "(") && setOp(sel.k - 2))) return [];
    return this.splitTop(...order).map(([s, e]) => {
      if (this.isWord(e - 2, "NULLS") && this.isWord(e - 1, "FIRST", "LAST")) e -= 2;
      if (this.isWord(e - 1, "ASC", "DESC")) e--;
      return [s, e];
    });
  }

  // Sous-requêtes d'une requête qui regroupe. Sans GROUP BY (ou GROUP BY ()), Oracle refuse toute
  // sous-requête de la liste hors d'un agrégat, même sans corrélation (ORA-00937). Avec GROUP BY,
  // une sous-requête de la liste, de HAVING ou de l'ORDER BY ne lit de la requête englobante que
  // des colonnes groupées (ORA-00979). Seules les références sûres sont jugées : colonne
  // qualifiée par une relation de ce FROM, ou nue et propre à ses tables ; ni dans un agrégat, ni
  // citée par une expression du GROUP BY (GROUP BY EXTRACT(YEAR FROM d)).
  groupedSubqueries(sel, group, having, columns) {
    const t = this.t;
    const reading = this.reading();
    // Sous-requêtes [ouvrante, fermante] de [a, b[, hors des arguments d'un agrégat.
    const inside = (a, b) => {
      const out = [];
      for (let m = a; m < b; m++) {
        const agg = t[m].kind === "id" && AGGREGATES.has(t[m].upper) && this.isOp(m + 1, "(");
        if (!agg && !(this.isOp(m, "(") && this.isSubquery(m))) continue;
        const close = this.matchParen(agg ? m + 1 : m, b);
        if (close === null) return out;
        if (!agg) out.push([m, close]);
        m = close;
      }
      return out;
    };
    const lists = sel.items.flatMap(([s, e]) => inside(s, e));
    const empty = group !== null && group[1] - group[0] === 2 && this.isOp(group[0], "(");
    if ((group === null || empty) && lists.length) {
      return "ORA-00937: not a single-group group function - sans GROUP BY, un agrégat fait de la table une seule " +
        "ligne : Oracle refuse une sous-requête à côté de lui dans le SELECT. Calculez l'agrégat dans une autre " +
        "sous-requête (SELECT (SELECT COUNT(*) FROM …) / (SELECT COUNT(*) FROM …) FROM DUAL), ou placez la " +
        "sous-requête dans le FROM.";
    }
    const bare = (k) => t[k].text.replace(/^"|"$/g, "").toUpperCase();
    const nameOf = (rel) => (rel.alias !== null ? bare(rel.alias) : rel.table !== null ? bare(rel.table) : null);
    const grouped = new Set(columns.map(([, n]) => n));
    for (const [s, e] of group ? this.splitTop(...group) : []) {
      // GROUP BY alias (Oracle 23ai) : les colonnes de l'élément qu'il nomme.
      const item = e - s === 1 && sel.items.find(([, , a]) => a && a.replace(/^"|"$/g, "").toUpperCase() === bare(s));
      for (const [x, y] of item ? [[s, e], item] : [[s, e]]) {
        for (let m = x; m < y; m++) if (["id", "qid"].includes(t[m].kind)) grouped.add(bare(m));
      }
    }
    const schema = new Map(Object.entries(this.schema?.() ?? {}).map(([n, cols]) => [n.toUpperCase(), new Set(cols.map((c) => c.toUpperCase()))]));
    const ctes = new Set(reading.ctes.map((c) => bare(c.name)));
    const colsOf = (rel) => (rel.table !== null && rel.schema === null && !ctes.has(bare(rel.table)) ? schema.get(bare(rel.table)) ?? null : null);
    const named = new Set(reading.relations.flatMap((rel) => [rel.table, rel.alias, rel.schema]));
    const order = sel.region("ORDER", 2);
    const subs = [...lists, ...(having ? inside(...having) : []), ...(order ? inside(...order) : [])];
    for (const [open, close] of subs) {
      for (let m = open + 1; m < close; m++) {
        if (t[m].kind === "id" && AGGREGATES.has(t[m].upper) && this.isOp(m + 1, "(")) {
          m = this.matchParen(m + 1, close) ?? close;
          continue;
        }
        if (!["id", "qid"].includes(t[m].kind) || named.has(m) || this.isOp(m - 1, ".")) continue;
        // EXTRACT(YEAR FROM …), INTERVAL '2' DAY TO SECOND : des unités, pas des colonnes.
        if ((this.isOp(m - 1, "(") && this.isWord(m - 2, "EXTRACT")) || t[m - 1].kind === "str" || this.isWord(m - 1, "TO")) continue;
        const qualified = this.isOp(m + 1, ".") && ["id", "qid"].includes(t[m + 2]?.kind) && !this.isOp(m + 3, "(", ".");
        if (!qualified && (this.isOp(m + 1, "(", ".") || (t[m].kind === "id" && KEYWORDS.has(t[m].upper)))) continue;
        const column = bare(qualified ? m + 2 : m);
        if (grouped.has(column) || PSEUDO_COLUMNS.has(column)) continue;
        // Requêtes traversées, de la sous-requête jusqu'à sel : aucune ne fournit le nom.
        let hidden = false, s = reading.selectOf(m);
        for (; s && s !== sel && !hidden; s = reading.selectOf(s.k)) {
          hidden = qualified ? s.from.some((rel) => nameOf(rel) === bare(m))
            : s.items.some(([, , a]) => a && a.replace(/^"|"$/g, "").toUpperCase() === column) ||
              s.from.some((rel) => !colsOf(rel) || colsOf(rel).has(column));
        }
        if (hidden || s !== sel) continue;
        const known = qualified ? sel.from.some((rel) => nameOf(rel) === bare(m)) : sel.from.some((rel) => colsOf(rel)?.has(column));
        if (!known) continue;
        const shown = qualified ? `${bare(m)}.${column}` : column;
        const message = ORA_00979(shown, "une sous-requête placée dans le SELECT, HAVING ou l'ORDER BY d'une requête " +
          "qui regroupe est évaluée une fois par groupe : elle ne peut y lire que des colonnes du GROUP BY");
        return qualified ? message.replace(`"${shown}"`, `"${bare(m)}"."${column}"`) : message;
      }
    }
    return null;
  }

  // SELECT DISTINCT … ORDER BY : chaque clé de tri doit être une expression de la liste, son
  // alias ou son numéro, ou ne lire que des colonnes de la liste (ORA-01791). Pas après une
  // opération ensembliste (le tri est celui de l'ensemble), ni avec * ou une sous-requête.
  distinctOrder(sel) {
    if (!this.isWord(sel.k + 1, "DISTINCT", "UNIQUE")) return null;
    const order = this.sortKeys(sel);
    const items = sel.items;
    if (items.some(([, e]) => this.isOp(e - 1, "*"))) return null;
    const keys = new Set(items.map(([s, e]) => this.norm(s, e)));
    const columns = [];
    for (const [s, e, alias] of items) {
      if (alias) columns.push([null, alias.replace(/^"|"$/g, "").toUpperCase()]);
      const last = e - s === 1 ? s : e - s === 3 && this.isOp(s + 1, ".") ? s + 2 : null;
      if (last !== null && ["id", "qid"].includes(this.t[last].kind)) {
        columns.push([null, this.t[last].upper.replace(/^"|"$/g, "")]);
      }
    }
    for (const [s, e] of order) {
      if (e - s === 1 && this.t[s].kind === "num") continue;
      if (this.t.slice(s, e).some((t) => t.kind === "id" && t.upper === "SELECT")) continue;
      if (keys.has(this.norm(s, e))) continue;        // l'expression même de la liste
      const name = this.uncovered(s, e, keys, columns);
      if (name) {
        // Colonne qui n'existe nulle part : Oracle dit d'abord ORA-00904.
        const message = `ORA-01791: not a SELECTed expression - avec SELECT DISTINCT, le tri ne peut porter que sur ` +
          `ce que la liste du SELECT rend : « ${name} » n'y est pas. Ajoutez-le à la liste (au risque de ` +
          "changer les doublons éliminés) ou triez sur une colonne affichée.";
        return this.unknownColumn(message) ?? message;
      }
    }
    return null;
  }

  // Colonne d'un refus de regroupement (ORA-00979, 00937) qui n'existe nulle part : Oracle dit
  // d'abord ORA-00904. Seulement si toutes les tables de l'instruction sont connues du schéma.
  unknownColumn(message) {
    const m = /^ORA-\d+: (?:"([^"]+)"|[^«]*« ([^»]+) »)/.exec(message);
    if (!m || !this.schema) return null;
    const col = (m[1] ?? m[2]).toUpperCase();
    if (PSEUDO_COLUMNS.has(col)) return null;
    const schema = this.schema();
    const tables = new Map(Object.keys(schema).map((t) => [t.toUpperCase(), schema[t]]));
    const q = this.reading();
    const ctes = new Set(q.ctes.map((c) => this.t[c.name].text.replace(/^"|"$/g, "").toUpperCase()));
    const known = new Set();
    for (const rel of q.relations) {
      if (rel.table === null) continue;
      const table = this.t[rel.table].text.replace(/^"|"$/g, "").toUpperCase();
      if (ctes.has(table)) continue;
      if (!tables.has(table)) return null;
    }
    for (const cols of tables.values()) for (const c of cols) known.add(c.toUpperCase());
    for (const sel of q.selects) for (const [, , a] of sel.items) if (a) known.add(a.replace(/^"|"$/g, "").toUpperCase());
    for (const c of q.ctes) for (const k of c.columns) known.add(this.t[k].text.replace(/^"|"$/g, "").toUpperCase());
    if (known.has(col)) return null;
    const hint = /^[0-9]/.test(col)
      ? `entre guillemets doubles, ${col} est un nom de colonne : un nombre s'écrit sans guillemets (${col})`
      : `aucune table de la requête n'a de colonne ${col}`;
    return `ORA-00904: "${col}": invalid identifier - ${hint}.`;
  }

  // Agrégats imbriqués (codes d'Oracle 23ai) : trois niveaux ou un agrégat imbriqué dans HAVING
  // (ORA-00935), sans GROUP BY (ORA-00978) ; la liste porte alors sur les groupes : une colonne
  // hors agrégat est refusée, même groupée (ORA-00937), et un agrégat simple, ou l'agrégat
  // extérieur hors de ses agrégats, ne lit que des expressions du GROUP BY (ORA-00979).
  // Rend undefined si la liste n'a pas d'agrégat imbriqué (contrôles ordinaires).
  nestedChecks(sel, group, having) {
    const deep = "ORA-00935: group function is nested too deeply - ";
    if (having && this.aggregateCalls(...having).some((c) => c.inner.length > 0)) {
      return `${deep}HAVING compare la valeur de chaque groupe : un agrégat d'agrégat (MAX(COUNT(*))) ` +
        "n'y a qu'une valeur pour tous les groupes ; comparez à une sous-requête (HAVING COUNT(*) = " +
        "(SELECT MAX(COUNT(*)) FROM … GROUP BY …)).";
    }
    if (!this.nestedAggregates(sel)) return undefined;
    const calls = sel.items.flatMap(([s, e]) => this.aggregateCalls(s, e));
    if (calls.some((c) => c.inner.some((i) => i.inner.length > 0))) {
      return `${deep}Oracle n'imbrique que deux agrégats (MAX(COUNT(*))), pas trois.`;
    }
    if (!group) {
      return "ORA-00978: nested group function without GROUP BY - un agrégat d'agrégat (MAX(COUNT(*))) " +
        "porte sur les valeurs de chaque groupe : il faut un GROUP BY qui définit ces groupes.";
    }
    for (const [s, e] of sel.items) {
      const name = this.uncovered(s, e, new Set(), []);
      if (name) {
        return `ORA-00937: not a single-group group function - « ${name} » n'est pas agrégé : avec un ` +
          "agrégat d'agrégat (MAX(COUNT(*))), le résultat est une seule ligne ; retirez cette colonne " +
          "ou agrégez-la, ou utilisez une sous-requête pour retrouver le groupe.";
      }
    }
    const keys = new Set(), columns = [];
    for (const [s, e] of this.splitTop(...group)) {
      keys.add(this.norm(s, e));
      if (e - s === 1) columns.push([null, this.t[s].upper.replace(/^"|"$/g, "")]);
      else if (e - s === 3 && this.isOp(s + 1, ".")) columns.push([this.t[s].upper, this.t[s + 2].upper.replace(/^"|"$/g, "")]);
    }
    for (const c of calls) {
      // Hors des agrégats intérieurs : uncovered les saute.
      const name = this.uncovered(c.k + 2, c.close, keys, columns);
      if (name) {
        return ORA_00979(name, "à côté d'un agrégat d'agrégat, un agrégat porte sur les groupes : " +
          "il ne lit que des colonnes du GROUP BY");
      }
    }
    return null;
  }

  // Rôle de chaque nom entre guillemets : « rel » (relation : sous-requête du WITH, table ou
  // alias de table) ou « col » (colonne ou alias de colonne). Un nom suivi d'un point qualifie
  // une colonne ; dans une clause FROM, il nomme une relation ; ailleurs, une colonne.
  // Les noms que la requête définit elle-même sont valides avec leur casse exacte, dans leur
  // rôle et leur portée, bloc SELECT par bloc :
  // - un alias de colonne ne vaut que dans son bloc (ni au-dessus, ni dans ses sous-requêtes) ;
  // - une table dérivée (sous-requête du FROM) expose ses colonnes à son bloc parent, et une
  //   sous-requête du WITH à toute la requête, comme les noms et listes de colonnes du WITH ;
  // - un alias de table vaut dans son bloc et dans ses sous-requêtes (corrélation).
  // visible(m) : le nom entre guillemets en position m est défini là où il est employé.
  quotedNames() {
    const n = this.t.length;
    const quoted = (m) => m < n && this.t[m].kind === "qid" && this.t[m].text.startsWith('"');
    // Fin d'une expression ou d'une table : un nom qui la suit directement en est l'alias.
    const operandEnd = (m) => ["qid", "num", "str"].includes(this.t[m].kind) || this.isOp(m, ")") ||
      this.isWord(m, "END") || (this.t[m].kind === "id" && !KEYWORDS.has(this.t[m].upper));
    // Ce qui peut suivre un alias : séparateur, fin de bloc ou mot-clé (FROM, WHERE, JOIN, ORDER…).
    const afterAlias = (m) => m >= n || this.isOp(m, ",") || this.isOp(m, ")") ||
      this.isOp(m, ";") || (this.t[m].kind === "id" && KEYWORDS.has(this.t[m].upper));
    // Structure : instructions, blocs, clause de chaque jeton, WITH (Lecture d'une requête).
    // Un alias ou un WITH ne vaut que dans son instruction ; un nom créé par le LDD (table, vue,
    // colonne, contrainte) vaut dans son instruction et dans les suivantes (created).
    const q = this.reading();
    const match = (k) => q.match(k);
    const stmtOf = (k) => q.statementOf(k);
    const starts = q.statements.map((st) => st.start);
    const sets = () => ({ rel: new Set(), col: new Set(), con: new Set(), idx: new Set() });
    const global = starts.map(sets), created = starts.map(sets);
    const role = new Array(n).fill("col");
    // Rôle imposé par le mot qui précède : relation après INTO, UPDATE, TABLE, VIEW,
    // REFERENCES ou RENAME TO (et ON d'un CREATE INDEX) ; contrainte après CONSTRAINT ;
    // index après INDEX. Un nom qualifié par un schéma (app."Tq") se lit comme sans lui.
    const schema = (m) => m > 1 && this.isOp(m - 1, ".") && ["id", "qid"].includes(this.t[m - 2].kind);
    const named = (k) => this.isOp(k + 1, ".") && ["id", "qid"].includes(this.t[k + 2]?.kind) ? k + 2 : k;
    const forced = new Array(n).fill(null);
    for (let m = 1; m < n; m++) {
      if (!quoted(m)) continue;
      const p = schema(m) ? m - 2 : m;
      if (p < 1) continue;
      if (this.isWord(p - 1, "INTO", "UPDATE", "TABLE", "VIEW", "REFERENCES") ||
          (this.isWord(p - 1, "TO") && this.isWord(p - 2, "RENAME"))) forced[m] = "rel";
      else if (this.isWord(p - 1, "CONSTRAINT")) forced[m] = "con";
      else if (this.isWord(p - 1, "INDEX")) forced[m] = "idx";
    }
    // LDD : noms créés. asQuery : instructions dont la requête nomme les colonnes créées
    // (CREATE VIEW … AS SELECT, CREATE TABLE … AS SELECT).
    const asQuery = new Set();
    // Noms entre guillemets juste après « ( » ou « , » au niveau de la parenthèse ouverte en k.
    const listed = (k) => {
      const out = [];
      for (let j = k + 1, depth = 0; j < n && depth >= 0; j++) {
        if (this.isOp(j, "(")) depth++;
        else if (this.isOp(j, ")")) depth--;
        else if (depth === 0 && quoted(j) && (this.isOp(j - 1, "(") || this.isOp(j - 1, ","))) out.push(j);
      }
      return out;
    };
    starts.forEach((st, s) => {
      const made = created[s];
      let k = st;
      if (this.isWord(k, "CREATE") && this.isWord(k + 1, "INDEX", "UNIQUE", "BITMAP")) {
        k = named(k + (this.isWord(k + 1, "INDEX") ? 2 : 3));
        if (quoted(k)) made.idx.add(this.t[k].text);
        const on = named(k + 2);
        if (this.isWord(k + 1, "ON") && quoted(on)) forced[on] = "rel";
      } else if (this.isWord(k, "CREATE")) {
        k++;
        while (this.isWord(k, "OR", "REPLACE", "FORCE", "NOFORCE", "GLOBAL", "PRIVATE", "TEMPORARY")) k++;
        if (!this.isWord(k, "TABLE", "VIEW")) return;
        const view = this.isWord(k, "VIEW");
        k = named(k + 1);
        if (quoted(k)) made.rel.add(this.t[k].text);
        k++;
        if (this.isOp(k, "(")) {
          if (match(k) < 0) return;
          listed(k).forEach((j) => made.col.add(this.t[j].text));
          k = match(k) + 1;
        }
        if (this.isWord(k, "AS") || view) asQuery.add(s);
        for (let j = st; j < n && stmtOf(j) === s; j++) if (forced[j] === "con") made.con.add(this.t[j].text);
      } else if (this.isWord(k, "ALTER") && this.isWord(k + 1, "TABLE")) {
        for (let j = k + 2; j < n && stmtOf(j) === s; j++) {
          if (this.isWord(j, "ADD", "MODIFY") && this.isOp(j + 1, "(")) {
            listed(j + 1).forEach((c) => made.col.add(this.t[c].text));
          } else if (quoted(j) && (this.isWord(j - 1, "ADD") ||
              (this.isWord(j - 1, "TO") && this.isWord(j - 3, "COLUMN")))) {
            made.col.add(this.t[j].text);
          } else if (quoted(j) && this.isWord(j - 1, "TO") && this.isWord(j - 3, "CONSTRAINT")) {
            forced[j] = "con";
            made.con.add(this.t[j].text);
          } else if (quoted(j) && forced[j] === "rel" && this.isWord(j - 1, "TO")) {
            made.rel.add(this.t[j].text);
          } else if (forced[j] === "con" && !this.isWord(j - 2, "DROP", "ENABLE", "DISABLE", "RENAME", "MODIFY")) {
            made.con.add(this.t[j].text);
          }
        }
      }
    });
    // WITH nom [("col", …)] AS ( … ) : nom de relation et colonnes valables dans toute l'instruction.
    const cteBody = new Set();
    for (const { name, columns, body } of q.ctes) {
      cteBody.add(body);
      if (quoted(name)) { role[name] = "rel"; global[stmtOf(name)].rel.add(this.t[name].text); }
      columns.filter(quoted).forEach((c) => { role[c] = "col"; global[stmtOf(name)].col.add(this.t[c].text); });
    }
    // Noms définis par bloc SELECT : alias de colonne (col ; seule la 1re branche d'une
    // opération ensembliste nomme les colonnes), alias de table (rel), colonnes exposées au
    // bloc par ses tables dérivées et branches (exported).
    const blocks = q.blocks.map((b) => ({ ...b, col: new Set(), rel: new Set(), exported: new Set() }));
    for (let m = 0; m < n; m++) {
      if (!quoted(m) || cteBody.has(m + 2) || role[m] === "rel") continue;
      const inFrom = q.clauseAt(m) === "from";
      if (forced[m]) role[m] = forced[m];
      else if (this.isOp(m + 1, ".") || inFrom) role[m] = "rel";
      if (m > 0 && (this.isWord(m - 1, "AS") || (operandEnd(m - 1) && afterAlias(m + 1)))) {
        const block = blocks[q.blockOf(m)];
        if (inFrom) block.rel.add(this.t[m].text);
        else if (!q.afterSetOp(m)) block.col.add(this.t[m].text);
      }
    }
    // Colonnes exposées : une table dérivée ou une branche entre parenthèses d'une opération
    // ensembliste au bloc parent, une sous-requête du WITH à toute la requête. Un bloc enfant
    // a un numéro plus grand que son parent : le parcours à rebours propage de proche en proche.
    for (let b = blocks.length - 1; b > 0; b--) {
      const { parent, kind, statement, col, exported } = blocks[b];
      const target = kind === "cte" ? global[statement].col
        : ["derived", "branch"].includes(kind) ? blocks[parent].exported : null;
      if (target) for (const name of [...col, ...exported]) target.add(name);
    }
    // Colonnes nommées par la requête d'un CREATE VIEW / CREATE TABLE … AS SELECT.
    for (const s of asQuery) {
      if (q.statements[s] === undefined) continue;
      const { col, exported } = blocks[q.statements[s].block];
      for (const name of [...col, ...exported, ...global[s].col]) created[s].col.add(name);
    }
    const visible = (m) => {
      const text = this.t[m].text, r = role[m];
      for (let s = 0; s <= stmtOf(m); s++) if (created[s][r].has(text)) return true;
      if (r === "con" || r === "idx") return false;
      if (global[stmtOf(m)][r].has(text)) return true;
      if (r === "col" && blocks[q.blockOf(m)].col.has(text)) return true;
      for (let b = q.blockOf(m); b >= 0; b = blocks[b].parent) {
        if ((r === "rel" ? blocks[b].rel : blocks[b].exported).has(text)) return true;
      }
      return false;
    };
    return { visible, role };
  }

  // Alias de colonne employé hors des clauses qui l'admettent. Oracle 23ai lit un alias du
  // SELECT dans GROUP BY, HAVING et ORDER BY de son bloc, mais pas dans WHERE, ON,
  // START WITH / CONNECT BY, ni dans les sous-requêtes (ORA-00904) ; SQLite, lui, l'accepte.
  // Un nom de vraie colonne reste la colonne : colonne d'une table du FROM du bloc ou d'un
  // bloc englobant (schema), colonne créée par le LDD du texte, liste de colonnes d'un WITH,
  // alias d'une table dérivée, d'un WITH ou de la requête d'un CREATE VIEW / TABLE … AS.
  // Sans schéma, pas de contrôle.
  aliasMisuse(schema) {
    const n = this.t.length;
    const op = (m, ...x) => m >= 0 && this.isOp(m, ...x);
    const word = (m, ...x) => m >= 0 && this.isWord(m, ...x);
    const name = (m) => (this.t[m].kind === "qid" ? this.t[m].text.slice(1, -1) : this.t[m].upper);
    const isName = (m) => m >= 0 && m < n && ((this.t[m].kind === "qid" && this.t[m].text.startsWith('"')) ||
      (this.t[m].kind === "id" && !KEYWORDS.has(this.t[m].upper)));
    // Colonnes de chaque table du schéma, sous les deux casses (nom SQLite tel qu'écrit,
    // et en majuscules comme Oracle le lit sans guillemets).
    const tableColumns = new Map();
    for (const [table, cols] of Object.entries(schema ?? {})) {
      const set = new Set();
      for (const c of cols ?? []) { set.add(String(c)); set.add(String(c).toUpperCase()); }
      tableColumns.set(table, set);
      tableColumns.set(table.toUpperCase(), set);
    }
    const real = new Set();
    // LDD du texte et listes de colonnes : noms après « ( », « , », ADD ou TO d'un CREATE / ALTER,
    // et colonnes d'un « nom (a, b) AS ( » (WITH).
    for (let m = 0, ddl = false; m < n; m++) {
      if (m === 0 || op(m - 1, ";")) ddl = word(m, "CREATE", "ALTER");
      if (ddl && isName(m) && (op(m - 1, "(", ",") || word(m - 1, "ADD", "TO"))) real.add(name(m));
      if (op(m, "(") && m > 0 && isName(m - 1)) {
        const g = this.matchParen(m, n);
        if (g !== null && word(g + 1, "AS") && op(g + 2, "(")) {
          for (let j = m + 1; j < g; j++) if (isName(j)) real.add(name(j));
        }
      }
    }
    // Blocs SELECT : fin, clauses, alias (nom → position de sa définition).
    const q = this.reading();
    const blocks = new Map();
    for (const sel of q.selects) {
      const { k } = sel;
      const aliases = new Map();
      for (const [, e, alias] of sel.items) {
        if (alias) { const at = word(e, "AS") ? e + 1 : e; aliases.set(name(at), at); }
      }
      // Requête qui nomme des colonnes : table dérivée, WITH, CREATE VIEW / TABLE … AS.
      const opener = op(k - 1, "(") ? k - 2 : k - 1;
      const exported = word(k - 1, "AS") || (op(k - 1, "(") &&
        (opener < 0 || word(opener, "FROM", "JOIN", "AS") || op(opener, ",", "(")));
      if (exported) for (const a of aliases.keys()) real.add(a);
      // Tables du FROM (au premier niveau du bloc) et leurs colonnes.
      const columns = [];
      for (const it of sel.from) {
        if (it.table === null || !isName(it.start)) continue;
        const t = op(it.start + 1, ".") && isName(it.start + 2) ? it.start + 2 : it.start;  // schéma.table
        const cols = tableColumns.get(this.t[t].kind === "qid" ? name(t) : this.t[t].text) ?? tableColumns.get(name(t));
        if (cols) columns.push(cols);
      }
      blocks.set(sel, { aliases, columns });
    }
    const own = (m) => blocks.get(q.selectOf(m)) ?? null;
    const parentOf = new Map([...blocks].map(([sel, b]) => [b, own(sel.k)]));
    for (const [sel, b] of blocks) {
      // Conditions du bloc : WHERE, START WITH, CONNECT BY, et ON des jointures du FROM.
      const ranges = [sel.region("WHERE"), sel.region("START", 2), ...sel.connects.map((p) => sel.regionAt(p, 2)), ...sel.ons]
        .filter(Boolean);
      for (const [a, z] of ranges) {
        for (let m = a; m < z; m++) {
          if (!isName(m) || op(m - 1, ".", ":") || op(m + 1, ".", "(") || own(m) !== b) continue;
          const text = name(m);
          if (real.has(text)) continue;
          let column = false;
          for (let c = b; c && !column; c = parentOf.get(c)) column = c.columns.some((cols) => cols.has(text));
          if (column) continue;
          for (let c = b; c; c = parentOf.get(c)) {
            if (c.aliases.has(text)) {
              return `ORA-00904: "${text}": invalid identifier - « ${text} » est un alias défini dans le SELECT` +
                (c === b ? "" : " d'une requête englobante") + " : Oracle ne l'admet que dans GROUP BY, HAVING et " +
                "ORDER BY de son bloc ; dans une condition, répétez l'expression ou passez par une sous-requête";
            }
          }
        }
      }
    }
    return null;
  }

  // Relation préfixée d'un schéma (« S.T ») : la page n'a qu'un schéma, celui de l'étudiant, et
  // n'en connaît pas le nom. Comme Oracle pour un schéma inexistant : ORA-01918 pour l'objet
  // que crée un CREATE TABLE / VIEW / INDEX, ORA-00942 avec le nom complet partout ailleurs.
  schemaPrefix() {
    this.dropped = new Set();   // jetons du nom d'un DROP … IF EXISTS S.T, hors contrôle de casse
    const t = this.t;
    const n = t.length;
    const up = (m) => (m >= 0 && m < n && t[m].kind === "id" ? t[m].upper : "");
    const op = (m, o) => m >= 0 && m < n && t[m].kind === "op" && t[m].text === o;
    const isName = (m) => m >= 0 && m < n && (t[m].kind === "id" || t[m].kind === "qid");
    const BEFORE = new Set(["FROM", "JOIN", "INTO", "UPDATE", "DELETE", "TABLE", "VIEW", "REFERENCES", "INDEX", "EXISTS"]);
    const q = this.reading();
    for (let m = 0; m < n; m++) {
      if (!isName(m) || !op(m + 1, ".") || !isName(m + 2) || op(m + 3, ".")) continue;
      const start = q.statements[q.statementOf(m)].start;
      const before = up(m - 1);
      // CREATE [OR REPLACE] [GLOBAL|PRIVATE TEMPORARY | UNIQUE | BITMAP] TABLE|VIEW|INDEX
      // [IF NOT EXISTS] cible
      let k = start + (up(start + 1) === "OR" && up(start + 2) === "REPLACE" ? 3 : 1);
      if (["GLOBAL", "PRIVATE"].includes(up(k)) && up(k + 1) === "TEMPORARY") k += 2;
      else if (["UNIQUE", "BITMAP"].includes(up(k))) k++;
      const ifMissing = up(k + 1) === "IF" && up(k + 2) === "NOT" && up(k + 3) === "EXISTS";
      const creates = up(start) === "CREATE" && m === k + 1 + (ifMissing ? 3 : 0) &&
        ["TABLE", "VIEW", "INDEX"].includes(up(k));
      // DROP … IF EXISTS S.T : rien à supprimer, Oracle ne dit rien (voir rewriteDropPrefixed).
      if (up(start) === "DROP" && before === "EXISTS" && up(m - 2) === "IF") {
        this.dropped.add(m).add(m + 2);
        continue;
      }
      const relation = (BEFORE.has(before) && !(before === "FROM" && q.clauseAt(m - 1) === "call")) ||
        (op(m - 1, ",") && q.clauseAt(m) === "from") ||
        (before === "ON" && up(start) === "CREATE" && up(k) === "INDEX");
      // Oracle nomme un « user or role » pour CREATE VIEW IF NOT EXISTS.
      const created = creates && (ifMissing && up(k) === "VIEW" ? "role" : "user");
      if (creates || relation) return schemaPrefixError(t[m].text, t[m + 2].text, created);
    }
    return null;
  }

  // TRIM : formes que SQLite accepterait (TRIM(s, c)) ou comprendrait mal, refusées par Oracle.
  trimForms() {
    const hint = " - sous Oracle : TRIM([LEADING | TRAILING | BOTH] 'c' FROM chaîne), un seul caractère " +
      "à retirer (plusieurs : LTRIM, RTRIM)";
    for (let k = 0; k + 1 < this.t.length; k++) {
      if (!this.trimCall(k)) continue;
      const m = this.matchParen(k + 1, this.t.length);
      if (m === null) continue;
      let i = k + 2;
      const mode = this.isWord(i, "LEADING", "TRAILING", "BOTH");
      if (mode) i++;
      let from = null, depth = 0;
      for (let x = i; x < m && from === null; x++) {
        depth += (this.isOp(x, "(") ? 1 : 0) - (this.isOp(x, ")") ? 1 : 0);
        if (depth === 0 && this.isWord(x, "FROM")) from = x;
      }
      if (from === null && mode) return `ORA-00923: FROM keyword not found where expected${hint}`;
      if (from === i && !mode) return `ORA-30000: missing either trim specification or char expression in TRIM${hint}`;
      if ((from === null && i < m && this.splitTop(i, m).length > 1) ||
          (from !== null && from + 1 < m && this.splitTop(from + 1, m).length > 1)) {
        return `ORA-00907: missing right parenthesis${hint}`;
      }
    }
    return null;
  }

  // Appels de fonction (nom suivi de « ( ») : refusés comme par Oracle si la fonction lui est
  // inconnue, n'est pas simulée ou reçoit un mauvais nombre d'arguments (oracle-functions.js).
  // Ne sont pas des appels : un type (NUMBER(5)), une liste de colonnes après INTO, TABLE,
  // VIEW, REFERENCES ou ON (CREATE INDEX), un nom qualifié (s.f(…)), une requête nommée
  // (WITH w (x) AS (…)) et les mots-clés suivis d'une parenthèse (IN, OVER, MODIFY…).
  functionCalls() {
    const t = this.t;
    let start = 0;
    for (let k = 0; k + 1 < t.length; k++) {
      if (this.isOp(k, ";")) { start = k + 1; continue; }
      if (t[k].kind !== "id" || !this.isOp(k + 1, "(")) continue;
      const up = t[k].upper;
      if (KEYWORDS.has(up) || NOT_CALLS.has(up) || TYPE_NAMES.has(up)) continue;
      const prev = k > start ? (t[k - 1].kind === "id" ? t[k - 1].upper : t[k - 1].text) : null;
      if (prev === "." || ["INTO", "TABLE", "VIEW", "REFERENCES"].includes(prev)) continue;
      // INSERT INTO table alias (colonnes) : l'alias précède la liste de colonnes.
      if (k - start >= 2 && t[k - 1].kind !== "op" && this.isWord(k - 2, "INTO")) continue;
      // CREATE TABLE IF NOT EXISTS t (…) : un nom de table.
      if (prev === "EXISTS" && this.isWord(k - 2, "NOT") && this.isWord(k - 3, "IF")) continue;
      // Précision d'un intervalle : INTERVAL '1' DAY(2), INTERVAL DAY(2) TO SECOND(6).
      if (TIME_UNITS.has(up) && (["INTERVAL", "TO"].includes(prev) || this.isWord(k - 2, "INTERVAL"))) continue;
      if (prev === "ON" && this.isWord(start, "CREATE") &&
          [start + 1, start + 2].some((x) => this.isWord(x, "INDEX"))) continue;
      const m = this.matchParen(k + 1, t.length);
      if (m === null) continue;
      if (["WITH", "RECURSIVE", ","].includes(prev) && this.isWord(m + 1, "AS") && this.isOp(m + 2, "(")) continue;
      const n = m === k + 2 ? 0 : this.splitTop(k + 2, m).length;
      const error = functionError(up, n, up, this.isWord(k + 2, "DISTINCT"));
      if (error) return error;
    }
    return null;
  }

  // Mot réservé d'Oracle (catalogue RESERVED) employé comme alias de colonne (avec ou sans
  // AS), alias de table ou nom de CTE : refusé avec le code d'Oracle 23ai pour chaque place.
  // Les mots qui ouvrent une clause (FROM, WHERE, UNION…) changent la structure de la requête
  // et relèvent des autres contrôles ; ON suit une table dans une jointure.
  // Nombre de parenthèses ouvertes avant le jeton k.
  depthAt(k) {
    let depth = 0;
    for (let m = 0; m < k; m++) depth += (this.isOp(m, "(") ? 1 : 0) - (this.isOp(m, ")") ? 1 : 0);
    return depth;
  }

  reservedNames() {
    const t = this.t;
    const word = (m) => this.word(m);
    const reserved = (m) => RESERVED.has(word(m)) && !STRUCTURE_WORDS.has(word(m));
    const hint = (m) => ` - ${word(m)} est un mot réservé d'Oracle : choisissez un autre nom, ` +
      `ou écrivez-le entre guillemets doubles ("${word(m)}")`;
    // START et CONNECT ne nomment pas non plus une colonne (sans guillemets).
    const clauseColumn = (m, name) => (name ? `ORA-03050: invalid identifier: "${word(m)}" is a reserved word` : "ORA-00936: missing expression") +
      ` - ${word(m)} ouvre la clause ${word(m) === "START" ? "START WITH" : "CONNECT BY"} : Oracle n'en fait pas un nom ` +
      `de colonne. Choisissez un autre nom (date_debut, debut…), ou écrivez-le partout entre guillemets doubles ("${word(m)}").`;
    // INSERT INTO t (colonnes), CREATE VIEW v (colonnes) : mot réservé, ORA-03050.
    const lead = this.isWord(0, "INSERT") && this.isWord(1, "INTO") ? 2
      : this.isWord(0, "CREATE") ? t.findIndex((x, m) => m < 6 && this.isWord(m, "VIEW")) + 1 : 0;
    const list = !lead ? -1 : this.isOp(lead + 1, "(") ? lead + 1 : this.isOp(lead + 1, ".") && this.isOp(lead + 3, "(") ? lead + 3 : -1;
    if (list > 0 && !this.isWord(list + 1, "SELECT", "WITH", "(")) {
      for (const [a, b] of this.splitTop(list + 1, this.matchParen(list, t.length) ?? list + 1)) {
        if (b - a === 1 && RESERVED.has(word(a))) {
          return `ORA-03050: invalid identifier: "${word(a)}" is a reserved word - une colonne de ce nom ne peut ` +
            `exister qu'entre guillemets doubles ("${word(a)}") : vérifiez le nom de la colonne.`;
        }
      }
    }
    for (let k = 0; k < t.length; k++) {
      // DELETE … WHERE start = 1 : opérande d'une instruction LMD.
      if (this.isWord(k, "START", "CONNECT") && this.isWord(k - 1, "WHERE", "AND", "OR", "NOT") &&
          !this.isWord(k + 1, "WITH", "BY") && !this.reading().selectOf(k)) return clauseColumn(k, false);
      // Argument ou opérande entre parenthèses : MAX(start), (start) = 5.
      if (this.isWord(k, "START", "CONNECT") && this.isOp(k - 1, "(") && this.isOp(k + 1, ")", ",") &&
          this.reading().selectOf(k)) return clauseColumn(k, false);
      // Nom de CTE : WITH nom [(colonnes)] AS (…), puis , nom [(colonnes)] AS (…).
      if (k > 0 && reserved(k) && (this.isWord(k - 1, "WITH", "RECURSIVE") || this.isOp(k - 1, ","))) {
        const after = this.isOp(k + 1, "(") ? this.matchParen(k + 1, t.length) : k;
        if (after !== null && this.isWord(after + 1, "AS") && this.isOp(after + 2, "(")) {
          return `ORA-00903: invalid table name${hint(k)}`;
        }
      }
      if (!this.isWord(k, "SELECT")) continue;
      const sel = this.selectAt(k);
      // Alias de colonne : « expr AS mot » ou « expr mot », mot en dernier dans l'élément.
      let a = k + 1;
      if (this.isWord(a, "DISTINCT", "UNIQUE", "ALL")) a++;
      // START et CONNECT, non réservés, ouvrent les clauses START WITH et CONNECT BY : Oracle
      // refuse ces alias (ORA-00970, ORA-00924).
      const clause = (m) => (this.isWord(m, "START") && !this.isWord(m + 1, "WITH")
        ? "ORA-00970: missing WITH keyword" : this.isWord(m, "CONNECT") && !this.isWord(m + 1, "BY")
          ? "ORA-00924: missing BY keyword" : null);
      const clauseHint = (m) => ` - ${word(m)} ouvre la clause ${word(m) === "START" ? "START WITH" : "CONNECT BY"} ` +
        `d'une requête hiérarchique : Oracle ne l'accepte pas comme alias. Choisissez un autre nom, ou écrivez-le ` +
        `entre guillemets doubles ("${word(m)}").`;
      // Alias lu comme l'ouverture d'une clause (« id start », « FROM e connect ») par la lecture.
      // À la place d'une expression (« SELECT id, start ») : ORA-00936 ; après un point : ORA-03050.
      for (const m of [sel.clauses.START, sel.clauses.CONNECT]) {
        if (m === undefined || !clause(m)) continue;
        if (this.isOp(m - 1, ".")) return clauseColumn(m, true);
        if ((t[m - 1].kind === "op" && !this.isOp(m - 1, ")")) ||
            this.isWord(m - 1, "SELECT", "DISTINCT", "UNIQUE", "WHERE", "AND", "OR", "NOT", "BY", "ON", "HAVING")) return clauseColumn(m, false);
        return `${clause(m)}${clauseHint(m)}`;
      }
      for (const [s, e] of this.splitTop(a, sel.first)) {
        const m = e - 1;
        if (e - s >= 2 && clause(m) && (this.isWord(m - 1, "AS") ||
            (!this.isWord(m - 1, "IS", "NOT") && (t[m - 1].kind !== "op" || this.isOp(m - 1, ")"))))) {
          return `${clause(m)}${clauseHint(m)}`;
        }
        if (e - s < 2 || !reserved(m)) continue;
        if (this.isWord(m - 1, "AS") ||
            (!this.isWord(m - 1, "IS", "NOT") && (t[m - 1].kind !== "op" || this.isOp(m - 1, ")")))) {
          return `ORA-00923: FROM keyword not found where expected${hint(m)}`;
        }
      }
      // Alias de table : un mot réservé juste après une table ou une table dérivée du FROM.
      const frm = sel.region("FROM");
      for (const { table } of sel.from) {
        // TABLE(…) : collection, pas un nom de table.
        if (table !== null && reserved(table) && !this.isOp(table + 1, "(")) return `ORA-00903: invalid table name${hint(table)}`;
      }
      for (const { after: m } of sel.from) {
        if (m !== null && m < frm[1] && clause(m)) return `${clause(m)}${clauseHint(m)}`;
      }
      for (const { start, after: m } of sel.from) {
        if (m === null || m >= frm[1] || !reserved(m) || this.isWord(m, "ON", "AS") ||
            (this.isWord(m, "WITH") && this.isWord(m + 1, "READ", "CHECK"))) continue;
        // Codes d'Oracle 23ai : après JOIN, le mot est lu comme une clause (ON ou USING
        // attendu) ; dans une sous-requête entre parenthèses, comme la fin de celle-ci.
        if (this.isWord(start - 1, "JOIN")) return `ORA-02000: missing ON or USING keyword${hint(m)}`;
        if (this.depthAt(k) > 0) return `ORA-00907: missing right parenthesis${hint(m)}`;
        return `ORA-03048: SQL reserved word '${word(m)}' is not syntactically valid following '${t[m - 1].text}'${hint(m)}`;
      }
    }
    return null;
  }

  // Opérateurs d'autres langages, refusés par Oracle avant toute autre analyse : % (lu comme un
  // caractère invalide, ORA-00911, selon ce qui le précède) et == ou === (ORA-00936 ; SQLite
  // accepte ==). Hors des chaînes : LIKE '%A%' reste permis.
  foreignOperators() {
    for (let m = 0; m < this.t.length; m++) {
      if (this.isOp(m, "%") && m > 0) {
        const { kind, text } = this.t[m - 1];
        const after = kind === "num" ? "<number>" : kind === "id" || kind === "qid" ? "<identifier>"
          : kind === "op" && text === ")" ? ")" : null;
        if (after === null) continue;
        return `ORA-00911: %: invalid character after ${after} - % n'est pas un opérateur d'Oracle : ` +
          "un pourcentage s'écrit comme une fraction (tarif * 0.5, ou tarif * 50 / 100), " +
          "le reste d'une division avec MOD(a, b).";
      }
      if (this.isOp(m, "~") && !this.isOp(m - 1, "!")) {
        return "ORA-00911: ~: invalid character after <identifier> - ~ n'est pas un opérateur d'Oracle : différent " +
          "s'écrit <> (ou !=).";
      }
      if (this.isOp(m, "^")) {
        return "ORA-00927: missing equal sign - ^ ne s'emploie sous Oracle que dans ^= (différent de, comme <>) : " +
          "une puissance s'écrit POWER(a, b).";
      }
      if (this.isOp(m, "==")) {
        return "ORA-00936: missing expression - l'égalité s'écrit avec un seul = en SQL " +
          "(== est l'opérateur d'autres langages).";
      }
    }
    return null;
  }

  // INSERT … VALUES (…) : une colonne n'y a pas de sens (ORA-00984), un nom entre guillemets
  // doubles compris ; une sous-requête garde les siennes. INSERT ALL | FIRST : VALUES lit la
  // requête source, ses colonnes y sont permises.
  valuesColumn() {
    for (const { start, end } of this.reading().statements) {
      if (!this.isWord(start, "INSERT") || this.isWord(start + 1, "ALL", "FIRST")) continue;
      for (let k = start; k < end; k++) {
        if (!this.isWord(k, "VALUES") || !this.isOp(k + 1, "(")) continue;
        const close = this.matchParen(k + 1, end);
        if (close === null) break;
        let m = k + 2;
        while (m < close) {
          if (this.isOp(m, "(") && (this.isSubquery(m) || (m > 0 && this.t[m - 1].kind === "id" &&
              !KEYWORDS.has(this.t[m - 1].upper)))) {
            // Sous-requête, ou arguments d'une fonction (CAST(x AS VARCHAR2(5 CHAR))…) : non lus.
            m = (this.matchParen(m, close) ?? close) + 1;
            continue;
          }
          const { kind, text, upper } = this.t[m];
          if (kind !== "id" && kind !== "qid") { m++; continue; }
          const next = this.notColumn(m, close);
          if (next !== null) { m = next; continue; }
          // Seul un nom isolé est une colonne : après « ( », « , » ou un opérateur, ni suivi d'une
          // chaîne (N'abc') ou d'une parenthèse (appel), ni séquence (s.NEXTVAL), ni UID.
          const before = this.t[m - 1];
          const alone = before.kind === "op" && before.text !== "." && !(m + 1 < close && this.t[m + 1].kind === "str") &&
            !this.isOp(m + 1, "(") && !(this.isOp(m + 1, ".") && this.isWord(m + 2, "NEXTVAL", "CURRVAL")) &&
            upper !== "UID";
          if (!alone) { m++; continue; }
          return "ORA-00984: column not allowed here - " + (kind === "qid"
            ? `entre guillemets doubles, ${text} désigne une colonne : une chaîne s'écrit entre apostrophes ` +
              `('${text.slice(1, -1)}').`
            : `${text} est lu comme une colonne : VALUES ne contient que des valeurs (constantes, expressions, ` +
              "sous-requêtes entre parenthèses). Pour copier des lignes d'une table, écrivez INSERT INTO … SELECT … FROM ….");
        }
        k = close;
      }
    }
    return null;
  }

  // Nom écrit sans guillemets (ou en majuscules entre guillemets) alors que l'objet ou la colonne
  // a été créé entre guillemets en casse mixte ("Col" : col, COL et "COL" désignent un autre nom,
  // ORA-00942 ou ORA-00904 sous Oracle). Prudent : rien n'est refusé quand la requête définit
  // ce nom (alias, WITH) ou quand le schéma a une table, une vue ou une colonne qui le porte.
  // Deux colonnes qui ne diffèrent que par la casse ("Nom" et NOM), visibles d'une même requête
  // SELECT : SQLite, qui ignore la casse, les confond pour un nom non qualifié (ambiguïté, ou
  // liaison à la mauvaise table dans une sous-requête corrélée) et dans une jointure naturelle.
  // Portée de chaque requête : les tables de son FROM, et pour une sous-requête (pas une table
  // dérivée ni un WITH) celles des requêtes qui l'englobent, ou la cible d'un UPDATE/DELETE.
  caseClash(mixed) {
    if (!this.schema) return null;
    const schema = this.schema();
    const exact = (x) => (this.known.has(`"${x}"`) ? x : x.toUpperCase());
    const tables = new Map(Object.keys(schema).map((x) => [exact(x), x]));
    const nameAt = (m) => {
      const { kind, text, upper } = this.t[m];
      return kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : upper;
    };
    const q = this.reading();
    // Portée : tables du schéma, et unknown quand une relation a des colonnes inconnues ici
    // (table dérivée, WITH, même s'il porte le nom d'une table, relation hors du schéma).
    const ctes = new Set(q.ctes.map((c) => nameAt(c.name)));
    const scope = (rels) => {
      const level = { tables: [], unknown: false };
      for (const r of rels) {
        const table = r.table === null || r.table === undefined ? null : nameAt(r.table);
        if (table === null || r.schema !== null || ctes.has(table) || !tables.has(table)) level.unknown = true;
        else level.tables.push(tables.get(table));
      }
      return level;
    };
    const own = (sel) => scope(sel.from);
    const outside = scope(q.relations.filter((r) => !q.selectOf(r.start ?? r.at)));
    const columns = (level) => level.tables.flatMap((table) => schema[table].map((c) => exact(String(c))));
    const clash = (a, b) => `non simulé : deux colonnes dont les noms ne diffèrent que par la casse ("${a}" et ` +
      `"${b}") dans les tables d'une même requête - renommez l'une d'elles ou passez par une vue`;
    for (const sel of q.selects) {
      // Portées, de la plus proche à la plus lointaine.
      const levels = [own(sel)];
      for (let s = sel; q.blocks[q.blockOf(s.k)]?.kind === "sub";) {
        const parent = q.selectOf(s.k);
        if (!parent) { levels.push(outside); break; }
        levels.push(own(parent));
        s = parent;
      }
      const names = levels.map(columns);
      const unknown = levels.some((level) => level.unknown);
      // Alias de la requête (éléments du SELECT, relations du FROM) : des noms, pas des colonnes.
      const aliases = new Set(sel.items.map(([, , alias]) => alias).filter(Boolean).map((a) => a.replace(/"/g, "").toUpperCase()));
      const skip = new Set(sel.from.map((r) => r.alias).filter((x) => x !== null && x !== undefined));
      for (const [, end, alias] of sel.items) if (alias) { skip.add(end); skip.add(end + 1); }
      const order = sel.region("ORDER");
      for (let m = sel.k + 1; m < sel.end; m++) {
        if (q.selectOf(m) !== sel || skip.has(m) || this.isWord(m - 1, "AS")) continue;
        if (order && m >= order[0] && m < order[1] && aliases.has(nameAt(m).toUpperCase())) continue;
        if (this.isWord(m, "NATURAL")) {
          const near = names[0];
          const a = near.find((x, i) => near.some((y, k) => k !== i && x !== y && x.toUpperCase() === y.toUpperCase() &&
            mixed.has(x.toUpperCase())));
          if (a) return clash(a, near.find((y) => y !== a && y.toUpperCase() === a.toUpperCase()));
          continue;
        }
        if (!["id", "qid"].includes(this.t[m].kind) || this.isOp(m - 1, ".") || this.isOp(m + 1, ".")) continue;
        const name = nameAt(m);
        const upper = name.toUpperCase();
        if (!mixed.has(upper) || (!unknown && !names.some((level) => level.includes(name)))) continue;
        // SQLite lit le nom dans la plus proche portée qui l'a à la casse près ; Oracle, à la casse exacte.
        const level = names.find((cols) => cols.some((x) => x.toUpperCase() === upper));
        if (!level) continue;
        const other = level.find((x) => x !== name && x.toUpperCase() === upper);
        if (other !== undefined) return clash(other, name);
      }
    }
    return null;
  }

  caseOnlyNames() {
    if (!this.known?.size) return null;
    const mixed = new Map();
    for (const text of this.known) mixed.set(text.slice(1, -1).toUpperCase(), text);
    const n = this.t.length;
    const oracle = (m) => {
      const { kind, text, upper } = this.t[m];
      if (kind === "id") return KEYWORDS.has(upper) ? null : upper;
      if (kind === "qid" && text.startsWith('"') && text.length > 2) {
        const inner = text.slice(1, -1);
        return inner === inner.toUpperCase() ? inner : null;
      }
      return null;
    };
    // Deux colonnes des relations de l'instruction dont les noms ne diffèrent que par la casse
    // ("Nom" et NOM) : SQLite, qui ignore la casse, les confond (ambiguïté, jointure naturelle).
    const clash = this.caseClash(mixed);
    if (clash) return clash;
    const candidates = [];
    for (let m = 0; m < n; m++) {
      if (this.dropped.has(m) || this.isOp(m + 1, "(")) continue;
      const name = oracle(m);
      if (name !== null && mixed.has(name)) candidates.push(m);
    }
    if (!candidates.length) return null;
    const q = this.reading();
    const defined = new Set();
    // Nom d'Oracle du jeton m : exact entre guillemets, en majuscules sinon.
    const up = (m) => {
      if (m === null || m === undefined || !this.t[m]) return null;
      const { kind, text, upper } = this.t[m];
      return kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : upper;
    };
    for (const sel of q.selects) {
      for (const [, , alias] of sel.items) if (alias) defined.add(alias.toUpperCase());
      for (const rel of sel.from) if (rel.alias !== null) defined.add(up(rel.alias));
    }
    for (const rel of q.relations) if (rel.alias !== null && rel.alias !== undefined) defined.add(up(rel.alias));
    for (const cte of q.ctes) {
      defined.add(up(cte.name));
      for (const c of cte.columns ?? []) defined.add(up(c));
    }
    const schema = this.schema ? this.schema() : {};
    const tables = new Set(q.relations.filter((r) => r.table !== null && r.table !== undefined).map((r) => r.table));
    // Colonnes des relations nommées par l'instruction, si le schéma les connaît toutes ;
    // sinon (table dérivée, relation inconnue) celles de tout le schéma.
    const used = [...tables].map((m) => up(m));
    const tableNames = new Set(Object.keys(schema).map((x) => (this.known.has(`"${x}"`) ? x : x.toUpperCase())));
    const own = used.length && used.every((x) => x !== null && tableNames.has(x));
    // Noms du schéma (SQLite : écrits comme à leur création) ; un nom absent de known a été créé
    // sans guillemets (ou en majuscules entre guillemets) : son nom d'Oracle est en majuscules.
    const oracleOf = (x) => (this.known.has(`"${x}"`) ? x : x.toUpperCase());
    const present = new Set(Object.keys(schema).map(oracleOf));
    for (const [table, cols] of Object.entries(schema)) {
      if (!own || used.includes(oracleOf(table))) for (const c of cols) present.add(oracleOf(String(c)));
    }
    for (const m of candidates) {
      const name = oracle(m);
      if (defined.has(name) || present.has(name)) continue;
      const hint = ` - ${mixed.get(name)} a été créé entre guillemets : ce nom s'écrit toujours entre ` +
        "guillemets doubles, avec la même casse";
      if (tables.has(m)) return `ORA-00942: table or view ${name} does not exist${hint}`;
      // Qualificatif (t.col) qui n'est ni un alias ni une relation : ORA-00904 "T"."COL".
      if (this.isOp(m + 1, ".")) {
        if (!["id", "qid"].includes(this.t[m + 2]?.kind) || (m > 0 && this.isOp(m - 1, "."))) continue;
        return `ORA-00904: "${name}"."${up(m + 2)}": invalid identifier${hint}`;
      }
      return `ORA-00904: "${name}": invalid identifier${hint}`;
    }
    return null;
  }

  runChecks() {
    const foreign = checkSyntax(this) ?? this.foreignOperators() ?? checkWithPlace(this) ?? checkClauses(this) ?? checkRecursive(this);
    if (foreign) return foreign;
    const prefixed = this.schemaPrefix() ?? this.trimForms() ?? this.reservedNames();
    if (prefixed) return prefixed;
    // Identifiants entre guillemets avec des minuscules, inconnus là où ils sont employés.
    // Comme Oracle, les relations d'abord (ORA-00942), puis les colonnes (ORA-00904).
    let names = null;
    const unknown = [];
    for (let m = 0; m < this.t.length; m++) {
      const { kind, text } = this.t[m];
      if (kind === "qid" && text.startsWith('"') && text.length >= 2 && !this.dropped.has(m)) {
        const inner = text.slice(1, -1);
        if (inner !== inner.toUpperCase()) {
          if (names === null) names = this.quotedNames();
          if (!names.visible(m) && !this.known?.has(text)) unknown.push(m);
        }
      }
    }
    const relation = unknown.find((m) => names.role[m] === "rel" && !this.isOp(m + 1, "."));
    if (relation !== undefined) {
      return `ORA-00942: table or view ${this.t[relation].text} does not exist - entre guillemets doubles, ` +
        "un nom respecte la casse ; les chaînes s'écrivent entre apostrophes ('…')";
    }
    const index = unknown.find((m) => names.role[m] === "idx");
    if (index !== undefined) {
      return `ORA-01418: specified index does not exist - ${this.t[index].text} : entre guillemets doubles, ` +
        "un nom respecte la casse ; les chaînes s'écrivent entre apostrophes ('…')";
    }
    if (unknown.length) {
      return `ORA-00904: ${this.t[unknown[0]].text}: invalid identifier - entre guillemets doubles, un identifiant ` +
        "respecte la casse ; les chaînes s'écrivent entre apostrophes ('…')";
    }
    const caseOnly = this.caseOnlyNames();
    if (caseOnly) return caseOnly;
    const call = this.functionCalls() ?? checkWindows(this);
    if (call) return call;
    const values = this.valuesColumn();
    if (values) return values;
    const hierarchy = this.hierarchyClauses();
    if (hierarchy) return hierarchy;
    const joined = checkJoins(this, this.schema ? this.schema() : null);
    if (joined) return joined;
    const typed = checkTypes(this, this.schema ? this.schema() : null);
    if (typed) return typed;
    const named = checkNames(this, this.schema ? this.schema() : null);
    if (named) return named;
    if (this.schema) {
      const err = this.aliasMisuse(this.schema());
      if (err) return err;
    }
    for (let m = 0; m < this.t.length; m++) {
      if (this.isWord(m, "SELECT")) {
        const err = this.checkBlock(m);
        if (err) return err;
      }
    }
    return null;
  }
}

// Erreur d'Oracle pour un objet préfixé d'un schéma inexistant (schema, name : texte des
// jetons, entre guillemets ou non) ; created : l'objet est celui que crée l'instruction
// ("role" : message de CREATE VIEW IF NOT EXISTS).
export function schemaPrefixError(schema, name, created) {
  const norm = (s) => (s.startsWith('"') ? s.slice(1, -1) : s.toUpperCase());
  const hint = " - le préfixe de schéma n'est pas simulé : les tables du TD sont dans votre propre " +
    "schéma, nommez-les sans préfixe";
  if (created === "role") return `ORA-01917: user or role '${norm(schema)}' does not exist${hint}`;
  return created
    ? `ORA-01918: user '${norm(schema)}' does not exist${hint}`
    : `ORA-00942: table or view "${norm(schema)}"."${norm(name)}" does not exist${hint}`;
}

// Message d'erreur Oracle (ORA-… + explication) si la requête serait refusée par Oracle
// alors que SQLite l'accepterait ; null sinon. Appelé avant l'exécution.
// known : noms entre guillemets (avec leurs guillemets, "Tq") créés avec cette casse par une
// session (oracle-session.js) ; acceptés comme ceux que la requête définit elle-même.
// schema : fonction qui renvoie { table: [colonnes] } (schemaOf), pour distinguer un alias de
// colonne d'une vraie colonne ; sans elle, l'emploi des alias hors de leurs clauses n'est pas
// contrôlé.
export function checkOracle(sql, known = null, schema = null) {
  sql = joinOperators(sql);
  // ROLLUP, CUBE, GROUPING SETS : contrôlés sur la liste de leurs expressions (oracle-grouping.js).
  const empty = emptyGrouping(sql);
  if (empty) return empty;
  const checker = new Checker(flattenGrouping(unwrapGroupBy(withoutNullTreatment(sql))));
  checker.known = known instanceof Set ? known : null;
  checker.schema = typeof schema === "function" ? schema : null;
  return checker.runChecks();
}

// ── Requêtes hiérarchiques : START WITH / CONNECT BY → WITH RECURSIVE ────────
// Un bloc SELECT hiérarchique devient une requête récursive sur les lignes de son FROM (une
// table, ou des tables reliées par JOIN), chacune désignée par les rowid de ses tables :
//   WITH RECURSIVE _hN(_r1…, LEVEL_, _path, _up, <valeurs portées>) AS (
//       SELECT X.rowid…, 1, <segment>, NULL, … FROM <FROM> WHERE <START WITH>
//       UNION ALL
//       SELECT X.rowid…, _p.LEVEL_ + 1, _p._path || '/' || <segment>, _p._path, …
//           FROM <FROM> JOIN _hN _p ON <CONNECT BY : PRIOR e → _p._qK, LEVEL → _p.LEVEL_ + 1>
//           WHERE <valeurs PRIOR absentes du chemin : arrêt sur boucle>
//       ORDER BY _path)                       -- file : parcours en profondeur (Oracle)
//   SELECT <liste> FROM _hN CROSS JOIN <FROM> WHERE X.rowid = _hN._r1 … [AND (<WHERE>)] <suite>
// La requête finale retrouve chaque ligne par ses rowid (CROSS JOIN : dans l'ordre du parcours) :
// colonnes, alias et sous-requêtes corrélées de l'étudiant y gardent leur sens. Le WHERE
// s'applique après la construction de la hiérarchie, comme sous Oracle ; GROUP BY, HAVING,
// ORDER BY et FETCH suivent. Valeurs portées par la récursion : PRIOR e (_qK sur la ligne, _aK
// sur son parent), CONNECT_BY_ROOT e (_rootK), SYS_CONNECT_BY_PATH(e, s) (_sysK) ;
// CONNECT_BY_ISLEAF : aucune ligne de la hiérarchie n'a celle-ci pour parent (_up).
// ORDER SIBLINGS BY : rang de chaque ligne parmi ses frères (_kN), puis chemin des rangs depuis
// la racine (_wN), clé du tri.
// Vue, requête WITH ou table dérivée dans le FROM (sans rowid) : recopiée dans un WITH
// matérialisé _sN_i qui numérote ses lignes ([ora-rid], nom qu'Oracle refuserait sans guillemets, à la place du rowid) et garde le nom ou
// l'alias de la relation ; * et alias.* de la liste doivent alors avoir été développés colonne
// par colonne (expandJoinStars), sinon ils montreraient [ora-rid]. Une vue n'est reconnue que
// par son nom (option views de translateOracle) : sans elle, son nom est lu comme une table.
// Non simulé, laissé tel quel (message « non simulée » d'oracle-run.js) : table d'un autre
// schéma, virgule dans le FROM, sous-requête dans CONNECT BY, CONNECT_BY_ISCYCLE.

class NotSimulated extends Error {}

class Hierarchy extends Checker {
  constructor(sql, views = null) {
    super(sql);
    this.views = views;           // noms des vues (majuscules), ou null
  }

  isHierarchical(sel) {
    return "CONNECT" in sel.clauses && this.isWord(sel.clauses.CONNECT + 1, "BY");
  }

  // Référence de colonne en m, qualifiée ou non (opérande de PRIOR, CONNECT_BY_ROOT) : suivant.
  reference(m, b) {
    const name = (x) => x < b && ["id", "qid"].includes(this.t[x].kind);
    if (!name(m)) throw new NotSimulated();
    if (this.isOp(m + 1, ".") && name(m + 2)) return m + 3;
    const up = this.t[m].upper;
    if (this.t[m].kind === "id" && (KEYWORDS.has(up) || CONSTANTS.has(up) || this.isOp(m + 1, "("))) {
      throw new NotSimulated();
    }
    return m + 1;
  }

  // Relations du FROM, reliées par JOIN (Oracle applique avant CONNECT BY une jointure écrite
  // dans le WHERE) : { name, a, b, copy } ; name les désigne (alias, sinon nom, sinon alias
  // interne d'une table dérivée), [a, b[ est la relation sans son alias, copy dit qu'elle est
  // une vue, une requête WITH ou une table dérivée (recopiée, sans rowid).
  sources(sel, n) {
    const ctes = new Set(this.reading().ctes.map((c) => this.norm(c.name, c.name + 1)));
    return sel.from.map((r, i) => {
      if (r.schema !== null || (i > 0 && !this.isWord(r.start - 1, "JOIN"))) throw new NotSimulated();
      if (r.table === null && !this.isWord(r.open + 1, "SELECT", "WITH")) throw new NotSimulated();
      const bare = r.table === null ? null : unquoteId(this.t[r.table].text).toUpperCase();
      const copy = r.table === null || ctes.has(this.norm(r.table, r.table + 1)) || !!this.views?.has(bare);
      const name = r.alias !== null ? this.t[r.alias].text : r.table !== null ? this.t[r.table].text : `_d${n}_${i + 1}`;
      return { name, a: r.start, b: r.after, copy };
    });
  }

  // Sans opérateur hiérarchique ni LEVEL (FROM, START WITH, argument de SYS_CONNECT_BY_PATH).
  plain(a, b) {
    for (let m = a; m < b; m++) {
      if (this.isWord(m, ...HIER_OPS) || this.isLevel(m)) throw new NotSimulated();
    }
  }

  translateBlock(sel, n) {
    const { k } = sel;
    let { end } = sel;
    const pos = { ...sel.clauses };
    // Dernier membre d'une opération ensembliste : son ORDER BY, FETCH, OFFSET de fin portent
    // sur l'ensemble et restent après la requête traduite.
    const member = k > 0 && (this.isWord(k - 1, ...SET_OPS) || (this.isWord(k - 1, "ALL") && this.isWord(k - 2, "UNION")));
    const outerAt = !member ? Infinity : Math.min(...["ORDER", "FETCH", "OFFSET"]
      .filter((c) => c in pos && !(c === "ORDER" && this.isWord(pos.ORDER + 1, "SIBLINGS"))).map((c) => pos[c]));
    let rest = "";
    if (outerAt < end) {
      rest = this.gap(outerAt - 1, outerAt) + this.src.slice(this.t[outerAt].start, this.t[end - 1].end);
      end = outerAt;
      for (const c of Object.keys(pos)) if (pos[c] >= end) delete pos[c];
    }
    if (!("FROM" in pos) || ("START" in pos && !this.isWord(pos.START + 1, "WITH"))) {
      throw new NotSimulated();
    }
    // Ordre d'Oracle : WHERE, START WITH et CONNECT BY (l'un ou l'autre d'abord), puis le reste ;
    // GROUP BY et HAVING peuvent aussi précéder START WITH et CONNECT BY (hierarchyOrder refuse
    // les autres ordres). Le reste est recopié clause par clause, dans l'ordre du texte.
    const TAIL = ["GROUP", "HAVING", "ORDER", "FETCH", "OFFSET", "LIMIT", "WINDOW"];
    if (pos.WHERE > Math.min(pos.CONNECT, pos.START ?? end)) throw new NotSimulated();
    const sources = this.sources(sel, n);
    const names = sources.map((x) => x.name);
    const copied = sources.some((x) => x.copy);
    // [début, fin[ d'une clause, jusqu'à la clause suivante ou la fin du bloc (sans ce qui en
    // revient à l'opération ensembliste).
    // CONNECT BY répété : Oracle garde le dernier (relevé sous Oracle 23ai) ; les autres ne sont
    // pas appliqués, mais leurs noms sont vérifiés (ORA-00904).
    const connects = sel.connects.filter((p) => p < end);
    const until = (p) => Math.min(end, ...[...Object.values(pos), ...connects].filter((q) => q > p));
    const region = (name, skip) => !(name in pos) ? null : [pos[name] + skip, until(pos[name])];
    const from = region("FROM", 1), start = region("START", 2), where = region("WHERE", 1);
    this.plain(...from);
    // FROM où chaque relation recopiée devient son WITH _sN_i, sous son nom ou son alias.
    let fromText = "", cut = this.t[from[0]].start;
    const copies = [];
    sources.forEach((x, i) => {
      if (!x.copy) return;
      const copy = `_s${n}_${i + 1}`;
      copies.push(`${copy} AS MATERIALIZED (SELECT *, ROW_NUMBER() OVER () AS [ora-rid] FROM ${this.text(x.a, x.b)})`);
      fromText += this.src.slice(cut, this.t[x.a].start) + `${copy} ${x.name}`;
      let at = x.b;
      if (this.isWord(at, "AS")) at++;
      if (at < from[1] && this.t[at].text === x.name) at++;
      cut = this.t[at - 1].end;
    });
    fromText += this.src.slice(cut, this.t[from[1] - 1].end);
    const rid = (i) => `${names[i]}.${sources[i].copy ? "[ora-rid]" : "rowid"}`;
    if (start) this.plain(...start);
    const h = `_h${n}`;
    // Valeurs portées : [clé, texte de l'expression(, séparateur)], numérotées à partir de 1.
    const prior = [], roots = [], paths = [];
    const carry = (list, a, b, more = null) => {
      const key = this.norm(a, b) + (more === null ? "" : `\x1f${more}`);
      const i = list.findIndex(([x]) => x === key);
      return i >= 0 ? i + 1 : list.push([key, this.text(a, b), more]);
    };
    const last = connects.at(-1);
    let [ca, cb] = [last + 2, until(last)];
    const nocycle = this.isWord(ca, "NOCYCLE");
    if (nocycle) ca++;
    const parentRow = (m, b) => {
      if (this.isOp(m, "(") && this.isSubquery(m)) throw new NotSimulated();
      if (this.isWord(m, "PRIOR")) {
        const next = this.reference(m + 1, b);
        return [next, `_p._q${carry(prior, m + 1, next)}`];
      }
      if (this.isLevel(m)) return [m + 1, "(_p.LEVEL_ + 1)"];
      if (this.isWord(m, ...HIER_OPS)) throw new NotSimulated();
      return null;
    };
    let cond = this.replace(ca, cb, parentRow);
    const cycle = prior.length;                    // valeurs de CONNECT BY : celles d'une boucle
    for (const p of connects.slice(0, -1)) {
      const a = p + (this.isWord(p + 2, "NOCYCLE") ? 3 : 2);
      cond = `(${cond}) AND (1 OR (${this.replace(a, until(p), parentRow)}))`;
    }
    const outer = (m, b) => {
      if (this.isWord(m, "PRIOR", "CONNECT_BY_ROOT")) {
        const next = this.reference(m + 1, b);
        return this.isWord(m, "PRIOR")
          ? [next, `${h}._a${carry(prior, m + 1, next)}`]
          : [next, `${h}._root${carry(roots, m + 1, next)}`];
      }
      if (this.isWord(m, "SYS_CONNECT_BY_PATH") && this.isOp(m + 1, "(")) {
        const close = this.matchParen(m + 1, b);
        const args = close === null ? [] : this.splitTop(m + 2, close);
        if (args.length !== 2 || args.some(([x, y]) => x >= y)) throw new NotSimulated();
        this.plain(m + 2, close);
        for (let x = m + 2; x < close; x++) if (this.isWord(x, "SELECT")) throw new NotSimulated();
        return [close + 1, `${h}._sys${carry(paths, ...args[0], this.text(...args[1]))}`];
      }
      if (this.isWord(m, "CONNECT_BY_ISLEAF")) {
        return [m + 1, `(CASE WHEN EXISTS (SELECT 1 FROM ${h} _l${n} WHERE _l${n}._up = ${h}._path) THEN 0 ELSE 1 END)`];
      }
      if (this.isWord(m, ...HIER_OPS)) throw new NotSimulated();
      return this.isLevel(m) ? [m + 1, `${h}.LEVEL_`] : null;
    };
    // * de la liste : les colonnes de la table seule (celles de la hiérarchie sont internes).
    const list = this.replace(k + 1, pos.FROM, (m, b) => {
      // alias.* d'une relation recopiée : il montrerait [ora-rid].
      if (this.isOp(m, "*") && this.isOp(m - 1, ".") && sources.some((x) => x.copy && x.name === this.t[m - 2]?.text)) {
        throw new NotSimulated();
      }
      if (!this.isOp(m, "*") || !(this.isOp(m - 1, ",") || this.isWord(m - 1, "SELECT", "DISTINCT", "UNIQUE", "ALL"))) {
        return outer(m, b);
      }
      if (names.length > 1 || copied) throw new NotSimulated();
      return [m + 1, `${names[0]}.*`];
    });
    const filter = where ? ` AND (${this.replace(...where, outer)})` : "";
    const tailRegions = TAIL.filter((c) => c in pos).sort((a, b) => pos[a] - pos[b])
      .map((c) => [pos[c], region(c, 0)[1]]);
    let tail = "", siblings = null;
    if ("ORDER" in pos && this.isWord(pos.ORDER + 1, "SIBLINGS")) {
      if ("GROUP" in pos || "HAVING" in pos || !this.isWord(pos.ORDER + 2, "BY")) throw new NotSimulated();
      const [oa, ob] = region("ORDER", 3);
      // Position ou alias du SELECT : son expression (la fenêtre de SQLite ne les connaît pas).
      siblings = this.splitTop(oa, ob).map(([x, y]) => {
        const alone = x + 1 === y || this.isWord(x + 1, "ASC", "DESC", "NULLS");
        const item = !alone ? null : this.t[x].kind === "num" ? sel.items[Number(this.t[x].text) - 1]
          : this.t[x].kind === "id" ? sel.items.find(([, , alias]) => alias === this.t[x].upper) : null;
        if (alone && this.t[x].kind === "num" && !item) throw new NotSimulated();
        return item ? `(${this.replace(item[0], item[1], outer)})` +
            (x + 1 < y ? this.gap(x, x + 1) + this.replace(x + 1, y, outer) : "")
          : this.replace(x, y, outer);
      }).join(", ");
      tail = ` ORDER BY _w${n}._op` +
        (ob < end ? ` ${this.replace(ob, end, outer)}` : "");
    } else {
      tail = tailRegions.map(([a, b]) => ` ${this.replace(a, b, outer)}`).join("");
    }
    // Chemin : un segment par ancêtre, rowid (ordre du parcours) puis valeurs lues par PRIOR
    // dans CONNECT BY. Comme Oracle, il y a boucle quand ces valeurs sont celles d'un ancêtre ;
    // sans PRIOR (CONNECT BY LEVEL <= 4), aucune boucle n'est cherchée. Un NUMBER d'Oracle
    // n'a qu'une écriture : un réel entier (1.0, -0.0), gardé par une colonne sans affinité
    // (CREATE TABLE … AS SELECT), est écrit comme l'entier égal, sinon quote() les distingue.
    // CASE imbriqués : ROUND (traduit en ORA_ROUND, qui lève une erreur sur un infini) n'est
    // évalué que sur un réel fini, à l'intérieur des entiers de SQLite (2^63 ≈ 9,22e18).
    const value = (v) => `CASE WHEN typeof(${v}) = 'real' AND ABS(${v}) < 9.2e18 ` +
      `THEN CASE WHEN ${v} = ROUND(${v}) THEN printf('%d', ${v}) ELSE quote(${v}) END ` +
      `ELSE quote(${v}) END`;
    const key = prior.slice(0, cycle).map(([, e]) => `char(31) || ${value(`(${e})`)}`).join(" || ");
    const segment = names.map((x, i) => `printf('%010d', ${rid(i)})`).join(" || ") + (cycle ? ` || ${key}` : "");
    const number = (list, prefix) => list.map((_, i) => `${prefix}${i + 1}`);
    // Boucle sans NOCYCLE : la ligne qui la ferme est gardée (_cy = 1), sans descendants, et
    // la requête lève ORA-01436 comme Oracle ; avec NOCYCLE, elle est écartée.
    const loop = cycle > 0 && !nocycle;
    const looped = `CASE WHEN instr(_p._path || '/', ${key} || '/') = 0 THEN 0 ELSE 1 END`;
    const columns = [...number(names, "_r"), "LEVEL_", "_path", "_up", "_cy", ...number(prior, "_q"),
      ...number(prior, "_a"), ...number(roots, "_root"), ...number(paths, "_sys")];
    const rowids = names.map((x, i) => rid(i));
    const own = prior.map(([, e]) => `(${e})`);
    const base = [...rowids, "1", segment, "NULL", "0", ...own, ...prior.map(() => "NULL"),
      ...roots.map(([, e]) => `(${e})`), ...paths.map(([, e, s]) => `(${s}) || (${e})`)];
    const step = [...rowids, "_p.LEVEL_ + 1", `_p._path || '/' || ${segment}`, "_p._path", loop ? looped : "0", ...own,
      ...number(prior, "_p._q"), ...number(roots, "_p._root"),
      ...paths.map(([, e, s], i) => `_p._sys${i + 1} || (${s}) || (${e})`)];
    const target = names.length === 1 ? fromText : `(${fromText})`;
    // IS : une table absente d'une jointure externe (LEFT, RIGHT, FULL) a un rowid NULL.
    const links = names.map((x, i) => `${rid(i)} IS ${h}._r${i + 1}`).join(" AND ") +
      (loop ? ` AND ${h}._cy = 0 AND ORA_LOOP((SELECT MAX(_cy) FROM ${h}))` : "");
    // Colonnes nommées dans le SELECT de départ : l'ORDER BY de la récursion lit ces noms.
    let ctes = copies.map((c) => `${c}, `).join("") + `${h}(${columns.join(", ")}) AS (SELECT ${base.map((e, i) => `${e} AS ${columns[i]}`).join(", ")} ` +
      `FROM ${fromText}` +
      (start ? ` WHERE ${this.text(...start)}` : "") +
      ` UNION ALL SELECT ${step.join(", ")} FROM ${fromText} JOIN ${h} _p ON ${cond}` +
      (loop ? " WHERE _p._cy = 0" : cycle ? ` WHERE instr(_p._path || '/', ${key} || '/') = 0` : "") +
      " ORDER BY _path)";
    if (siblings !== null) {
      ctes += `, _k${n}(_path, _up, _rk) AS (SELECT ${h}._path, ${h}._up, ROW_NUMBER() OVER ` +
        `(PARTITION BY ${h}._up ORDER BY ${siblings}, ${h}._path) FROM ${h} CROSS JOIN ${target} WHERE ${links})` +
        `, _w${n}(_path, _op) AS (SELECT _path, printf('%06d', _rk) FROM _k${n} WHERE _up IS NULL ` +
        `UNION ALL SELECT _k${n}._path, _w${n}._op || '.' || printf('%06d', _k${n}._rk) ` +
        `FROM _k${n} JOIN _w${n} ON _k${n}._up = _w${n}._path)`;
    }
    const order = siblings === null ? "" : ` JOIN _w${n} ON _w${n}._path = ${h}._path`;
    const final = `SELECT ${list} FROM ${h} CROSS JOIN ${target}${order} WHERE ${links}${filter}${tail}`;
    // WITH doit ouvrir l'instruction : bloc pris dans une opération ensembliste, ou
    // précédé d'un WITH de premier niveau → encapsulé dans une sous-requête.
    const compound = this.isWord(end, ...SET_OPS) || (k > 0 && this.isWord(k - 1, ...SET_OPS)) ||
      (k > 1 && this.isWord(k - 1, "ALL") && this.isWord(k - 2, "UNION"));
    // Requête principale d'un WITH, à tout niveau : son SELECT suit la ) du dernier élément.
    let open = k - 1;
    if (open >= 0 && this.isOp(open, ")")) {
      for (let depth = 0; open >= 0; open--) {
        depth += (this.isOp(open, ")") ? 1 : 0) - (this.isOp(open, "(") ? 1 : 0);
        if (depth === 0) break;
      }
    }
    const afterWith = open > 0 && this.isOp(k - 1, ")") && this.isWord(open - 1, "AS");
    const query = `WITH RECURSIVE ${ctes} ${final}`;
    return (compound || afterWith ? `SELECT * FROM (${query})` : query) + rest;
  }

  rewriteOne(n) {
    const blocks = this.reading().selects.filter((sel) => this.isHierarchical(sel));
    for (const sel of blocks) {
      const { k, end } = sel;
      if (blocks.some((b) => k < b.k && b.k < end)) continue;   // du plus imbriqué vers l'extérieur
      try {
        const text = this.translateBlock(sel, n);
        return this.src.slice(0, this.t[k].start) + text + this.src.slice(this.t[end - 1].end);
      } catch (e) {
        if (!(e instanceof NotSimulated)) throw e;
      }
    }
    return null;
  }
}

// START WITH / CONNECT BY → WITH RECURSIVE. Les formes non prises en charge (voir Hierarchy)
// sont laissées telles quelles.
export function rewriteHierarchical(sql, views = null) {
  for (let n = 1; n < 50; n++) {
    const rewritten = new Hierarchy(sql, views).rewriteOne(n);
    if (rewritten === null) break;
    sql = rewritten;
  }
  return sql;
}

// Reste-t-il une requête hiérarchique non traduite (forme non simulée) dans ce texte traduit ?
export function untranslatedHierarchy(sql) {
  const r = new Rewriter(sql);
  return r.t.some((_, m) => (r.isWord(m, "CONNECT") && r.isWord(m + 1, "BY")) || r.isWord(m, ...HIER_OPS));
}

// ── Agrégats imbriqués : MAX(COUNT(*)) … GROUP BY ─────────────────────────────
// SQLite ne les connaît pas. Le bloc devient
//   SELECT <liste> FROM (SELECT <agrégats intérieurs, colonnes lues> FROM … WHERE … GROUP BY …
//     HAVING …) _gN [OFFSET/FETCH]
// où chaque agrégat intérieur et chaque colonne lue par un agrégat extérieur (une colonne du
// GROUP BY, nestedChecks) devient une colonne _gN_i de la table dérivée : une ligne par
// groupe, que les agrégats extérieurs réduisent à une seule (COUNT(*) compte les groupes).
// L'ORDER BY, sans effet sur une ligne, est retiré ; celui d'une opération ensembliste reste.
class Nested extends Checker {
  translateBlock(sel, n) {
    const { k } = sel;
    let { end } = sel;
    const pos = { ...sel.clauses };
    const member = k > 0 && (this.isWord(k - 1, ...SET_OPS) || (this.isWord(k - 1, "ALL") && this.isWord(k - 2, "UNION")));
    const outerAt = !member ? Infinity : Math.min(...["ORDER", "FETCH", "OFFSET"].filter((c) => c in pos).map((c) => pos[c]));
    let rest = "";
    if (outerAt < end) {
      rest = this.gap(outerAt - 1, outerAt) + this.src.slice(this.t[outerAt].start, this.t[end - 1].end);
      end = outerAt;
      for (const c of Object.keys(pos)) if (pos[c] >= end) delete pos[c];
    }
    const g = `_g${n}`;
    const carried = [];
    const carry = (a, b) => {
      const text = this.text(a, b);
      const i = carried.indexOf(text);
      return `${g}_${i >= 0 ? i + 1 : carried.push(text)}`;
    };
    const subquery = (m, b) => {
      if (!this.isOp(m, "(") || !this.isSubquery(m)) return null;
      const close = this.matchParen(m, b) ?? b - 1;
      return [close + 1, this.text(m, close + 1)];
    };
    const call = (m) => this.t[m].kind === "id" && AGGREGATES.has(this.t[m].upper) && this.isOp(m + 1, "(")
      ? this.matchParen(m + 1, this.t.length) : null;
    // Dans un agrégat extérieur : agrégats intérieurs, colonnes et sous-requêtes (qui ne lisent
    // que des colonnes groupées) passent par la table dérivée, calculés pour chaque groupe.
    const inside = (m, b) => {
      if (this.isOp(m, "(") && this.isSubquery(m)) {
        const close = this.matchParen(m, b) ?? b - 1;
        return [close + 1, carry(m, close + 1)];
      }
      const close = call(m);
      if (close !== null) return [close + 1, carry(m, close + 1)];
      if (!["id", "qid"].includes(this.t[m].kind) || this.isOp(m + 1, "(")) return null;
      const skip = this.notColumn(m, b);
      if (skip !== null) return [skip, this.text(m, skip)];
      const next = this.isOp(m + 1, ".") && m + 2 < b && ["id", "qid"].includes(this.t[m + 2].kind) ? m + 3 : m + 1;
      return [next, carry(m, next)];
    };
    const outer = (m, b) => {
      const sub = subquery(m, b);
      if (sub) return sub;
      const close = call(m);
      if (close === null || this.isWord(close + 1, "OVER")) return null;
      return [close + 1, `${this.text(m, m + 2)}${this.replace(m + 2, close, inside)})`];
    };
    const list = this.replace(k + 1, pos.FROM, outer);
    const innerEnd = Math.min(end, ...["ORDER", "OFFSET", "FETCH"].filter((c) => c in pos).map((c) => pos[c]));
    const limitAt = Math.min(end, ...["OFFSET", "FETCH"].filter((c) => c in pos).map((c) => pos[c]));
    // Sans colonne à porter (agrégat imbriqué dans ORDER BY seulement) : une ligne par groupe.
    const columns = carried.map((text, i) => `${text} AS ${g}_${i + 1}`).join(", ") || "1";
    return `SELECT ${list} FROM (SELECT ${columns} ${this.text(pos.FROM, innerEnd)}) ${g}` +
      (limitAt < end ? ` ${this.text(limitAt, end)}` : "") + rest;
  }

  rewriteOne(n) {
    const blocks = this.reading().selects.filter((sel) => "GROUP" in sel.clauses && "FROM" in sel.clauses &&
      this.nestedAggregates(sel));
    for (const sel of blocks) {
      if (blocks.some((b) => sel.k < b.k && b.k < sel.end)) continue;   // du plus imbriqué vers l'extérieur
      const text = this.translateBlock(sel, n);
      return this.src.slice(0, this.t[sel.k].start) + text + this.src.slice(this.t[sel.end - 1].end);
    }
    return null;
  }
}

export function rewriteNestedAggregates(sql) {
  for (let n = 1; n < 50; n++) {
    const rewritten = new Nested(sql).rewriteOne(n);
    if (rewritten === null) break;
    sql = rewritten;
  }
  return sql;
}

// ── Requêtes entre parenthèses (membres ensemblistes, EXISTS, INSERT, CREATE … AS) ──
// Oracle accepte un membre entre parenthèses (SELECT a FROM t UNION ALL (SELECT a FROM u),
// (SELECT …) MINUS (SELECT …)), une instruction entière entre parenthèses et une requête
// entre parenthèses superflues là où il en attend une : EXISTS ((SELECT …)), WITH w AS
// ((SELECT …)), INSERT INTO t
// [(colonnes)] (SELECT …), CREATE VIEW v [(colonnes)] AS (SELECT …), de même CREATE TABLE ;
// SQLite les refuse. Passe préalable, avant les quantificateurs et la hiérarchie qui doivent
// voir des membres normaux : les parenthèses sont retirées quand le membre est un SELECT simple ;
// s'il porte un ORDER BY, un FETCH, une opération ensembliste ou un WITH, il devient
// SELECT * FROM (…), ce qui garde son regroupement (t MINUS (u MINUS v)) et sa limite ; un
// membre hiérarchique (CONNECT BY) aussi : sans parenthèses, la traduction en WITH RECURSIVE
// prendrait l'ORDER BY et le FETCH de toute l'opération pour les siens.

class QueryMembers extends Rewriter {
  startsQuery(k) {
    if (this.isWord(k, "SELECT", "WITH")) return true;
    return this.isOp(k, "(") && this.startsQuery(k + 1);
  }

  // Source d'un INSERT INTO t [(colonnes)] ou d'un CREATE VIEW|TABLE v [(colonnes)] AS,
  // en k. Une définition de WITH (w AS (SELECT …)) n'en est pas une.
  isSource(k) {
    const as = k > 0 && this.isWord(k - 1, "AS");
    let p = as ? k - 1 : k;
    if (p > 0 && this.isOp(p - 1, ")")) p = this.openOf(p - 1) ?? 0;
    let n = p - 1;
    if (n < 0 || !["id", "qid"].includes(this.t[n].kind)) return false;
    if (n > 1 && this.isOp(n - 1, ".")) n -= 2;
    if (n < 1) return false;
    return as ? this.isWord(n - 1, "VIEW", "TABLE")
      : this.isWord(n - 1, "INTO") && n > 1 && this.isWord(n - 2, "INSERT");
  }

  // « ( » en k ouvrant un membre : après UNION [ALL], INTERSECT, MINUS, EXCEPT ; avant l'un
  // d'eux en tête d'instruction ou juste après « ( » ; instruction entière ; parenthèses
  // superflues sous EXISTS, dans une définition de WITH, ou autour de la source d'un INSERT
  // ou d'un CREATE … AS. Une
  // sous-requête (IN (SELECT …) UNION …, IN ((SELECT …), 2)) n'en est pas un.
  // Renvoie [a, b, m, simple] : contenu [a, b) sans parenthèses superflues, « ) » en m.
  member(k, j) {
    if (!this.isOp(k, "(") || !this.startsQuery(k + 1)) return null;
    const m = this.matchParen(k, j);
    if (m === null) return null;
    const statement = k === 0 || this.isOp(k - 1, ";");
    const afterSetOp = k > 0 && (this.isWord(k - 1, ...SET_OPS) ||
      (k > 1 && this.isWord(k - 1, "ALL") && this.isWord(k - 2, "UNION")));
    const beforeSetOp = (statement || this.isOp(k - 1, "(")) && this.isWord(m + 1, ...SET_OPS);
    // EXISTS ((SELECT …)) ; WITH w AS ((SELECT …)) : AS ( n'ouvre qu'une définition de WITH,
    // la source d'un CREATE … AS ((…)) étant déjà traitée comme membre.
    const doubled = k > 1 && this.isOp(k - 1, "(") && this.isWord(k - 2, "EXISTS", "AS") &&
      this.isOp(m + 1, ")");
    if (!(statement || afterSetOp || beforeSetOp || doubled || this.isSource(k))) return null;
    let a = k + 1, b = m;
    while (this.isOp(a, "(") && this.matchParen(a, b) === b - 1) { a++; b--; }
    let simple = this.isWord(a, "SELECT"), depth = 0;
    for (let p = a; p < b && simple; p++) {
      if (this.isOp(p, "(")) depth++;
      else if (this.isOp(p, ")")) depth--;
      else if (depth === 0 && (this.isWord(p, ...SET_OPS, "FETCH", "OFFSET", "LIMIT") ||
          (this.isWord(p, "ORDER", "CONNECT") && this.isWord(p + 1, "BY")) ||
          (this.isWord(p, "START") && this.isWord(p + 1, "WITH")))) simple = false;
    }
    return [a, b, m, simple];
  }

  normalize(i, j) {
    let out = "", k = i;
    while (k < j) {
      if (k > i) out += this.gap(k - 1, k);
      const span = this.member(k, j);
      if (span === null) {
        out += this.t[k].text;
        k++;
      } else {
        const [a, b, m, simple] = span;
        const body = this.normalize(a, b);
        out += simple ? body : `SELECT * FROM (${body})`;
        k = m + 1;
      }
    }
    return out;
  }

  run() {
    if (this.t.length === 0) return this.src;
    return this.src.slice(0, this.t[0].start) + this.normalize(0, this.t.length) +
      this.src.slice(this.t[this.t.length - 1].end);
  }
}

export function rewriteQueryMembers(sql) {
  return new QueryMembers(sql).run();
}

export function rewriteOracleSyntax(sql) {
  return new Rewriter(sql).run();
}

// views : noms des vues de la base, en majuscules (Set), pour CONNECT BY sur une vue.
export function translateOracle(sql, { views = null } = {}) {
  sql = joinOperators(sql);
  return rewriteOracleSyntax(rewriteNestedAggregates(rewriteHierarchical(rewriteQuantifiers(
    rewriteScalarSubqueries(rewriteQueryMembers(rewriteDropPrefixed(rewriteAnalytic(rewriteRecursive(rewriteGrouping(unwrapGroupBy(rewriteClauseOrder(rewriteCommaJoins(rewriteNestedJoins(quoteAliasWords(rewriteNullTreatment(rewriteDoubledParens(sql)))))))))))))), views)));
}

// Alias de colonne ou de table et noms de WITH qu'Oracle admet mais qui sont des mots-clés de
// SQLite (LIMIT, WINDOW, FIRST… : ALIAS_WORDS) : écrits [MOT] pour SQLite, à leur déclaration et
// là où ils sont cités (ORDER BY alias, alias.colonne, FROM nom du WITH). Les en-têtes viennent
// du texte de l'étudiant.
function quoteAliasWords(sql) {
  const r = new Rewriter(sql);
  const t = r.t;
  const word = (m) => r.word(m);
  if (!t.some((_, m) => ALIAS_WORDS.has(word(m)))) return sql;
  const q = r.reading();
  const marks = new Set();
  const ctes = new Set();
  for (const c of q.ctes) {
    if (ALIAS_WORDS.has(word(c.name))) { marks.add(c.name); ctes.add(word(c.name)); }
  }
  for (const sel of q.selects) {
    const columns = new Set(), tables = new Set();
    for (const [, e, alias] of sel.items) {
      if (!alias) continue;
      const m = r.isWord(e, "AS") ? e + 1 : e;
      if (ALIAS_WORDS.has(word(m))) { marks.add(m); columns.add(word(m)); }
    }
    for (const item of sel.from) {
      if (item.alias !== null && ALIAS_WORDS.has(word(item.alias))) { marks.add(item.alias); tables.add(word(item.alias)); }
      if (item.table !== null && item.schema === null && ctes.has(word(item.table))) {
        marks.add(item.table);
        if (item.alias === null) tables.add(word(item.table));
      }
    }
    for (let m = sel.k; m < sel.end; m++) {
      if (tables.has(word(m)) && r.isOp(m + 1, ".")) marks.add(m);
    }
    const order = sel.region("ORDER", 2);
    if (order && columns.size) {
      for (const [s, e] of r.splitTop(...order)) if (columns.has(word(s)) && (e - s === 1 || r.isWord(s + 1, "ASC", "DESC", "NULLS"))) marks.add(s);
    }
  }
  if (!marks.size) return sql;
  let out = "", at = 0;
  for (const m of [...marks].sort((a, b) => a - b)) {
    out += sql.slice(at, t[m].start) + `[${word(m)}]`;
    at = t[m].end;
  }
  return out + sql.slice(at);
}

// DROP TABLE|VIEW IF EXISTS S.T : la page n'a pas d'autre schéma, Oracle ne fait rien.
// L'instruction (avec CASCADE CONSTRAINTS, et PURGE pour une table) devient une instruction
// sans effet ni résultat : aucun DROP n'atteint SQLite, où main.T supprimerait T (main est son
// schéma) et "S.T" un objet ainsi nommé ; en dernière position, comme un DROP, rien ne
// s'affiche. Une suite invalide est laissée telle quelle : SQLite la refuse.
const NO_OP = 'SAVEPOINT "ora-noop"; RELEASE "ora-noop"';
function rewriteDropPrefixed(sql) {
  const r = new Rewriter(sql);
  const t = r.t;
  const up = (m) => (m < t.length && t[m].kind === "id" ? t[m].upper : "");
  const isName = (m) => m < t.length && (t[m].kind === "id" || t[m].kind === "qid");
  let out = "";
  let last = 0;
  for (let m = 0; m < t.length; m++) {
    if (up(m) !== "DROP" || !(m === 0 || r.isOp(m - 1, ";")) || !["TABLE", "VIEW"].includes(up(m + 1)) ||
        up(m + 2) !== "IF" || up(m + 3) !== "EXISTS" || !isName(m + 4) || !r.isOp(m + 5, ".") ||
        !isName(m + 6)) continue;
    let e = m + 7;
    if (up(e) === "CASCADE" && up(e + 1) === "CONSTRAINTS") e += 2;
    if (up(m + 1) === "TABLE" && up(e) === "PURGE") e++;
    if (e < t.length && !r.isOp(e, ";")) continue;
    out += sql.slice(last, t[m].start) + NO_OP;
    last = t[e - 1].end;
    m = e - 1;
  }
  return out + sql.slice(last);
}

// ── Sous-requêtes scalaires : ORA-01427 ──────────────────────────────────────
// Oracle refuse une sous-requête qui renvoie plusieurs lignes là où une seule valeur est
// attendue (comparaison, opérande, élément du SELECT, argument de fonction, SET, VALUES) ;
// SQLite garde la première ligne. Chacune devient
//   (WITH [ora-01427 #N]([ora-01427]) AS (<sous-requête>)
//    SELECT [ora-01427] FROM [ora-01427 #N] WHERE ORA_SINGLE((SELECT COUNT(*) FROM [ora-01427 #N])))
// ORA_SINGLE lève ORA-01427 au-delà d'une ligne ; sans ligne, la valeur est NULL, comme sous Oracle.
// La valeur reste la colonne elle-même : son affinité est conservée (une fonction la perdrait, et
// « texte = nombre » changerait de résultat). La liste de colonnes du CTE évite de toucher au
// SELECT de l'étudiant (alias, UNION, WITH) ; si la requête contient déjà « ora-01427 # » (casse
// ignorée), le nom prend un suffixe (ora-01427_ #N…) pour ne masquer aucun CTE de l'étudiant.
// Une sous-requête de plusieurs colonnes, ou comparée à une liste (a, b) (virgule au premier
// niveau, pas un appel de fonction), n'est pas enveloppée : SET (a, b) = (SELECT a, b …) ; dans
// une condition (WHERE, HAVING, ON), (a, b) = | <> | != (<sous-requête>) devient
//   ((a, b) = (<sous-requête>) AND ORA_SINGLE((SELECT COUNT(*) FROM (<sous-requête>))))
// (même valeur de vérité, NULL compris) et lève aussi ORA-01427 au-delà d'une ligne ; SQLite
// refuse une sous-requête enveloppée (WITH, FROM) dans la comparaison du WHERE d'un UPDATE ou
// d'un DELETE. Une sous-requête qui en contient une autre n'est pas contrôlée.
// Une sous-requête qui ne renvoie qu'une ligne par construction (un seul agrégat, sans
// GROUP BY ni opérateur ensembliste) n'est pas enveloppée.

const SCALAR_OPS = ["=", "<>", "!=", "<", "<=", ">", ">=", "+", "-", "*", "/", "||", "%"];
// Mots qui précèdent une valeur (BETWEEN … AND …, CASE (…) WHEN, ORDER BY (…)) ou la suivent.
const SCALAR_BEFORE = ["SELECT", "DISTINCT", "THEN", "ELSE", "WHEN", "CASE", "BETWEEN", "AND", "OR", "NOT", "BY", "HAVING", "WHERE", "ON"];
const SCALAR_AFTER = ["IS", "BETWEEN", "IN", "NOT", "LIKE", "WHEN", "THEN", "ELSE", "END", "AND", "OR"];
const CTE = "[ora-01427";
const NOT_SCALAR = ["IN", "EXISTS", "ANY", "ALL", "SOME", "FROM", "JOIN", "AS", "UNION", "INTERSECT",
  "MINUS", "EXCEPT", "INTO", "TABLE", "VIEW", "LATERAL", "USING"];
export const SINGLE_ROW_ERROR = "ORA-01427: single-row subquery returns more than one row - la sous-requête " +
  "doit renvoyer au plus une ligne ici (comparaison par =, <, >…, ou valeur d'une colonne) : pour comparer à " +
  "plusieurs valeurs, utilisez IN (ou = ANY, > ALL…) ; sinon, restreignez-la (condition plus précise, agrégat)";

class Scalar extends Rewriter {
  // Une seule ligne par construction : requête d'agrégat sans GROUP BY ni opérateur ensembliste
  // (SELECT MAX(x) …, SELECT CASE WHEN COUNT(*) = 0 … END … : checkOracle refuse déjà une colonne
  // non agrégée à côté d'un agrégat).
  singleRow(a, b) {
    // WITH … AS (…)[, …] SELECT … : on juge le SELECT final (comparaison quantifiée réécrite
    // par sql-quantifiers.js en WITH q_(q_) AS (…) SELECT CASE … MAX(q_) … FROM q_).
    if (this.word(a) === "WITH") {
      let m = a + 1;
      if (this.word(m) === "RECURSIVE") m++;
      for (;;) {
        m++;                                              // nom
        if (this.isOp(m, "(")) {                          // liste de colonnes
          m = this.matchParen(m, b);
          if (m === null) return false;
          m++;
        }
        if (this.word(m) !== "AS" || !this.isOp(m + 1, "(")) return false;
        m = this.matchParen(m + 1, b);
        if (m === null) return false;
        m++;
        if (!this.isOp(m, ",")) break;
        m++;
      }
      a = m;
    }
    if (this.word(a) !== "SELECT") return false;
    const sel = this.selectAt(a);
    if (sel.end < b || "GROUP" in sel.clauses || "CONNECT" in sel.clauses) return false;
    const from = sel.clauses.FROM ?? b;
    // Un agrégat dans la liste du SELECT, hors sous-requête.
    const nested = [];
    for (let m = a + 1; m < from; m++) {
      if (this.isOp(m, "(")) nested.push(["SELECT", "WITH"].includes(this.word(m + 1)));
      else if (this.isOp(m, ")")) nested.pop();
      else if (!nested.includes(true) && AGGREGATES.has(this.word(m) ?? "") && this.isOp(m + 1, "(") &&
               !this.isWord(this.matchParen(m + 1, from) + 1, "OVER")) return true;
    }
    return false;
  }

  // (a, b) : liste de valeurs entre parenthèses (virgule au premier niveau), ni appel de fonction,
  // ni sous-requête (FROM t, u ; ORDER BY a, b).
  tuple(open, close) {
    if (open === null || close === null || ["SELECT", "WITH"].includes(this.word(open + 1))) return false;
    const before = open > 0 ? this.t[open - 1] : null;
    if (before !== null && before.kind === "id" && !KEYWORDS.has(before.upper)) return false;
    let depth = 0;
    for (let m = open + 1; m < close; m++) {
      if (this.isOp(m, "(")) depth++;
      else if (this.isOp(m, ")")) depth--;
      else if (depth === 0 && this.isOp(m, ",")) return true;
    }
    return false;
  }

  // Nombre de colonnes du SELECT d'une sous-requête simple (a .. b), 1 si inconnu.
  columns(a, b) {
    if (this.word(a) !== "SELECT") return 1;
    const sel = this.selectAt(a);
    return this.splitTop(a + 1, sel.clauses.FROM ?? sel.end).length;
  }

  rewrite() {
    const t = this.t;
    const inserts = [];
    // Nom des CTE générés : absent du texte de l'étudiant (SQLite ignore la casse des noms).
    const lower = this.src.toLowerCase();
    let tag = "ora-01427";
    while (lower.includes(`${tag} #`)) tag += "_";
    const stack = [{ clause: null, call: false }];
    let n = 0;
    for (let k = 0; k < t.length; k++) {
      const top = stack[stack.length - 1];
      const w = this.word(k);
      if (["SELECT", "SET", "VALUES", "WHERE", "HAVING", "ON", "FROM", "ORDER", "GROUP"].includes(w)) top.clause = w;
      if (this.isOp(k, ")")) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      if (!this.isOp(k, "(")) continue;
      const prev = k > 0 ? t[k - 1] : null;
      const prevWord = this.word(k - 1);
      const call = prev !== null && prev.kind === "id" && !KEYWORDS.has(prevWord) && !NOT_SCALAR.includes(prevWord);
      // Position d'argument de TRIM : après son FROM ou son mode, ou dans une parenthèse de
      // groupement qui y figure (FROM ((SELECT …))) ; la sous-requête y est une valeur.
      const trimArg = (top.trim && ["FROM", "LEADING", "TRAILING", "BOTH"].includes(prevWord)) ||
        (top.trimArg && this.isOp(k - 1, "("));
      stack.push({ clause: top.clause, call, trim: prevWord === "TRIM" && this.trimCall(k - 1), trimArg });
      if (!["SELECT", "WITH"].includes(this.word(k + 1))) continue;
      if (this.word(k + 1) === "WITH" && (t[k + 2]?.text ?? "").startsWith(CTE)) continue;   // déjà enveloppée
      const close = this.matchParen(k, t.length);
      if (close === null || prev === null) continue;
      // SELECT ALL (…) est un élément du SELECT ; UNION ALL (…), > ALL (…) ne le sont pas.
      const selectAll = prevWord === "ALL" && this.word(k - 2) === "SELECT";
      if (NOT_SCALAR.includes(prevWord) && !selectAll && !trimArg) continue;
      // (a, b) = (SELECT a, b …) : plusieurs colonnes ; enveloppée dans une condition.
      const tupleBefore = this.isOp(k - 1, "=", "<>", "!=") && this.isOp(k - 2, ")") && this.tuple(this.openOf(k - 2), k - 2);
      const tupleAfter = this.isOp(close + 1, "=", "<>", "!=") && this.isOp(close + 2, "(") &&
        this.tuple(close + 2, this.matchParen(close + 2, t.length));
      if (tupleBefore || tupleAfter) {
        if (!["WHERE", "HAVING", "ON"].includes(top.clause) || this.singleRow(k + 1, close)) continue;
        let nested = false;
        for (let m = k + 1; m < close && !nested; m++) nested = this.isOp(m, "(") && ["SELECT", "WITH"].includes(this.word(m + 1));
        const start = tupleBefore ? this.openOf(k - 2) : k;
        const end = tupleBefore ? close : this.matchParen(close + 2, t.length);
        if (nested || start === null || end === null ||
            (this.word(end + 1) === "AND" && this.word(end + 2) === "ORA_SINGLE")) continue;   // déjà contrôlée
        const sub = this.src.slice(t[k].start, t[close].end);
        inserts.push([t[start].start, "("]);
        inserts.push([t[end].end, ` AND ORA_SINGLE((SELECT COUNT(*) FROM ${sub})))`]);
        continue;
      }
      if (this.columns(k + 1, close) > 1) continue;
      const next = close + 1 < t.length ? t[close + 1] : null;
      const opBefore = prev.kind === "op" && SCALAR_OPS.includes(prev.text);
      const opAfter = next !== null && ((next.kind === "op" && SCALAR_OPS.includes(next.text)) ||
        SCALAR_AFTER.includes(this.word(close + 1)));
      const inList = SCALAR_BEFORE.includes(prevWord) || selectAll || trimArg ||
        (this.isOp(k - 1, ",", "(") && (top.call || ["SELECT", "SET", "VALUES", "ORDER"].includes(top.clause)));
      if (!(opBefore || opAfter || inList)) continue;
      if (this.singleRow(k + 1, close)) continue;
      n++;
      const cte = `[${tag} #${n}]`;
      inserts.push([t[k].end, `WITH ${cte}([ora-01427]) AS (`]);
      inserts.push([t[close].start, `) SELECT [ora-01427] FROM ${cte} WHERE ORA_SINGLE((SELECT COUNT(*) FROM ${cte}))`]);
    }
    let out = this.src;
    for (const [pos, text] of inserts.sort((x, y) => y[0] - x[0])) out = out.slice(0, pos) + text + out.slice(pos);
    return out;
  }
}

export function rewriteScalarSubqueries(sql) {
  return /\(/.test(sql) && /\b(SELECT|WITH)\b/i.test(sql) ? new Scalar(sql).rewrite() : sql;
}

// En-tête d'une colonne calculée : SQLite le tire du texte exécuté ; on y retire l'enveloppe
// pour montrer la sous-requête écrite par l'étudiant.
const SCALAR_HEAD = /WITH \[ora-01427_* #\d+\]\(\[ora-01427\]\) AS \(|\) SELECT \[ora-01427\] FROM \[ora-01427_* #\d+\] WHERE ORA_SINGLE\(\(SELECT COUNT\(\*\) FROM \[ora-01427_* #\d+\]\)\)/g;
export function scalarHeader(name) {
  return name.includes(CTE) ? name.replace(SCALAR_HEAD, "") : name;
}

// Message d'erreur de SQLite → celui de la requête écrite, sans le nom de l'enveloppe (il peut
// venir du SQL d'une vue, traduit à sa création). written : texte de l'étudiant ; un nom qu'il y
// a écrit lui-même (CTE "ora-01427 #1") reste cité.
// (Limite : si l'étudiant écrit le nom même de l'enveloppe d'une vue qu'il lit, un message venu de
// cette vue le cite tel quel.)
const SCALAR_NAME = /\[?(ora-01427_* #\d+)\]?/g;
export function scalarMessage(message, written = "") {
  if (!message.includes("ora-01427")) return message;
  const own = (name) => (written ?? "").toLowerCase().includes(name);
  const m = /^table (ora-01427_* #\d+) has (\d+) values for 1 columns$/.exec(message);
  if (m && !own(m[1])) return `sub-select returns ${m[2]} columns - expected 1`;
  return message.replace(SCALAR_NAME, (all, name) => (own(name) ? all : "subquery"));
}

// ── En-têtes des colonnes ────────────────────────────────────────────────────
// SQLite nomme une colonne calculée d'après le texte exécuté, donc traduit (ORA_NVL(a, 0),
// ORA_ADD(a, 1), LEVEL_). Oracle (relevé sous 23ai avec DBMS_SQL.DESCRIBE_COLUMNS2) la
// nomme d'après la requête écrite :
//   - alias : en majuscules, sauf entre guillemets (tel quel) : nom x → X, a "x" → x ;
//   - colonne seule, qualifiée ou non : son nom, en majuscules sauf entre guillemets
//     (t.numPil → NUMPIL, "T".a → A, LEVEL → LEVEL) ;
//   - * ou t.* : les colonnes de la table, en majuscules (identifiants sans guillemets) ;
//   - toute autre expression : son texte, commentaires compris, sans aucun blanc (même
//     dans une chaîne) et en majuscules (même une chaîne ou un identifiant entre
//     guillemets) : nvl(a, 0) → NVL(A,0), 'Abc  d' → 'ABCD', t."low"+1 → T."LOW"+1.
// Seul le premier SELECT d'une union nomme les colonnes. oracleHeaders(sql, names) applique
// ces règles à la dernière instruction de `sql` (texte de l'étudiant) ; `names` (noms donnés
// par SQLite) sert pour les * et, si la requête n'est pas lue avec certitude (nombre de
// colonnes différent), pour tout le résultat, sans l'enveloppe ORA-01427 (scalarHeader).
// Les empreintes (canon.js) ignorent les noms : rien n'y change.

// Identifiant tel qu'Oracle le nomme : en majuscules, sauf entre guillemets (ou crochets,
// accents graves : forme traduite pour SQLite, voir bracket).
function unquoteId(text) {
  if (text.startsWith('"')) return text.slice(1, -1).replace(/""/g, '"');
  if (text.startsWith("[") || text.startsWith("`")) return text.slice(1, -1);
  return text.toUpperCase();
}
// Mots qui, avant un identifiant final, en font un opérande et non un alias : PRIOR nom.
const PREFIX_WORDS = ["PRIOR", "CONNECT_BY_ROOT"];
const JOIN_WORDS = ["JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS"];

class Headers extends Checker {
  constructor(sql, columnsOf) {
    super(sql);
    this.columnsOf = columnsOf;   // nom de table ou de vue → noms de ses colonnes, ou null
    this.ctes = new Map();        // nom (majuscules) → () => en-têtes, ou null
  }

  // Requête qui commence au jeton k (WITH, parenthèses ouvrantes) : position de son SELECT.
  // Les CTE rencontrés sont notés dans this.ctes.
  queryStart(k) {
    if (this.isWord(k, "WITH")) {
      k++;
      if (this.isWord(k, "RECURSIVE")) k++;
      for (;;) {
        if (k >= this.t.length || !["id", "qid"].includes(this.t[k].kind)) return null;
        const name = unquoteId(this.t[k].text);
        let m = k + 1, list = null;
        if (this.isOp(m, "(")) {
          const close = this.matchParen(m, this.t.length);
          if (close === null) return null;
          list = this.splitTop(m + 1, close).map(([x, y]) => (y === x + 1 ? unquoteId(this.t[x].text) : null));
          m = close + 1;
        }
        if (!this.isWord(m, "AS") || !this.isOp(m + 1, "(")) return null;
        const close = this.matchParen(m + 1, this.t.length);
        if (close === null) return null;
        const body = m + 2;
        k = close + 1;
        // SEARCH … SET o, CYCLE … SET c TO v DEFAULT v d'un élément récursif : colonnes o, c ajoutées.
        const recursive = this.t.slice(body, close).some(({ kind, text: x }) => ["id", "qid"].includes(kind) && unquoteId(x) === name);
        while (list && this.isWord(k, "SEARCH", "CYCLE")) {
          let set = k;
          while (set < this.t.length && !this.isWord(set, "SET")) set++;
          if (set + 1 >= this.t.length) return null;
          if (recursive) list = [...list, unquoteId(this.t[set + 1].text)];
          k = this.isWord(k, "CYCLE") ? set + 6 : set + 2;
        }
        this.ctes.set(name, list && !list.includes(null) ? () => list : () => this.query(body));
        if (!this.isOp(k, ",")) break;
        k++;
      }
    }
    while (this.isOp(k, "(")) k++;
    return this.isWord(k, "SELECT") ? k : null;
  }

  query(k) {
    const at = this.queryStart(k);
    return at === null ? null : this.select(at);
  }

  // Éléments du SELECT au jeton k : [[début, fin], …] et position de la fin de la liste.
  items(k) {
    const sel = this.selectAt(k);
    const stop = sel.first;
    let a = k + 1;
    if (this.isWord(a, "DISTINCT", "UNIQUE", "ALL")) a++;
    if (a >= stop) return null;
    const items = this.splitTop(a, stop);
    if (items.some(([s, e]) => s >= e)) return null;
    return { items, from: sel.region("FROM") };
  }

  isStar([s, e]) {
    return this.isOp(e - 1, "*") && (e - s === 1 || this.isOp(e - 2, "."));
  }

  // Sources du FROM : [{ names: [nom, alias…], headers: () => en-têtes | null }], ou null si
  // la liste n'est pas lue avec certitude (NATURAL, USING : colonnes fusionnées).
  sources([a, b]) {
    const out = [];
    let m = a;
    while (m < b) {
      while (m < b && (this.isOp(m, ",") || this.isWord(m, ...JOIN_WORDS))) m++;
      if (m >= b) break;
      if (this.isWord(m, "NATURAL", "USING", "LATERAL")) return null;
      let headers, names = [];
      if (this.isOp(m, "(")) {
        const close = this.matchParen(m, b);
        if (close === null) return null;
        const inner = m + 1;
        headers = () => this.query(inner);
        m = close + 1;
      } else if (["id", "qid"].includes(this.t[m].kind)) {
        while (this.isOp(m + 1, ".") && ["id", "qid"].includes(this.t[m + 2]?.kind)) m += 2;
        const name = unquoteId(this.t[m].text);
        names.push(name);
        const cte = this.ctes.get(name);
        headers = cte ?? (() => this.columnsOf?.(name) ?? null);
        m++;
      } else {
        return null;
      }
      if (this.isWord(m, "AS")) m++;
      if (m < b && ["id", "qid"].includes(this.t[m].kind) && !this.isWord(m, "ON", ...JOIN_WORDS, "NATURAL", "USING")) {
        names.push(unquoteId(this.t[m].text));
        m++;
      }
      out.push({ names, headers });
      // Condition de jointure : jusqu'à la source suivante.
      if (this.isWord(m, "USING", "NATURAL")) return null;
      if (this.isWord(m, "ON")) {
        let depth = 0;
        for (m++; m < b; m++) {
          if (this.isOp(m, "(")) depth++;
          else if (this.isOp(m, ")")) depth--;
          else if (depth === 0 && (this.isOp(m, ",") || this.isWord(m, ...JOIN_WORDS, "NATURAL"))) break;
        }
      } else if (m < b && !this.isOp(m, ",") && !this.isWord(m, ...JOIN_WORDS, "NATURAL")) {
        return null;
      }
    }
    return out;
  }

  // Colonnes de * pour le FROM [a, b[, dans l'ordre d'Oracle : { cols: [{ name, expr, source,
  // merged }], fused, aliases }, ou null si une relation n'est pas lue avec certitude. Chaque
  // jointure donne d'abord ses colonnes fusionnées (ordre de USING, ou de la gauche pour NATURAL),
  // puis le reste de la gauche, puis le reste de la droite ; fused : une jointure USING ou NATURAL
  // a été lue. expr : expression qui rend la colonne ; source : relation (alias, sinon nom) dont
  // elle a le type, la droite pour une colonne fusionnée, la gauche après LEFT JOIN ;
  // full : l'autre relation d'une colonne fusionnée par FULL JOIN. aliases :
  // [[« ) » d'une table dérivée sans alias, alias interne qu'elle doit recevoir]].
  joinColumns([a, b]) {
    const isName = (m) => m < b && ["id", "qid"].includes(this.t[m].kind) &&
      !this.isWord(m, "ON", "USING", "NATURAL", "LATERAL", "AS", ...JOIN_WORDS);
    let fused = false;
    const aliases = [];
    // Relation, table dérivée ou jointure entre parenthèses en m : { cols, next }.
    const operand = (m) => {
      let names, qualifier = null, next;
      if (this.isOp(m, "(")) {
        const close = this.matchParen(m, b);
        if (close === null) return null;
        next = close + 1;
        if (!this.isWord(m + 1, "SELECT", "WITH")) {
          const group = this.joinColumns([m + 1, close]);
          if (!group || isName(next)) return null;
          fused ||= group.fused;
          aliases.push(...group.aliases);
          return { cols: group.cols, next };
        }
        names = this.query(m + 1);
      } else if (isName(m)) {
        while (this.isOp(m + 1, ".") && isName(m + 2)) m += 2;
        const name = unquoteId(this.t[m].text);
        const cte = this.ctes.get(name);
        names = cte ? cte() : this.columnsOf?.(name) ?? null;
        qualifier = this.t[m].text;
        next = m + 1;
      } else return null;
      if (isName(next)) qualifier = this.t[next++].text;
      else if (qualifier === null) aliases.push([next - 1, qualifier = `"ora_d${m}"`]);
      if (!names || new Set(names).size !== names.length || names.some((n) => n.includes('"'))) return null;
      const cols = names.map((name) => ({
        name, expr: `${qualifier}."${name}"`, source: unquoteId(qualifier), merged: false,
      }));
      return { cols, next };
    };
    const out = [];
    let m = a;
    while (m < b) {
      const first = operand(m);
      if (!first) return null;
      let left = first.cols;
      m = first.next;
      while (m < b && !this.isOp(m, ",")) {
        const from = m;
        while (m < b && this.isWord(m, "NATURAL", ...JOIN_WORDS)) m++;
        if (m === from || !this.isWord(m - 1, "JOIN")) return null;
        // Mots de cette jointure, pas ceux d'une jointure entre parenthèses de son opérande.
        const words = this.t.slice(from, m).map(({ upper }) => upper);
        const has = (w) => words.includes(w);
        const right = operand(m);
        if (!right) return null;
        m = right.next;
        const count = (cols, name) => cols.filter((c) => c.name === name).length;
        let common = [];
        if (has("NATURAL")) {
          fused = true;
          common = [...new Set(left.map((c) => c.name))].filter((n) => count(right.cols, n));
        } else if (this.isWord(m, "USING")) {
          const close = this.isOp(m + 1, "(") ? this.matchParen(m + 1, b) : null;
          if (close === null) return null;
          fused = true;
          common = this.splitTop(m + 2, close).map(([x, y]) => (y === x + 1 ? unquoteId(this.t[x].text) : null));
          m = close + 1;
        } else if (this.isWord(m, "ON")) {
          let depth = 0;
          for (m++; m < b; m++) {
            if (this.isOp(m, "(")) depth++;
            else if (this.isOp(m, ")")) depth--;
            else if (depth === 0 && (this.isOp(m, ",") || this.isWord(m, "NATURAL", ...JOIN_WORDS))) break;
          }
        } else if (!has("CROSS")) return null;
        // Colonne commune absente ou en double : Oracle refuse ou SQLite joint autrement.
        if (common.some((n) => count(left, n) !== 1 || count(right.cols, n) !== 1)) return null;
        const merged = common.map((name) => {
          const l = left.find((c) => c.name === name), r = right.cols.find((c) => c.name === name);
          const expr = has("FULL") ? `COALESCE(${l.expr}, ${r.expr})` : has("RIGHT") ? r.expr : l.expr;
          // Déjà fusionnée par FULL JOIN : elle reste calculée dans les jointures suivantes.
          const from = has("LEFT") ? l : r;
          return { name, expr, source: from.source, merged: true, full: has("FULL") ? l.source : from.full ?? null };
        });
        const rest = (cols) => cols.filter((c) => !common.includes(c.name));
        left = [...merged, ...rest(left), ...rest(right.cols)];
      }
      out.push(...left);
      if (m < b) { m++; if (m >= b) return null; }
    }
    return { cols: out, fused, aliases };
  }

  // * d'un SELECT dont le FROM a une jointure USING ou NATURAL, écrit colonne par colonne dans
  // l'ordre d'Oracle (SQLite laisse la colonne fusionnée à sa place dans la table de gauche).
  // Requête hiérarchique (CONNECT BY) : * et alias.* aussi, car sa traduction recopie une vue,
  // une requête WITH ou une table dérivée avec une colonne de plus ([ora-rid], Hierarchy).
  // Une liste qui n'est pas sûre reste *.
  expandStars() {
    for (const cte of this.reading().ctes) {
      if (this.isWord(cte.name - 1, "WITH")) this.queryStart(cte.name - 1);
    }
    const edits = [];
    for (const { k } of this.reading().selects) {
      const list = this.items(k);
      if (!list?.from) continue;
      const sel = this.selectAt(k);
      const hierarchical = "CONNECT" in sel.clauses && this.isWord(sel.clauses.CONNECT + 1, "BY");
      const stars = list.items.filter(([s, e]) => e - s === 1 && this.isOp(s, "*"));
      const qualified = !hierarchical ? [] : list.items.filter(([s, e]) => e - s === 3 && this.isOp(e - 1, "*") &&
        this.isOp(e - 2, ".") && ["id", "qid"].includes(this.t[s].kind));
      if (!stars.length && !qualified.length) continue;
      const found = this.joinColumns(list.from);
      if (!found || (!found.fused && !hierarchical)) continue;
      for (const [s, e] of qualified) {
        const name = unquoteId(this.t[s].text);
        const cols = found.cols.filter((c) => !c.merged && c.source.toUpperCase() === name.toUpperCase());
        if (cols.length) edits.push([this.t[s].start, this.t[e - 1].end, cols.map((c) => c.expr).join(", ")]);
      }
      if (!stars.length) {
        for (const [close, alias] of found.aliases) edits.push([this.t[close].end, this.t[close].end, ` ${alias}`]);
        continue;
      }
      const single = (c) => found.cols.filter((x) => x.name.toUpperCase() === c.name.toUpperCase()).length === 1;
      // Fusionnée et seule de son nom : SQLite la lit sans qualificatif, comme Oracle.
      const text = found.cols.map((c) => (c.merged ? `${single(c) ? `"${c.name}"` : c.expr} AS "${c.name}"` : c.expr)).join(", ");
      for (const [s] of stars) edits.push([this.t[s].start, this.t[s].end, text]);
      for (const [close, alias] of found.aliases) edits.push([this.t[close].end, this.t[close].end, ` ${alias}`]);
    }
    let out = "", at = 0;
    for (const [from, to, text] of edits.sort((x, y) => x[0] - y[0])) {
      out += this.src.slice(at, from) + text;
      at = to;
    }
    return out + this.src.slice(at);
  }

  // En-têtes du SELECT au jeton k, * développés d'après le FROM ; null si une source est inconnue.
  select(k) {
    const list = this.items(k);
    if (!list) return null;
    let sources;
    const out = [];
    for (const item of list.items) {
      if (!this.isStar(item)) { out.push(this.header(...item)); continue; }
      if (item[1] - item[0] === 1 && list.from) {
        const joined = this.joinColumns(list.from);
        if (joined?.fused) { out.push(...joined.cols.map((c) => c.name)); continue; }
      }
      sources ??= list.from ? this.sources(list.from) : null;
      if (!sources) return null;
      let picked = sources;
      if (item[1] - item[0] > 1) {
        const qual = unquoteId(this.t[item[1] - 3].text);
        picked = sources.filter((src) => src.names.includes(qual));
        if (picked.length !== 1) return null;
      }
      for (const src of picked) {
        const h = src.headers();
        if (!h) return null;
        out.push(...h);
      }
    }
    return out;
  }

  header(s, e) {
    const t = this.t;
    // Alias : « AS x », ou identifiant final juste après la fin d'une expression (« ) »,
    // nombre, chaîne, identifiant, END), jamais après un opérateur ou un mot comme IS,
    // AND, COLLATE, PRIOR (a IS NULL, a BETWEEN 1 AND b, PRIOR nom : expressions).
    if (e - s >= 3 && this.isWord(e - 2, "AS") && ["id", "qid"].includes(t[e - 1].kind)) return unquoteId(t[e - 1].text);
    const last = t[e - 1], prev = e - s >= 2 ? t[e - 2] : null;
    if (prev && (last.kind === "qid" || (last.kind === "id" && (!KEYWORDS.has(last.upper) || ALIAS_WORDS.has(last.upper)) &&
        !["NULL", "TRUE", "FALSE"].includes(last.upper))) &&
        ((prev.kind === "op" && prev.text === ")") || ["num", "str", "qid"].includes(prev.kind) ||
         (prev.kind === "id" && (prev.upper === "END" || (!KEYWORDS.has(prev.upper) && !PREFIX_WORDS.includes(prev.upper)))))) {
      return unquoteId(last.text);
    }
    // Colonne seule, éventuellement qualifiée : a, t.a, "T"."a".
    let plain = (e - s) % 2 === 1;
    for (let m = s; m < e; m++) {
      if ((m - s) % 2 === 0 ? !["id", "qid"].includes(t[m].kind) : !this.isOp(m, ".")) plain = false;
    }
    if (plain) return unquoteId(t[e - 1].text);
    return this.src.slice(t[s].start, t[e - 1].end).replace(/\s+/g, "").toUpperCase();
  }

  headers(names) {
    // Dernière instruction non vide.
    let start = 0;
    for (let m = 0; m < this.t.length - 1; m++) if (this.isOp(m, ";") && !this.isOp(m + 1, ";")) start = m + 1;
    const k = this.queryStart(start);
    if (k === null) return null;
    const full = this.select(k);
    if (full && full.length === names.length) return full;
    // Sources inconnues : avant le premier * même position, après le dernier même
    // position depuis la fin ; entre les deux, noms de SQLite.
    const { items } = this.items(k) ?? {};
    if (!items) return null;
    const first = items.findIndex((it) => this.isStar(it));
    const last = items.length - 1 - [...items].reverse().findIndex((it) => this.isStar(it));
    // Un * donne au moins une colonne.
    if (first < 0 ? items.length !== names.length : items.length > names.length) return null;
    const out = names.map((n) => scalarHeader(n).toUpperCase());
    const head = first < 0 ? items.length : first;
    for (let i = 0; i < head; i++) out[i] = this.header(...items[i]);
    if (first >= 0) {
      for (let i = last + 1; i < items.length; i++) out[names.length - (items.length - i)] = this.header(...items[i]);
    }
    return out;
  }
}

// columnsOf(nom) : en-têtes des colonnes d'une table ou d'une vue de la base, pour développer
// les * ; null si inconnue. sqliteColumns(db) les tire de SQLite.
export function oracleHeaders(sql, names, columnsOf = null) {
  try {
    return new Headers(sql, columnsOf).headers(names) ?? names.map(scalarHeader);
  } catch {
    return names.map(scalarHeader);
  }
}

// Colonnes de * (Headers.joinColumns : [{ name, source, merged, full }]) de la requête sql quand son FROM
// a une jointure USING ou NATURAL ; null sinon, ou si elles ne sont pas sûres.
export function joinStarColumns(sql, columnsOf) {
  if (!/\b(USING|NATURAL)\b/i.test(sql)) return null;
  try {
    const headers = new Headers(rewriteNestedJoins(sql), columnsOf);
    const k = headers.queryStart(0);
    const from = k === null ? null : headers.selectAt(k).region("FROM");
    const found = from && headers.joinColumns(from);
    return found?.fused ? found.cols : null;
  } catch {
    return null;
  }
}

// SELECT * sur une jointure USING ou NATURAL, à appliquer avant translateOracle : voir
// Headers.expandStars ; columnsOf comme pour oracleHeaders.
export function expandJoinStars(sql, columnsOf) {
  if (!/\b(USING|NATURAL|CONNECT)\b/i.test(sql) || !sql.includes("*")) return sql;
  try {
    return new Headers(rewriteNestedJoins(sql), columnsOf).expandStars();
  } catch {
    return sql;
  }
}

// En-têtes des colonnes d'une table ou d'une vue SQLite, d'après son texte de création :
//   - table : en majuscules, sauf une colonne déclarée entre guillemets (crochets une fois
//     traduite) ;
//   - vue : liste de colonnes CREATE VIEW v (a, "b") (comme une table), sinon en-têtes de
//     sa requête.
// quoted = false (session : elle écrit tout nom entre crochets, vues comprises, et ses
// identifiants sont insensibles à la casse) : toujours en majuscules.
export function sqliteColumns(db, { quoted = true } = {}) {
  if (!quoted) {
    const exact = sqliteColumns(db);
    return (name) => exact(name)?.map((n) => n.toUpperCase()) ?? null;
  }
  const columnsOf = (name, depth = 0) => {
    const found = db.exec("SELECT type, sql FROM sqlite_master WHERE name = ? COLLATE NOCASE " +
      "UNION ALL SELECT type, sql FROM sqlite_temp_master WHERE name = ? COLLATE NOCASE", [name, name]);
    if (!found.length) return null;
    const [type, text] = found[0].values[0];
    const info = db.exec("SELECT name FROM pragma_table_info(?)", [name]);
    const names = info.length ? info[0].values.map((r) => String(r[0])) : [];
    if (!names.length) return null;
    const upper = names.map((n) => n.toUpperCase());
    if (!text) return upper;
    const r = new Headers(text, depth < 8 ? (n) => columnsOf(n, depth + 1) : null);
    if (type === "view") {
      // CREATE VIEW v [(colonnes)] AS requête
      let k = 0;
      while (k < r.t.length && !r.isWord(k, "AS") && !r.isOp(k, "(")) k++;
      if (r.isOp(k, "(")) {
        const close = r.matchParen(k, r.t.length);
        const list = close === null ? [] : r.splitTop(k + 1, close).map(([x, y]) => (y === x + 1 ? unquoteId(r.t[x].text) : null));
        return list.length === names.length && !list.includes(null) ? list : upper;
      }
      const heads = r.isWord(k, "AS") ? r.query(k + 1) : null;
      return heads && heads.length === names.length ? heads : upper;
    }
    // Colonnes déclarées entre guillemets : premier jeton de chaque élément de la liste
    // (pas une contrainte, ni un nom cité dans CHECK ou REFERENCES).
    const open = r.t.findIndex((_, k) => r.isOp(k, "("));
    const close = open < 0 ? null : r.matchParen(open, r.t.length);
    const kept = new Set(close === null ? [] : r.splitTop(open + 1, close)
      .filter(([x, y]) => y > x && r.t[x].kind === "qid")
      .map(([x]) => unquoteId(r.t[x].text)));
    return names.map((n, i) => (kept.has(n) ? n : upper[i]));
  };
  return (name) => columnsOf(name);
}
