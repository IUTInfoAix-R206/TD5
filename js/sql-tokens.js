// sql-tokens.js - jetons d'un texte SQL et parcours élémentaire : ce jeton est-il tel mot, où se
// ferme cette parenthèse, quels sont les éléments de cette liste ?
//
// Couche la plus basse de la lecture : elle ne sait pas ce qu'est une requête. Trois classes
// s'empilent, chacune avec les méthodes de la précédente :
//   SqlTokens   (ici)                  jetons et parenthèses ;
//   SqlReader   (query-reading.js)     + structure de la requête : reading(), selectAt(k) ;
//   Rewriter    (oracle-translate.js)     + traduction vers SQLite.
// Les contrôles et les réécritures de la simulation emploient SqlReader.

import { RESERVED } from "./oracle-functions.js";

// Chaîne au délimiteur choisi, où une apostrophe ne se double pas : q'[l'eau]', q'{…}', q'(…)', q'<…>',
// q'!…!' (ou tout autre caractère, sauf un blanc) ; nq'…' : littéral national. Non refermée : jusqu'au bout.
export const Q_STRING = "[Nn]?[Qq]'(?:\\[[\\s\\S]*?(?:\\]'|$)|\\{[\\s\\S]*?(?:\\}'|$)|\\([\\s\\S]*?(?:\\)'|$)|<[\\s\\S]*?(?:>'|$)" +
  "|(?<delim>[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|[^\\s'[{(<])[\\s\\S]*?(?:\\k<delim>'|$))";
const IS_Q_STRING = /^[Nn]?[Qq]'/;

// Littéral q'…' écrit comme une chaîne ordinaire ('l''eau') ; tel quel s'il n'est pas refermé.
function plainString(literal) {
  if (!IS_Q_STRING.test(literal)) return literal;
  const [, national, open, rest] = /^([Nn]?)[Qq]'([\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S])([\s\S]*)$/.exec(literal);
  const close = ({ "[": "]", "{": "}", "(": ")", "<": ">" }[open] ?? open) + "'";
  return rest.endsWith(close) ? `${national}'${rest.slice(0, -close.length).replace(/'/g, "''")}'` : literal;
}
export const isUnclosedQ = (literal) => IS_Q_STRING.test(literal);

// Texte dont les littéraux q'…' et N'…', que SQLite ne lit pas, sont des chaînes ordinaires. Les autres
// chaînes, les identifiants entre guillemets et les commentaires sont recopiés tels quels ; un mot suivi
// d'une apostrophe n'est retiré que s'il se réduit à N.
const ORACLE_STRINGS = new RegExp("--[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$)|'(?:[^']|'')*'?|\"(?:[^\"]|\"\")*\"?|`[^`]*`?|\\[[^\\]]*\\]?|" +
  Q_STRING + "|[A-Za-z0-9_$#\\u00C0-\\u024F]+(?=')", "g");
export function ordinaryStrings(sql) {
  if (!/[NnQq]'/.test(sql)) return sql;
  return sql.replace(ORACLE_STRINGS, (m) => (m === "N" || m === "n" ? "" : plainString(m).replace(/^[Nn](?=')/, "")));
}

// Texte de même longueur où chaque littéral q'…' est une chaîne sans apostrophe ni « ; » : pour un lecteur
// qui ne connaît que '…' (complétion). Non refermé, il reste ouvert.
export function maskQStrings(sql) {
  if (!/[Qq]'/.test(sql)) return sql;
  return sql.replace(ORACLE_STRINGS, (m) => {
    if (!IS_Q_STRING.test(m)) return m;
    const closed = plainString(m) !== m;
    return `'${"_".repeat(m.length - (closed ? 2 : 1))}${closed ? "'" : ""}`;
  });
}

export const TOKEN_RE = new RegExp(
  "(?<ws>\\s+)" +
  "|(?<comment>--[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$))" +
  "|(?<str>(?:[Nn](?='))?'(?:[^']|'')*'?|" + Q_STRING + ")" +   // N'…' : littéral national (NCHAR), une chaîne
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

// Identifiant tel qu'Oracle le nomme : en majuscules, sauf entre guillemets (ou crochets,
// accents graves : forme traduite pour SQLite, voir bracket).
export function unquoteId(text) {
  if (text.startsWith('"')) return text.slice(1, -1).replace(/""/g, '"');
  if (text.startsWith("[") || text.startsWith("`")) return text.slice(1, -1);
  return text.toUpperCase();
}

// Jetons d'un texte SQL, sans blancs ni commentaires : { kind, text, upper, start, end }.
//   kind   "id" (mot ou nom), "qid" (nom entre guillemets), "str", "num" ou "op" ;
//   text   le jeton tel qu'écrit (q'[l'eau]' : 'l''eau', comme toute chaîne), upper le même en majuscules ;
//   start, end   ses bornes [début, fin[ dans le texte.
function tokenize(sql) {
  const toks = [];
  let pos = 0;
  while (pos < sql.length) {
    TOKEN_RE.lastIndex = pos;
    const m = TOKEN_RE.exec(sql);
    const kind = Object.keys(m.groups).find((g) => m.groups[g] !== undefined);
    if (kind !== "ws" && kind !== "comment") {
      const text = kind === "str" ? plainString(m[0]) : m[0];
      toks.push({ kind, text, upper: text.toUpperCase(), start: m.index, end: m.index + m[0].length });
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

export class SqlTokens {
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
  // se lit pas. Jours à secondes : ORA_DS(nombre de jours) ; années et mois : ORA_YM(mois), qu'ORA_ADD et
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
    return { nxt: m, out: `ORA_DS(${sign * total / 86400})` };
  }

  // Erreur de syntaxe d'Oracle 23ai sur le jeton k (ORA-03046 à 03049).
  notValid(k) {
    const { kind, text, upper: word } = this.t[k];
    const what = kind === "num" ? `ORA-03047: number '${text}'`
      : kind === "str" ? `ORA-03046: string '${this.textOf(k)}'`
      : kind === "id" && !RESERVED.has(word) ? `ORA-03049: SQL keyword '${word}'`
        : `ORA-03048: SQL reserved word '${kind === "id" ? word : text}'`;
    return `${what} is not syntactically valid following '${this.before(k)}'`;
  }

  // Contenu de la chaîne k, sans ses apostrophes.
  textOf(k) {
    return this.t[k].text.replace(/^[Nn]/, "").replace(/^'|'$/g, "").replace(/''/g, "'");
  }

  gap(a, b) {
    return this.src.slice(this.t[a].end, this.t[b].start);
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
}
