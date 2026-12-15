// error-explain.js - message d'erreur montré à l'étudiant : code et texte d'Oracle, puis
// une explication en français tirée de sa requête et du schéma de la base.
//
//   explainError(sql, message, schema) → texte
//     sql     : texte Oracle saisi par l'étudiant (null si inconnu) ;
//     message : message de SQLite (ou déjà d'Oracle : renvoyé tel quel) ;
//     schema  : fonction sans argument → { NomTable: [colonnes] } (casse d'origine),
//               appelée seulement si l'explication en a besoin (voir schemaOf).
//
// Les codes et textes d'Oracle ont été relevés sous Oracle 23ai (gvenzl/oracle-free:23.26.4),
// celui de Live SQL. Quand Oracle ne donne pas un code sûr pour une erreur de syntaxe,
// le message commence par « Erreur de syntaxe » sans code. La session (oracle-session.js) et
// les pages SQL (engine.js) passent toutes deux par ce module.

import { Rewriter, KEYWORDS, AGGREGATES, FUNCTIONS } from "./oracle-compat.js";

// ── Schéma ───────────────────────────────────────────────────────────────────

// Tables et vues de la base SQLite ouverte (hors tables internes de la simulation).
export function schemaOf(db) {
  const out = {};
  try {
    const res = db.exec("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')" +
      " AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'ora\\_\\_%' ESCAPE '\\' AND name <> 'DUAL'");
    for (const [name] of res.length ? res[0].values : []) {
      const info = db.exec(`PRAGMA table_info("${String(name).replace(/"/g, '""')}")`);
      out[name] = info.length ? info[0].values.map((r) => r[1]) : [];
    }
  } catch {
    // Base fermée ou illisible : explication sans schéma.
  }
  return out;
}

// ── Outils ───────────────────────────────────────────────────────────────────

const up = (s) => String(s).toUpperCase();
const same = (a, b) => up(a) === up(b);

