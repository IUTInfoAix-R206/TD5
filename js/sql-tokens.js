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

// Unités d'un INTERVAL : taille en mois ou en secondes ; borne et refus d'Oracle quand l'unité suit une autre.
const INTERVAL_UNITS = [
  { name: "YEAR", size: 12 },
  { name: "MONTH", size: 1, limit: 12, error: "ORA-01843: An invalid month was specified. - les mois d'un intervalle YEAR TO MONTH vont de 0 à 11." },
  { name: "DAY", size: 86400 },
  { name: "HOUR", size: 3600, limit: 24, error: "ORA-01850: hour must be between 0 and 23" },
  { name: "MINUTE", size: 60, limit: 60, error: "ORA-01851: minutes must be between 0 and 59" },
  { name: "SECOND", size: 1, limit: 60, error: "ORA-01852: seconds must be between 0 and 59" },
];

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
    const { nxt, first, last, sign, fields } = this.intervalFields(k, j) ?? {};
    if (!fields) return null;
    const total = fields.reduce((s, x, i) => s + Number(x) * INTERVAL_UNITS[first + i].size, 0);
    return { nxt, out: last < 2 ? `ORA_YM(${sign * total})` : `ORA_DS(${sign * total / 86400})` };
  }

  // Champs du littéral INTERVAL en k : { nxt, first, last (rangs dans INTERVAL_UNITS), precision (texte,
  // ou null), sign, fields (textes des nombres, null si le texte ne s'accorde pas aux unités) }, ou null.
  intervalFields(k, j) {
    const unit = (m) => (m < j ? INTERVAL_UNITS.findIndex(({ name }) => this.isWord(m, name)) : -1);
    const number = (m) => this.t[m]?.kind === "num";
    // (p), ou (p, s) pour des secondes.
    const precision = (m) => (!this.isOp(m, "(") || !number(m + 1) ? m : this.isOp(m + 2, ")") ? m + 3
      : this.isWord(m - 1, "SECOND") && this.isOp(m + 2, ",") && number(m + 3) && this.isOp(m + 4, ")") ? m + 5 : m);
    const first = unit(k + 2);
    if (first < 0) return null;
    let nxt = precision(k + 3), last = first;
    const digits = nxt > k + 3 ? this.t[k + 4].text : null;
    if (this.isWord(nxt, "TO") && unit(nxt + 1) >= 0) {
      last = unit(nxt + 1);
      nxt = precision(nxt + 2);
    }
    if (last < first || (first < 2) !== (last < 2)) return null;
    const raw = this.textOf(k + 1).trim();
    // « a-m », ou « j h:m:s » : une espace après les jours, des deux-points ensuite.
    const body = raw.replace(/^[+-]\s*/, "");
    const [, days, hours] = (first === 2 && last > 2 && /^(\S+)\s+(.*)$/.exec(body)) || [];
    const fields = first < 2 ? body.split("-") : first > 2 ? body.split(":") : hours ? [days, ...hours.split(":")] : [body];
    const valid = fields.length === last - first + 1 && fields.every((x) => /^\d+(\.\d+)?$/.test(x));
    return { nxt, first, last, precision: digits, sign: raw.startsWith("-") ? -1 : 1, fields: valid ? fields : null };
  }

  // Refus d'Oracle pour le premier littéral INTERVAL impossible, ou null. Oracle le lit à l'analyse, avant
  // les noms : décimales ailleurs que dans les secondes (ORA-01867), champ qui suit hors de ses bornes
  // (25 heures, 60 minutes), premier champ trop long. Sa précision (2 chiffres sans (p)) porte sur des années
  // ou des jours entiers : '100' HOUR convient, '2400' HOUR (100 jours) non.
  intervalError() {
    for (let k = 0; k < this.t.length; k++) {
      if (!this.isWord(k, "INTERVAL") || this.t[k + 1]?.kind !== "str") continue;
      const x = this.intervalFields(k, this.t.length);
      if (!x) continue;
      if (x.precision !== null && !/^\d$/.test(x.precision)) {
        return "ORA-30088: datetime/interval precision is out of range - la précision d'un intervalle va de 0 à 9 chiffres.";
      }
      if (!x.fields || x.fields.some((f, i) => f.includes(".") && INTERVAL_UNITS[x.first + i].name !== "SECOND")) {
        return "ORA-01867: the interval is invalid - le texte d'un intervalle s'accorde à ses unités, en nombres entiers : " +
          "INTERVAL '2' DAY, INTERVAL '36' HOUR, INTERVAL '1 12:30' DAY TO MINUTE, INTERVAL '1-6' YEAR TO MONTH.";
      }
      const bad = x.fields.findIndex((f, i) => i > 0 && Number(f) >= INTERVAL_UNITS[x.first + i].limit);
      if (bad > 0) return INTERVAL_UNITS[x.first + bad].error;
      const total = x.fields.reduce((s, f, i) => s + Number(f) * INTERVAL_UNITS[x.first + i].size, 0);
      const whole = Math.floor(total / (x.last < 2 ? 12 : 86400));
      const digits = Number(x.precision ?? 2);
      if (whole >= 10 ** digits) {
        const { name } = INTERVAL_UNITS[x.first];
        const days = x.last < 2 ? "années" : "jours";
        return `ORA-01873: the leading precision of the interval is too small - ${this.t[k + 1].text} ${name} fait ${whole} ${days}, ` +
          `et ${x.precision === null ? "sans précision un intervalle n'en garde que 2 chiffres" : `la précision (${digits}) est trop petite`} : ` +
          `écrivez INTERVAL ${this.t[k + 1].text} ${name}(${String(whole).length})${x.last > x.first ? ` TO ${INTERVAL_UNITS[x.last].name}` : ""}` +
          `${x.last < 2 ? ", ou ADD_MONTHS." : ", ou ajoutez un nombre de jours (date + 100)."}`;
      }
    }
    return null;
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