// Distance d'édition avec transposition (FORM → FROM : 1).
function distance(a, b) {
  a = up(a); b = up(b);
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

// Nom le plus proche de word parmi names (faute de frappe, nom tronqué), ou null.
function closest(word, names) {
  let best = null, bestScore = Infinity;
  for (const name of names) {
    if (same(name, word)) continue;
    const d = distance(word, name);
    const limit = Math.max(1, Math.min(2, Math.floor(Math.min(word.length, name.length) / 3)));
    const prefix = Math.min(word.length, name.length) >= 4 &&
      (up(name).startsWith(up(word)) || up(word).startsWith(up(name)));
    const score = d <= limit ? d : prefix ? limit + 0.5 : Infinity;
    if (score < bestScore) { best = name; bestScore = score; }
  }
  return best;
}

// « A », « A et B », « A, B et C ».
function list(items, and = "et") {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} ${and} ${items[items.length - 1]}`;
}

// Identifiant tel qu'Oracle l'écrit dans un message : majuscules, sauf s'il était entre
// guillemets doubles dans la requête.
function oraName(name, sql) {
  return sql && sql.includes(`"${name}"`) ? name : up(name);
}

// ── Lecture de la requête ────────────────────────────────────────────────────

class Query extends Rewriter {
  constructor(sql) {
    super(sql ?? "");
    this.info = this.clauses();
    this.items = this.fromItems();
  }

  word(k) {
    return k >= 0 && k < this.t.length && this.t[k][0] === "id" ? up(this.t[k][1]) : null;
  }

  isName(k) {
    return k < this.t.length && ["id", "qid"].includes(this.t[k][0]) && !KEYWORDS.has(up(this.t[k][1]));
  }

  bare(k) {
    const text = this.t[k][1];
    return this.t[k][0] === "qid" ? text.slice(1, -1) : text;
  }

  // Pour chaque jeton : clause (SELECT, FROM, WHERE, GROUP, HAVING, ORDER, ON, SET, VALUES),
  // bloc SELECT, profondeur d'agrégat (dans les parenthèses d'un COUNT(…) : 1).
  clauses() {
    const info = [];
    const stack = [{ clause: null, block: 0, agg: 0 }];
    this.groupBlocks = new Set();
    let blocks = 0;
    for (let k = 0; k < this.t.length; k++) {
      const top = stack[stack.length - 1];
      const w = this.word(k);
      if (w === "SELECT") { top.clause = "SELECT"; top.block = ++blocks; }
      else if (w === "JOIN") top.clause = "FROM";
      else if (["FROM", "WHERE", "HAVING", "ON", "SET", "VALUES"].includes(w)) top.clause = w;
      else if ((w === "GROUP" || w === "ORDER") && this.word(k + 1) === "BY") {
        top.clause = w;
        if (w === "GROUP") this.groupBlocks.add(top.block);
      }
      info.push({ clause: top.clause, block: top.block, agg: top.agg, depth: stack.length - 1 });
      if (this.isOp(k, "(")) {
        const agg = AGGREGATES.has(this.word(k - 1) ?? "") ? 1 : 0;
        stack.push({ clause: top.clause, block: top.block, agg: top.agg + agg });
      } else if (this.isOp(k, ")") && stack.length > 1) {
        stack.pop();
      }
    }
    return info;
  }

  // Tables, vues et sous-requêtes nommées dans les FROM, JOIN, INTO et UPDATE :
  // { table, alias, cols? (sous-requête : noms de son SELECT) }.
  fromItems() {
    const items = [];
    for (let k = 0; k < this.t.length; k++) {
      const w = this.word(k);
      if (!["FROM", "JOIN", "INTO", "UPDATE"].includes(w)) continue;
      let m = k + 1;
      for (;;) {
        m = this.fromItem(m, items);
        if (m === null || !this.isOp(m, ",")) break;
        m++;
      }
    }
    return items;
  }

  fromItem(m, items) {
    let item;
    if (this.isOp(m, "(")) {
      const close = this.matchParen(m, this.t.length);
      if (close === null) return null;
      item = { table: null, alias: null, cols: this.selectNames(m + 1, close) };
      m = close + 1;
    } else if (this.isName(m)) {
      let name = this.bare(m);
      m++;
      if (this.isOp(m, ".") && this.isName(m + 1)) { name = this.bare(m + 1); m += 2; }   // schéma.table
      item = { table: name, alias: null };
    } else {
      return null;
    }
    if (this.word(m) === "AS") m++;
    if (this.isName(m)) { item.alias = this.bare(m); m++; }
    items.push(item);
    return m;
  }

  // Noms des colonnes renvoyées par le SELECT de [a, b) (dernier identifiant de chaque élément).
  selectNames(a, b) {
    if (this.word(a) !== "SELECT") return [];
    let end = b;
    for (let m = a + 1; m < b; m++) {
      if (this.info[m].depth === this.info[a].depth && this.word(m) === "FROM") { end = m; break; }
    }
    const start = ["DISTINCT", "ALL"].includes(this.word(a + 1)) ? a + 2 : a + 1;
    return this.splitTop(start, end).map(([x, y]) => {
      for (let m = y - 1; m >= x; m--) if (["id", "qid"].includes(this.t[m][0])) return this.bare(m);
      return "?";
    });
  }

  label(item) {
    return item.alias ?? item.table ?? "(sous-requête)";
  }

  // Appels de la fonction name : [début, liste d'arguments [a, b)].
  calls(name) {
    const out = [];
    for (let k = 0; k + 1 < this.t.length; k++) {
      if (this.word(k) !== up(name) || !this.isOp(k + 1, "(")) continue;
      const close = this.matchParen(k + 1, this.t.length);
      if (close === null) continue;
      const args = close === k + 2 ? [] : this.splitTop(k + 2, close);
      out.push({ k, args, close });
    }
    return out;
  }

  // Texte qui précède le jeton k, comme Oracle le cite (« '...Pilote WHERE ' »).
  before(k) {
    const text = this.src.slice(0, k < this.t.length ? this.t[k][2] : this.src.length);
    return text.length > 30 ? `...${text.slice(-27)}` : text;
  }

  // Erreur de syntaxe d'Oracle 23ai sur le jeton k (ORA-03047/03048/03049).
  notValid(k) {
    const [kind, text] = this.t[k];
    const what = kind === "num" ? `ORA-03047: number '${text}'`
      : kind === "id" && !KEYWORDS.has(up(text)) ? `ORA-03049: SQL keyword '${up(text)}'`
        : `ORA-03048: SQL reserved word '${kind === "id" ? up(text) : text}'`;
    return `${what} is not syntactically valid following '${this.before(k)}'`;
  }
}

// Tables du schéma : nom exact (casse d'origine) d'une table, ou null.
function tableName(schema, name) {
  return Object.keys(schema).find((t) => same(t, name)) ?? null;
}

function columnsOf(schema, q, item) {
  if (item.cols) return item.cols;
  const t = item.table && tableName(schema, item.table);
  return t ? schema[t] : [];
}

function hasColumn(cols, col) {
  return cols.some((c) => same(c, col));
}

// ── Constructions Oracle non simulées ────────────────────────────────────────

const NOT_SIMULATED = [
  [/\bROWNUM\b/i, "ROWNUM n'est pas simulé : utilisez FETCH FIRST n ROWS ONLY (après ORDER BY)."],
  [/\(\s*\+\s*\)/, "La jointure externe (+) n'est pas simulée : utilisez LEFT JOIN … ON …."],
  [/\b(CONNECT\s+BY|START\s+WITH|PRIOR)\b/i,
    "Cette forme de requête hiérarchique n'est pas simulée (simulée : une seule table dans le FROM, " +
    "PRIOR dans CONNECT BY, sans ORDER SIBLINGS BY) : sinon, utilisez une requête récursive WITH."],
  [/\b(USER|ALL|DBA)_(TABLES|TAB_COLUMNS|CONSTRAINTS|CONS_COLUMNS|OBJECTS|VIEWS|INDEXES)\b/i,
    "Les vues du dictionnaire de données Oracle ne sont pas simulées : exécutez cette requête sous Oracle."],
];

// ── Colonnes et tables ───────────────────────────────────────────────────────

function ambiguous(q, schema, name, sql) {
  const parts = name.split(".");
  const col = parts[parts.length - 1];
  // « main.P.numPil » : deux tables du FROM portent le même alias.
  if (parts.length >= 2) {
    const alias = parts[parts.length - 2];
    const twins = q.items.filter((i) => i.alias && same(i.alias, alias));
    if (twins.length >= 2) {
      const tables = twins.map((i) => i.table ?? "(sous-requête)");
      return `ORA-00918: ${up(col)}: column ambiguously specified - appears in ${list(tables.map(up), "and")}` +
        ` - les tables ${list(tables)} portent le même alias ${alias} : donnez-leur des alias différents.`;
    }
  }
  const owners = q.items.filter((i) => hasColumn(columnsOf(schema, q, i), col));
  const head = `ORA-00918: ${oraName(col, sql)}: column ambiguously specified` +
    (owners.length >= 2 ? ` - appears in ${list(owners.map((i) => up(i.table ?? q.label(i))), "and")}` : "");
  if (owners.length < 2) {
    return `${head} - la colonne ${col} existe dans plusieurs tables du FROM : préfixez-la par la table ` +
      "ou par son alias (Table.colonne).";
  }
  const tables = owners.map((i) => i.table ?? q.label(i));
  if (new Set(tables.map(up)).size < tables.length && owners.some((i) => !i.alias)) {
    const t = tables.find((x, n) => tables.findIndex((y) => same(x, y)) !== n);
    return `${head} - la table ${t} figure plusieurs fois dans le FROM : donnez à chaque occurrence ` +
      `son alias (${t} ${t[0].toUpperCase()}1, ${t} ${t[0].toUpperCase()}2) et préfixez ${col} ` +
      `par l'alias voulu (${t[0].toUpperCase()}1.${col}).`;
  }
  const choices = owners.map((i) => `${q.label(i)}.${col}`);
  return `${head} - la colonne ${col} existe dans plusieurs tables du FROM (${list(tables)}) : ` +
    `préfixez-la par la table ou l'alias voulu, ${list(choices, "ou")}.`;
}

function noColumn(q, schema, ref, sql) {
  if (sql && sql.includes(`"${ref}"`)) {
    return `ORA-00904: "${ref}": invalid identifier - les chaînes s'écrivent entre apostrophes ('${ref}') : ` +
      `entre guillemets doubles, "${ref}" désigne une colonne.`;
  }
  const parts = ref.replace(/^(main|temp)\./i, "").split(".");
  const col = parts[parts.length - 1];
  const qualifier = parts.length >= 2 ? parts[parts.length - 2] : null;
  const head = qualifier
    ? `ORA-00904: "${oraName(qualifier, sql)}"."${oraName(col, sql)}": invalid identifier`
    : `ORA-00904: "${oraName(col, sql)}": invalid identifier`;
  return `${head} - ${qualifier ? qualified(q, schema, qualifier, col) : unqualified(q, schema, col)}`;
}

function unqualified(q, schema, col) {
  const items = q.items;
  const elsewhere = Object.keys(schema).filter((t) => hasColumn(schema[t], col) &&
    !items.some((i) => i.table && same(i.table, t)));
  if (!items.length && !q.t.some((_, k) => q.word(k) === "FROM")) {
    return elsewhere.length
      ? `la requête n'a pas de FROM : ${col} est une colonne de ${list(elsewhere, "ou de")} ` +
        `(SELECT … FROM ${elsewhere[0]}).`
      : "la requête n'a pas de FROM : précisez la table interrogée.";
  }
  const names = items.map((i) => i.table ?? q.label(i));
  const fromCols = items.flatMap((i) => columnsOf(schema, q, i).map((c) => [c, q.label(i)]));
  const near = closest(col, fromCols.map(([c]) => c));
  if (near) {
    const owner = fromCols.find(([c]) => c === near)[1];
    return `aucune table du FROM n'a de colonne ${col} : vouliez-vous dire ${near} (${owner}) ?`;
  }
  if (elsewhere.length) {
    return `la colonne ${col} n'appartient à aucune table du FROM (${list(names)}) : elle est dans ` +
      `${list(elsewhere, "ou dans")}. Ajoutez cette table au FROM avec sa condition de jointure.`;
  }
  const near2 = closest(col, Object.values(schema).flat());
  if (near2) return `aucune table de la base n'a de colonne ${col} : vouliez-vous dire ${near2} ?`;
  const shown = items.filter((i) => columnsOf(schema, q, i).length).slice(0, 3)
    .map((i) => `${q.label(i)} (${columnsOf(schema, q, i).join(", ")})`);
  return `aucune table du FROM n'a de colonne ${col}` + (shown.length ? `. Colonnes : ${shown.join(" ; ")}.` : ".");
}

function qualified(q, schema, qualifier, col) {
  const item = q.items.find((i) => i.alias && same(i.alias, qualifier)) ??
    q.items.find((i) => !i.alias && i.table && same(i.table, qualifier));
  if (!item) {
    const renamed = q.items.find((i) => i.alias && i.table && same(i.table, qualifier));
    if (renamed) {
      return `la table ${renamed.table} a reçu l'alias ${renamed.alias} dans le FROM : son nom n'est plus ` +
        `utilisable, écrivez ${renamed.alias}.${col}.`;
    }
    const t = tableName(schema, qualifier);
    if (t) return `la table ${t} n'est pas dans le FROM : ajoutez-la, avec sa condition de jointure.`;
    const names = q.items.map((i) => q.label(i));
    return `${qualifier} n'est ni une table ni un alias du FROM` +
      (names.length ? ` (disponibles : ${list(names)}).` : ".");
  }
  const cols = columnsOf(schema, q, item);
  const what = item.cols ? `la sous-requête ${qualifier}` : `la table ${item.table}`;
  if (item.cols) {
    return `${what} ne renvoie que ${list(cols)} : ajoutez ${col} à son SELECT (ou donnez cet alias ` +
      "à l'une de ses colonnes).";
  }
  const other = q.items.find((i) => i !== item && hasColumn(columnsOf(schema, q, i), col));
  if (other) return `${col} est une colonne de ${other.table ?? q.label(other)}, pas de ${item.table} : écrivez ${q.label(other)}.${col}.`;
  const near = closest(col, cols);
  if (near) return `${what} n'a pas de colonne ${col} : vouliez-vous dire ${qualifier}.${near} ?`;
  return `${what} n'a pas de colonne ${col}` + (cols.length ? ` (colonnes : ${cols.join(", ")}).` : ".");
}

function noTable(schema, name) {
  const bare = name.replace(/^(main|temp)\./i, "");
  const head = `ORA-00942: table or view "${up(bare)}" does not exist`;
  const tables = Object.keys(schema).sort((a, b) => a.localeCompare(b));
  const near = closest(bare, tables);
  if (near) return `${head} - vouliez-vous dire ${near} ?`;
  return tables.length ? `${head} - tables de la base : ${tables.join(", ")}.` : head;
}

// ── Agrégats ─────────────────────────────────────────────────────────────────

function misusedAggregate(q, fn) {
  const calls = q.calls(fn);
  const nested = calls.find(({ k }) => q.info[k].agg > 0) ??
    [...AGGREGATES].flatMap((a) => q.calls(a)).find(({ k }) => q.info[k].agg > 0);
  if (nested) {
    const k = nested.k;
    const outer = [...AGGREGATES].flatMap((a) => q.calls(a))
      .find((c) => q.info[c.k].agg === 0 && c.k < k && c.close > nested.close);
    const text = outer ? q.src.slice(q.t[outer.k][2], q.t[outer.close][3]) : `${fn}(…)`;
    if (q.groupBlocks.has(q.info[k].block)) {
      return `Agrégats imbriqués (${text}) : Oracle les accepte avec GROUP BY, mais la version web ` +
        "ne les simule pas. Passez par une sous-requête dans le FROM : " +
        "SELECT MAX(nb) FROM (SELECT COUNT(*) AS nb FROM … GROUP BY …) T.";
    }
    return "ORA-00978: nested group function without GROUP BY - un agrégat d'agrégat (MAX(COUNT(*))) " +
      "porte sur les valeurs de chaque groupe : il faut un GROUP BY qui définit ces groupes.";
  }
  const call = calls[0];
  const clause = call ? q.info[call.k].clause : null;
  const head = "ORA-00934: group function is not allowed here";
  if (clause === "GROUP") {
    return `${head} - GROUP BY porte sur des colonnes, pas sur un agrégat : mettez ${fn}(…) dans le ` +
      "SELECT ou dans HAVING.";
  }
  const where = clause === "ON" ? "ON" : "WHERE";
  return `${head} - ${where} teste les lignes une à une, avant tout calcul d'agrégat : ${fn}(…) n'y a ` +
    `pas de sens. Comparez à une sous-requête (… = (SELECT ${fn}(…) FROM …)) ou, pour une condition ` +
    "sur des groupes, utilisez HAVING après GROUP BY.";
}

// ── Fonctions ────────────────────────────────────────────────────────────────

// nom → [min, max (Infinity : sans limite), forme].
const SIGNATURES = {
  COUNT: [1, 1, "COUNT(*), COUNT(colonne) ou COUNT(DISTINCT colonne)"],
  SUM: [1, 1, "SUM(expression)"], AVG: [1, 1, "AVG(expression)"],
  MIN: [1, 1, "MIN(expression)"], MAX: [1, 1, "MAX(expression)"],
  LENGTH: [1, 1, "LENGTH(texte)"], UPPER: [1, 1, "UPPER(texte)"], LOWER: [1, 1, "LOWER(texte)"],
  INITCAP: [1, 1, "INITCAP(texte)"], ABS: [1, 1, "ABS(nombre)"], CEIL: [1, 1, "CEIL(nombre)"],
  FLOOR: [1, 1, "FLOOR(nombre)"], SQRT: [1, 1, "SQRT(nombre)"], POWER: [2, 2, "POWER(nombre, exposant)"],
  SUBSTR: [2, 3, "SUBSTR(texte, début [, longueur])"],
  INSTR: [2, 4, "INSTR(texte, motif [, début [, occurrence]])"],
  REPLACE: [2, 3, "REPLACE(texte, motif [, remplacement])"],
  LPAD: [2, 3, "LPAD(texte, longueur [, remplissage])"], RPAD: [2, 3, "RPAD(texte, longueur [, remplissage])"],
  TRIM: [1, 1, "TRIM(texte)"], LTRIM: [1, 2, "LTRIM(texte [, caractères])"],
  RTRIM: [1, 2, "RTRIM(texte [, caractères])"], CONCAT: [2, 2, "CONCAT(texte1, texte2) ou texte1 || texte2"],
  NVL: [2, 2, "NVL(valeur, valeur si NULL)"], NVL2: [3, 3, "NVL2(valeur, si non NULL, si NULL)"],
  COALESCE: [2, Infinity, "COALESCE(valeur1, valeur2, …)"], MOD: [2, 2, "MOD(dividende, diviseur)"],
  ROUND: [1, 2, "ROUND(valeur [, décimales])"], TRUNC: [1, 2, "TRUNC(valeur [, décimales ou format])"],
  TO_CHAR: [1, 2, "TO_CHAR(valeur [, format])"], TO_DATE: [1, 2, "TO_DATE(texte [, format])"],
  TO_NUMBER: [1, 1, "TO_NUMBER(texte)"], ADD_MONTHS: [2, 2, "ADD_MONTHS(date, nombre de mois)"],
  MONTHS_BETWEEN: [2, 2, "MONTHS_BETWEEN(date1, date2)"], LAST_DAY: [1, 1, "LAST_DAY(date)"],
  DECODE: [3, Infinity, "DECODE(expression, valeur1, résultat1, …, [défaut])"],
  GREATEST: [1, Infinity, "GREATEST(valeur1, valeur2, …)"], LEAST: [1, Infinity, "LEAST(valeur1, valeur2, …)"],
  REGEXP_LIKE: [2, 3, "REGEXP_LIKE(texte, motif [, options])"],
};

// Fonctions d'autres SGBD → équivalent Oracle.
const EQUIVALENTS = {
  LEN: "LENGTH(texte)", CHAR_LENGTH: "LENGTH(texte)", CHARACTER_LENGTH: "LENGTH(texte)",
  IFNULL: "NVL(valeur, valeur si NULL)", ISNULL: "NVL(valeur, valeur si NULL)",
  NOW: "SYSDATE", GETDATE: "SYSDATE", CURDATE: "SYSDATE", CURRENT_TIMESTAMP: "SYSDATE",
  SUBSTRING: "SUBSTR(texte, début [, longueur])", MID: "SUBSTR(texte, début [, longueur])",
  CHARINDEX: "INSTR(texte, motif)", LOCATE: "INSTR(texte, motif)", POSITION: "INSTR(texte, motif)",
  UCASE: "UPPER(texte)", LCASE: "LOWER(texte)", CEILING: "CEIL(nombre)", POW: "POWER(nombre, exposant)",
  TRUNCATE: "TRUNC(nombre [, décimales])", DATE_FORMAT: "TO_CHAR(date, format)",
  STRFTIME: "TO_CHAR(date, format)", STR_TO_DATE: "TO_DATE(texte, format)",
  YEAR: "EXTRACT(YEAR FROM date)", MONTH: "EXTRACT(MONTH FROM date)", DAY: "EXTRACT(DAY FROM date)",
  DATEDIFF: "la différence de deux dates (date2 - date1, en jours)",
  DATE_ADD: "date + nombre de jours, ou ADD_MONTHS(date, n)", GROUP_CONCAT: "LISTAGG(colonne, ', ')",
  IIF: "CASE WHEN condition THEN valeur1 ELSE valeur2 END",
  IF: "CASE WHEN condition THEN valeur1 ELSE valeur2 END",
};

function wrongArguments(q, fn) {
  const name = up(fn);
  const sig = SIGNATURES[name] ?? (FUNCTIONS[name] ? [FUNCTIONS[name][1], FUNCTIONS[name][2], null] : null);
  const calls = q.calls(name);
  if (!sig) return "ORA-00909: invalid number of arguments" + (calls.length ? ` - vérifiez les arguments de ${name}.` : "");
  const [min, max, form] = sig;
  const bad = calls.find(({ args }) => args.length < min || args.length > max) ?? calls[0];
  const n = bad ? bad.args.length : null;
  const code = min === max || n === null ? "ORA-00909: invalid number of arguments"
    : n < min ? "ORA-00938: not enough arguments for function" : "ORA-00939: too many arguments for function";
  if (name === "COUNT" && bad && q.word(bad.k + 2) === "DISTINCT" && n > 1) {
    return `${code} - COUNT(DISTINCT …) ne prend qu'une colonne : pour compter les combinaisons ` +
      "distinctes de plusieurs colonnes, SELECT COUNT(*) FROM (SELECT DISTINCT a, b FROM …) T.";
  }
  const usage = form ? `s'écrit ${form}` : `prend ${min === max ? min : `de ${min} à ${max}`} argument(s)`;
  return `${code} - ${name} ${usage}` + (n !== null ? ` ; ici ${n} argument${n > 1 ? "s" : ""}.` : ".");
}

function noFunction(q, fn, sql) {
  const name = up(fn);
  if (SIGNATURES[name] || FUNCTIONS[name] || ["EXTRACT"].includes(name)) return wrongArguments(q, name);
  const head = `ORA-00904: "${oraName(fn, sql)}": invalid identifier`;
  if (EQUIVALENTS[name]) return `${head} - ${name} n'existe pas en Oracle : utilisez ${EQUIVALENTS[name]}.`;
  const near = closest(name, Object.keys(SIGNATURES));
  return near
    ? `${head} - ${name} n'est pas une fonction Oracle : vouliez-vous dire ${near} ?`
    : `${head} - ${name} n'est pas une fonction Oracle.`;
}

// ── Syntaxe ──────────────────────────────────────────────────────────────────

const STATEMENTS = ["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "CREATE", "ALTER", "DROP",
  "COMMIT", "ROLLBACK", "SAVEPOINT", "GRANT", "REVOKE", "TRUNCATE", "MERGE", "BEGIN", "DESC", "DESCRIBE"];
const CLAUSE_WORDS = ["SELECT", "FROM", "WHERE", "GROUP", "ORDER", "HAVING", "JOIN", "INNER", "OUTER",
  "LEFT", "DISTINCT", "BETWEEN", "EXISTS", "UNION", "MINUS", "INTERSECT", "VALUES", "INSERT", "UPDATE",
  "DELETE", "INTO", "CREATE", "TABLE"];
const CLAUSE_ORDER = { FROM: 1, WHERE: 2, GROUP: 3, HAVING: 3, ORDER: 5 };
const COMPARISON = ["=", "<>", "!=", "<", "<=", ">", ">="];
const ORDER_HINT = "ordre des clauses : SELECT … FROM … WHERE … GROUP BY … HAVING … ORDER BY …";

// Typographie copiée d'un PDF ou d'un traitement de texte.
const TYPO = /[’‘«»“”]/;

function unrecognized(q, token) {
  if (token.startsWith("'")) return unterminated(token);
  if (token.startsWith('"')) {
    return "ORA-01740: missing double quote in identifier - guillemet double fermant manquant " +
      "(pour une chaîne, utilisez des apostrophes : 'texte').";
  }
  return invalidCharacter(token);
}

function unterminated(token) {
  const start = token.length > 20 ? `${token.slice(0, 20)}…` : token;
  return `ORA-01756: quoted string not properly terminated - l'apostrophe ouverte devant ${start} ` +
    "n'est pas refermée (pour une apostrophe dans le texte, doublez-la : 'O''NEIL').";
}

function invalidCharacter(token) {
  const ch = [...token].find((c) => TYPO.test(c)) ?? token[0];
  if (/[’‘]/.test(ch)) {
    return `ORA-01756: quoted string not properly terminated - ${ch} est une apostrophe typographique ` +
      "(copiée d'un PDF ou d'un traitement de texte) : retapez-la au clavier, 'texte'.";
  }
  if (TYPO.test(ch)) {
    return `ORA-00911: invalid character - ${ch} est un guillemet typographique : une chaîne s'écrit entre ` +
      "apostrophes droites, 'texte'.";
  }
  return `ORA-00911: invalid character - le caractère ${ch} n'est pas permis ici.`;
}

// Chaîne ou identifiant non refermé, typographie : erreurs de lecture, prioritaires sur toute autre.
function lexicalError(q) {
  for (const [kind, text] of q.t) {
    if (kind === "str" && (text.length < 2 || !text.endsWith("'"))) return unterminated(text);
    if (kind === "qid" && text.startsWith('"') && (text.length < 2 || !text.endsWith('"'))) {
      return unrecognized(q, text);
    }
    if (TYPO.test(text)) return invalidCharacter(text);
  }
  return null;
}

// Refus d'un contrôle strict (checkOracle) : une erreur de lecture ou un mot-clé mal orthographié
// passe avant (« GROUPE BY » fait de GROUPE un alias, et le contrôle croit au GROUP BY manquant).
export function explainStrict(sql, strict, schema = () => ({})) {
  try {
    return strictFirst(sql, strict, schema);
  } catch {
    return strict;
  }
}

function strictFirst(sql, strict, schema) {
  const q = new Query(sql);
  const lexical = lexicalError(q);
  if (lexical) return lexical;
  const typo = misspelledKeyword(q, schema() ?? {});
  return typo ?? strict;
}

// Alias de colonne ou de table bien placé (« AS ordre », « villeDep ordre, », « FROM Vol groupe
// WHERE ») : un nom français proche d'un mot-clé (ORDRE, GROUPE, VALEUR) n'est pas une faute.
function isAlias(q, k) {
  if (q.word(k - 1) === "AS") return true;
  const next = k + 1 < q.t.length ? q.t[k + 1] : null;
  const ends = next === null || q.isOp(k + 1, ",", ")", ";") ||
    ["FROM", "WHERE", "GROUP", "ORDER", "HAVING", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS",
      "NATURAL", "ON", "UNION", "MINUS", "INTERSECT", "EXCEPT", "FETCH", "CONNECT", "START"].includes(q.word(k + 1));
  return ends && (q.isName(k - 1) || q.isOp(k - 1, ")") || ["num", "str"].includes(q.t[k - 1]?.[0]));
}

function misspelledKeyword(q, schema) {
  const t = q.t;
  const known = new Set(Object.entries(schema).flatMap(([n, cols]) => [n, ...cols]).map(up));
  // Un alias ne compte que s'il sert (« P.col ») : « FROM Pilote WHER » fait de WHER un alias.
  for (let k = 0; k + 1 < t.length; k++) if (q.isName(k) && q.isOp(k + 1, ".")) known.add(up(t[k][1]));
  for (let k = 0; k < t.length; k++) {
    const w = q.word(k);
    if (!w || KEYWORDS.has(w) || known.has(w) || w.length < 4 || q.isOp(k + 1, "(") ||
        q.isOp(k - 1, ".") || q.isOp(k + 1, ".") || isAlias(q, k)) continue;
    const kw = CLAUSE_WORDS.find((c) => c !== w && distance(w, c) <= (c.length >= 6 ? 2 : 1));
    if (!kw) continue;
    const code = kw === "FROM" && q.info[k].clause === "SELECT"
      ? "ORA-00923: FROM keyword not found where expected"
      : k + 1 < t.length ? q.notValid(k + 1) : "ORA-00933: SQL command not properly ended";
    return `${code} - ${t[k][1]} n'est pas un mot-clé : vouliez-vous dire ${kw} ?`;
  }
  return null;
}

// Erreur de syntaxe : cherche dans la requête d'origine la cause la plus probable.
function syntax(q, schema, near) {
  const t = q.t;
  if (!t.length) return near !== null ? `Erreur de syntaxe près de ${near}.` : "Requête vide.";
  // 1. Instruction inconnue (SELCT).
  const first = q.word(0);
  if (first && !STATEMENTS.includes(first)) {
    const near1 = closest(first, STATEMENTS);
    return "ORA-00900: invalid SQL statement - " +
      (near1 ? `${t[0][1]} : vouliez-vous dire ${near1} ?` : `une instruction commence par SELECT, INSERT, UPDATE…`);
  }
  // 2. Parenthèses.
  let depth = 0;
  for (let k = 0; k < t.length; k++) {
    if (q.isOp(k, "(")) depth++;
    else if (q.isOp(k, ")") && --depth < 0) {
      return `${q.notValid(k)} - parenthèse fermante en trop.`;
    }
  }
  if (depth > 0) {
    return `ORA-00907: missing right parenthesis - il manque ${depth} parenthèse${depth > 1 ? "s" : ""} ` +
      "fermante" + (depth > 1 ? "s." : ".");
  }
  // 3. Mot-clé mal orthographié (FORM, WHER, GROUPE).
  const typo = misspelledKeyword(q, schema);
  if (typo) return typo;
  for (let k = 0; k < t.length; k++) {
    const w = q.word(k);
    const { clause, depth: d } = q.info[k];
    // 4. Virgule en trop.
    if (q.isOp(k, ",") && (k + 1 >= t.length || q.isOp(k + 1, ")") ||
        ["FROM", "WHERE", "GROUP", "ORDER", "HAVING", "UNION", "MINUS", "INTERSECT"].includes(q.word(k + 1)))) {
      const next = k + 1 < t.length ? t[k + 1][1] : "la fin";
      return `ORA-00936: missing expression - virgule en trop avant ${next}.`;
    }
    // 5. DISTINCT ailleurs qu'en tête du SELECT.
    if (w === "DISTINCT" && q.word(k - 1) !== "SELECT" && q.info[k].agg === 0 &&
        !(q.isOp(k - 1, "(") && AGGREGATES.has(q.word(k - 2) ?? ""))) {
      return "ORA-03045: DISTINCT or UNIQUE keyword in select_list of SELECT statement - DISTINCT se place " +
        "juste après SELECT (SELECT DISTINCT a, b) et porte sur la ligne entière.";
    }
    // 6. IN sans parenthèses.
    if (w === "IN" && k + 1 < t.length && !q.isOp(k + 1, "(")) {
      const comma = t.findIndex((x, m) => m > k && x[0] === "op" && x[1] === ",");
      return `${comma > 0 ? q.notValid(comma) : "Erreur de syntaxe"} - la liste d'IN s'écrit entre ` +
        "parenthèses : IN ('A', 'B').";
    }
    // 7. BETWEEN sans AND.
    if (w === "BETWEEN") {
      let m = k + 1;
      while (m < t.length && !(q.info[m].depth === d && ["AND", "OR", "WHERE", "GROUP", "ORDER", "HAVING"]
        .includes(q.word(m)))) m++;
      if (q.word(m) !== "AND") {
        return "ORA-02000: missing AND keyword - BETWEEN s'écrit BETWEEN borne1 AND borne2.";
      }
    }
    // 8. Condition sans AND : « salaire > 1000 adresse = 'NICE' ».
    if (["WHERE", "HAVING", "ON"].includes(clause) && k > 0 && q.isName(k) &&
        (["num", "str", "qid"].includes(t[k - 1][0]) || (q.isName(k - 1) && !q.isOp(k - 2, "."))) &&
        (COMPARISON.includes(t[k + 1]?.[1]) || ["IS", "LIKE", "IN", "BETWEEN", "NOT"].includes(q.word(k + 1) ?? "")) &&
        ![...COMPARISON, "("].includes(t[k - 1][1])) {
      return `${q.notValid(k)} - il manque AND (ou OR) entre deux conditions, avant ${t[k][1]}.`;
    }
  }
  // 9. Ordre des clauses et virgule manquante, bloc par bloc.
  const seen = new Map();
  for (let k = 0; k < t.length; k++) {
    const w = q.word(k);
    const key = `${q.info[k].block}:${q.info[k].depth}`;
    if (w === "SELECT") seen.set(key, 0);
    const rank = CLAUSE_ORDER[w];
    if (rank && (!["GROUP", "ORDER"].includes(w) || q.word(k + 1) === "BY") && seen.has(key)) {
      if (rank < seen.get(key)) return `${q.notValid(k)} - ${ORDER_HINT}`;
      seen.set(key, rank);
    }
  }
  for (let k = 0; k < t.length; k++) {
    if (q.word(k) !== "SELECT") continue;
    let end = k + 1;
    while (end < t.length && !(q.info[end].depth === q.info[k].depth && q.word(end) === "FROM")) end++;
    for (const [a, b] of q.splitTop(k + 1, end)) {
      const names = [];
      for (let m = a; m < b; m++) {
        if (q.isName(m) && !q.isOp(m - 1, ".")) names.push(m);
        else if (!q.isOp(m, ".")) { names.length = 0; break; }
      }
      if (names.length >= 3) {
        const [x, y, z] = names.map((m) => t[m][1]);
        return `ORA-00923: FROM keyword not found where expected - virgule manquante entre ${y} et ${z} ? ` +
          `(« ${x} ${y} » se lit : la colonne ${x} renommée ${y}).`;
      }
    }
  }
  // 10. Requête interrompue (WHERE, AND, virgule… en dernier).
  const last = t[t.length - 1];
  if (near === null && (KEYWORDS.has(up(last[1])) || ["op"].includes(last[0]))) {
    return `ORA-00936: missing expression - la requête s'arrête après ${last[1]} : il manque la suite.`;
  }
  // Repli : le jeton signalé par SQLite.
  const k = near !== null ? t.findIndex(([, text]) => same(text, near)) : -1;
  const advice = "vérifiez ce qui précède (virgule manquante ou en trop, mot-clé mal orthographié, " +
    `parenthèse, apostrophe, ${ORDER_HINT}).`;
  if (k >= 0) return `${q.notValid(k)} - ${advice}`;
  return near !== null ? `Erreur de syntaxe près de ${near} : ${advice}` : `Requête incomplète : ${advice}`;
}

// ── Point d'entrée ───────────────────────────────────────────────────────────

export function explainError(sql, message, schema = () => ({})) {
  // Une explication ne doit jamais faire perdre l'erreur : au pire, le message d'origine.
  try {
    return explain(sql, String(message ?? ""), schema);
  } catch {
    return String(message ?? "");
  }
}

function explain(sql, message, schema) {
  if (/^(ORA|SP2|PLS)-/.test(message) || message.startsWith("Requête interrompue")) return message;
  let cache = null;
  const db = () => (cache ??= schema() ?? {});
  const code = (sql ?? "").replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
  if (/FOREIGN KEY constraint failed/i.test(message)) {
    return "ORA-02291 / ORA-02292: integrity constraint violated - clé étrangère vers une ligne absente, " +
      "ou suppression d'une ligne encore référencée.";
  }
  for (const [re, hint] of NOT_SIMULATED) if (re.test(code)) return hint;
  const q = new Query(sql);
  const lexical = lexicalError(q);
  if (lexical) return lexical;
  let m;
  if ((m = /ambiguous column name: (\S+)/i.exec(message))) return ambiguous(q, db(), m[1], sql);
  if ((m = /no such column: (\S+)/i.exec(message))) return noColumn(q, db(), m[1], sql);
  if ((m = /has no column named (\S+)/i.exec(message))) return noColumn(q, db(), m[1], sql);
  if ((m = /no such table: (\S+)/i.exec(message))) return noTable(db(), m[1]);
  if ((m = /misuse of aggregate(?: function)?:? (\w+)\(\)/i.exec(message))) return misusedAggregate(q, m[1]);
  if ((m = /wrong number of arguments to function (\w+)\(\)/i.exec(message))) return wrongArguments(q, m[1]);
  if ((m = /no such function: (\w+)/i.exec(message))) return noFunction(q, m[1], sql);
  if ((m = /sub-select returns (\d+) columns - expected 1/i.exec(message))) {
    return `ORA-00913: too many values - la sous-requête renvoie ${m[1]} colonnes alors qu'il n'en faut ` +
      "qu'une ici : gardez une seule colonne dans son SELECT, ou comparez une liste, (a, b) IN (SELECT a, b …).";
  }
  if (/row value misused/i.test(message) || /table ora-01427_* #\d+ has \d+ values for 1 columns/i.test(message)) {
    return "ORA-00913: too many values - une sous-requête comparée par =, <, > … doit renvoyer une seule " +
      "colonne : gardez-en une dans son SELECT, ou comparez une liste, (a, b) IN (SELECT a, b …).";
  }
  if ((m = /SELECTs to the left and right of (\w+) do not have the same number of result columns/i.exec(message))) {
    const op = up(m[1]) === "EXCEPT" && /\bMINUS\b/i.test(code) ? "MINUS" : up(m[1]);
    return "ORA-01789: query block has incorrect number of result columns - les SELECT reliés par " +
      `${op} doivent renvoyer le même nombre de colonnes, dans le même ordre et de types compatibles.`;
  }
  if ((m = /ORDER BY term out of range - should be between 1 and (\d+)/i.exec(message))) {
    return "ORA-01785: ORDER BY item must be the number of a SELECT-list expression - ORDER BY n désigne " +
      `la n-ième colonne du SELECT, qui en a ${m[1]}.`;
  }
  if ((m = /unrecognized token: "(.*)"$/is.exec(message))) return unrecognized(q, m[1]);
  if ((m = /near "(.*)": syntax error/is.exec(message))) return syntax(q, db(), m[1]);
  if (/incomplete input/i.test(message)) return syntax(q, db(), null);
  return message;
}
