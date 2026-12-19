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

import { Rewriter, KEYWORDS } from "./oracle-compat.js";
import { FUNCTIONS, AGGREGATES, distance, closest, argumentsError, functionError } from "./oracle-functions.js";
import { readQuery } from "./query-reading.js";
import { FOREIGN, TYPES } from "./oracle-types.js";

// ── Schéma ───────────────────────────────────────────────────────────────────

// Tables et vues de la base SQLite ouverte (hors tables internes de la simulation), avec ses tables
// temporaires : le dictionnaire de la session (User_Tables…, Tab) y est.
const TEMPORARY = Symbol("tables temporaires");

export function schemaOf(db) {
  const out = {};
  // Types déclarés, sous la clé symbole TYPES (oracle-types.js) : { table: [colonnes] } ne change pas.
  const types = {};
  out[TYPES] = types;
  // Tables temporaires (le dictionnaire de la session) : absentes des listes proposées à l'étudiant.
  const temporary = new Set();
  out[TEMPORARY] = temporary;
  out[FOREIGN] = () => foreignKeys(db, Object.keys(types));
  try {
    const res = db.exec("SELECT name, temp FROM (SELECT name, type, 0 AS temp FROM sqlite_master UNION ALL" +
      " SELECT name, type, 1 FROM sqlite_temp_master) WHERE type IN ('table', 'view')" +
      " AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'ora\\_\\_%' ESCAPE '\\' AND name <> 'DUAL'");
    for (const [name, temp] of res.length ? res[0].values : []) {
      if (temp) temporary.add(name);
      try {
        const info = db.exec(`PRAGMA table_info("${String(name).replace(/"/g, '""')}")`);
        out[name] = info.length ? info[0].values.map((r) => r[1]) : [];
        types[name] = info.length ? info[0].values.map((r) => r[2]) : [];
      } catch {
        out[name] = [];   // vue dont une table ou une colonne a disparu : les autres objets restent lus
      }
    }
  } catch {
    // Base fermée ou illisible : explication sans schéma.
  }
  return out;
}

// Clés étrangères d'une colonne des tables names. key null : clé primaire de la table parente.
function foreignKeys(db, names) {
  const out = [];
  for (const table of names) {
    let rows = [];
    try {
      rows = db.exec(`PRAGMA foreign_key_list("${table.replace(/"/g, '""')}")`)[0]?.values ?? [];
    } catch { /* vue invalide : pas de clé */ }
    for (const [id, , parent, column, key] of rows) {
      if (rows.filter((r) => r[0] === id).length > 1) continue;
      out.push({ table: up(table), column: up(column), parent: up(parent), key: key === null ? null : up(key) });
    }
  }
  return out;
}

// ── Outils ───────────────────────────────────────────────────────────────────

const up = (s) => String(s).toUpperCase();
const same = (a, b) => up(a) === up(b);

// distance, closest : rapprochement de noms, dans oracle-functions.js.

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
    this.ctes = this.withColumns();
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
  // bloc SELECT, profondeur d'agrégat (dans les parenthèses d'un COUNT(…) : 1). this.parents :
  // bloc qui englobe chaque bloc SELECT (0 : l'instruction elle-même).
  clauses() {
    const info = [];
    const stack = [{ clause: null, block: 0, agg: 0, outer: 0 }];
    this.groupBlocks = new Set();
    this.parents = [null];
    let blocks = 0;
    for (let k = 0; k < this.t.length; k++) {
      const top = stack[stack.length - 1];
      const w = this.word(k);
      if (w === "SELECT") { top.clause = "SELECT"; top.block = ++blocks; this.parents[blocks] = top.outer; }
      else if (w === "JOIN") top.clause = "FROM";
      else if (["FROM", "WHERE", "HAVING", "ON", "SET", "VALUES"].includes(w)) top.clause = w;
      else if ((w === "GROUP" || w === "ORDER") && this.word(k + 1) === "BY") {
        top.clause = w;
        if (w === "GROUP") this.groupBlocks.add(top.block);
      }
      info.push({ clause: top.clause, block: top.block, agg: top.agg, depth: stack.length - 1 });
      if (this.isOp(k, "(")) {
        const agg = AGGREGATES.has(this.word(k - 1) ?? "") ? 1 : 0;
        stack.push({ clause: top.clause, block: top.block, agg: top.agg + agg, outer: top.block });
      } else if (this.isOp(k, ")") && stack.length > 1) {
        stack.pop();
      }
    }
    return info;
  }

  // Tables, vues et sous-requêtes nommées dans les FROM, JOIN, INTO, UPDATE et DELETE sans FROM
  // (relations de la Lecture) : { table, alias, cols? (sous-requête : noms de son SELECT),
  // inner? (sous-requête : son bloc), block (bloc SELECT qui les lit ; 0 : table visée par
  // INSERT, UPDATE ou DELETE), source (élément du FROM, entre virgules : les tables d'une jointure
  // ANSI en partagent un), joined (membre d'une jointure ANSI) }.
  fromItems() {
    return readQuery(this).relations.map((r) => ({
      table: r.table === null ? null : this.bare(r.table),
      alias: r.alias === null ? null : this.bare(r.alias),
      ...(r.open === null ? {} : { cols: this.selectNames(r.open + 1, r.close), inner: this.info[r.open + 1]?.block }),
      block: this.info[r.at].block,
      source: r.source,
      joined: r.joined,
    }));
  }

  // Colonnes des CTE (WITH nom [(colonnes)] AS (SELECT …), …) : nom en majuscules → colonnes.
  withColumns() {
    const out = new Map();
    for (let k = 0; k < this.t.length; k++) {
      if (this.word(k) !== "WITH") continue;
      let m = k + 1;
      if (this.word(m) === "RECURSIVE") m++;
      while (this.isName(m)) {
        const name = up(this.bare(m));
        let cols = null;
        m++;
        if (this.isOp(m, "(")) {
          const close = this.matchParen(m, this.t.length);
          if (close === null) break;
          cols = this.splitTop(m + 1, close).map(([a]) => this.bare(a));
          m = close + 1;
        }
        if (this.word(m) !== "AS" || !this.isOp(m + 1, "(")) break;
        const close = this.matchParen(m + 1, this.t.length);
        if (close === null) break;
        out.set(name, { cols: cols ?? this.selectNames(m + 2, close), block: this.info[m + 2].block });
        m = close + 1;
        if (!this.isOp(m, ",")) break;
        m++;
      }
    }
    return out;
  }

  // Noms des colonnes renvoyées par le SELECT de [a, b) (dernier identifiant de chaque élément ;
  // « * » ou « t.* », développés par columnsOf d'après le schéma).
  selectNames(a, b) {
    if (this.word(a) !== "SELECT") return [];
    let end = b;
    for (let m = a + 1; m < b; m++) {
      if (this.info[m].depth === this.info[a].depth && this.word(m) === "FROM") { end = m; break; }
    }
    const start = ["DISTINCT", "ALL"].includes(this.word(a + 1)) ? a + 2 : a + 1;
    return this.splitTop(start, end).map(([x, y]) => {
      if (this.isOp(y - 1, "*") && (y - 1 === x || (this.isOp(y - 2, ".") && y - 3 === x))) {
        return y - 1 === x ? "*" : `${this.bare(x)}.*`;
      }
      for (let m = y - 1; m >= x; m--) if (["id", "qid"].includes(this.t[m][0])) return this.bare(m);
      return "?";
    });
  }

  // Blocs SELECT des citations de col sans préfixe (0 : hors de tout SELECT, dans INSERT,
  // UPDATE ou DELETE), dans l'ordre du texte.
  blocksOf(col) {
    const out = [];
    for (let k = 0; k < this.t.length; k++) {
      if (["id", "qid"].includes(this.t[k][0]) && same(this.bare(k), col) && !this.isOp(k - 1, ".") &&
          !this.isOp(k + 1, ".")) out.push(this.info[k].block);
    }
    return out;
  }

  // Portée d'une colonne citée dans le bloc b : b, puis les blocs qui l'englobent, du plus proche
  // au plus lointain. La table où INSERT insère n'est pas lue par son SELECT ni par ses VALUES.
  chain(b) {
    const out = [];
    for (let x = b; x !== null && x !== undefined; x = this.parents[x]) {
      if (x === 0 && b !== 0 && this.word(0) === "INSERT") break;
      out.push(x);
      if (x === 0) break;
    }
    return out;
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
}

// Tables du schéma : nom exact (casse d'origine) d'une table, ou null.
function tableName(schema, name) {
  return Object.keys(schema).find((t) => same(t, name)) ?? null;
}

function columnsOf(schema, q, item, seen = new Set()) {
  const cte = item.cols ? null : item.table && q.ctes.get(up(item.table));   // un CTE masque la table
  if (item.cols || cte) {
    // Vue en ligne ou CTE : ses colonnes, « * » et « t.* » développés d'après les tables de son bloc.
    if (seen.has(item)) return [];
    seen.add(item);
    const [cols, block] = item.cols ? [item.cols, item.inner] : [cte.cols, cte.block];
    const from = q.items.filter((i) => i.block === block);
    return cols.flatMap((c) => {
      if (c === "*") return from.flatMap((i) => columnsOf(schema, q, i, seen));
      if (!c.endsWith(".*")) return [c];
      const owner = from.find((i) => same(i.alias ?? i.table ?? "", c.slice(0, -2)));
      return owner ? columnsOf(schema, q, owner, seen) : [];
    });
  }
  const t = item.table && tableName(schema, item.table);
  return t ? schema[t] : [];
}

function hasColumn(cols, col) {
  return cols.some((c) => same(c, col));
}

// ── Constructions Oracle non simulées ────────────────────────────────────────

// Requête hiérarchique laissée non traduite (oracle-run.js en décide d'après le texte traduit).
export const HIERARCHY_NOT_SIMULATED = "Cette forme de requête hiérarchique n'est pas simulée (simulée : " +
  "des tables, vues, requêtes WITH ou tables dérivées reliées par JOIN, sans virgule dans le FROM, ni sous-requête dans CONNECT BY, ni " +
  "CONNECT_BY_ISCYCLE) : sinon, utilisez une requête récursive WITH.";

// FETCH … WITH TIES laissé par la traduction (oracle-analytic.js) : SQLite bute sur FETCH.
const TIES_NOT_SIMULATED = "FETCH … WITH TIES n'est pas simulé ici pour cette requête (non simulé : un * " +
  "avec un tri par position, après UNION, INTERSECT ou MINUS un tri qui n'est ni une position ni une colonne " +
  "de la 1re requête, ORDER SIBLINGS BY) : exécutez cette requête sous Oracle, ou comparez à la valeur de la " +
  "n-ième ligne (… >= ALL (SELECT …), MAX).";
const PERCENT_NOT_SIMULATED = "FETCH FIRST … PERCENT ROWS n'est pas simulé dans une sous-requête corrélée (non " +
  "simulé) : exécutez cette requête sous Oracle.";
const RECURSIVE_WINDOW = "Une fonction analytique (… OVER (…)) dans l'étape récursive d'un WITH n'est pas " +
  "simulée ici : exécutez cette requête sous Oracle, ou appliquez la fonction dans la requête qui lit le WITH.";

const NOT_SIMULATED = [
  [/\bROWNUM\b/i, "ROWNUM n'est pas simulé : utilisez FETCH FIRST n ROWS ONLY (après ORDER BY)."],
  [/\(\s*\+\s*\)/, "La jointure externe (+) n'est pas simulée : utilisez LEFT JOIN … ON …."],
];
// Vue du dictionnaire citée et absente de la base (pages des TD ; ALL_, DBA_ et USER_INDEXES dans la
// session, qui simule les autres) : l'erreur de SQLite n'en dit rien d'utile.
const DICTIONARY_VIEW = /\b(?:USER|ALL|DBA)_(?:TABLES|TAB_COLUMNS|CONSTRAINTS|CONS_COLUMNS|OBJECTS|VIEWS|INDEXES)\b/gi;
const DICTIONARY_NOT_SIMULATED = "Les vues du dictionnaire de données Oracle ne sont pas simulées ici : " +
  "exécutez cette requête sous Oracle.";

// ── Colonnes et tables ───────────────────────────────────────────────────────

// Résolution de col comme Oracle : pour chaque citation sans préfixe, les tables du premier bloc
// de sa portée qui ont cette colonne ([] : aucune ne l'a). { block, owners }[] dans l'ordre du texte.
function resolutions(q, schema, col) {
  return q.blocksOf(col).map((block) => {
    for (const b of q.chain(block)) {
      const owners = q.items.filter((i) => i.block === b && hasColumn(columnsOf(schema, q, i), col));
      if (owners.length) return { block, owners };
    }
    return { block, owners: [] };
  });
}

// « appears in X and Y » d'Oracle 23ai : parmi les éléments du FROM (séparés par des virgules)
// qui ont la colonne, les deux derniers, le dernier d'abord. Un élément sans nom : jointure ANSI,
// vue en ligne ; une jointure qui a elle-même deux de ces tables : « appears in  and ».
function appearsIn(owners, sql) {
  const sources = [];
  for (const i of owners) {
    const last = sources[sources.length - 1];
    if (last && last.source === i.source) last.count++;
    else sources.push({ source: i.source, count: 1, item: i });
  }
  if (sources.some((x) => x.item.joined && x.count >= 2)) return "appears in  and ";
  const name = ({ item }) => (item.joined || !item.table ? "" : oraName(item.table, sql));
  const [a, b] = sources.slice(-2).reverse().map(name);
  return `appears in ${a} and ${b}`;
}

function ambiguous(q, schema, name, sql) {
  const parts = name.split(".");
  const col = parts[parts.length - 1];
  // « main.P.numPil » : deux tables du FROM portent le même alias.
  if (parts.length >= 2) {
    const alias = parts[parts.length - 2];
    const twins = q.items.filter((i) => i.alias && same(i.alias, alias));
    if (twins.length >= 2) {
      const tables = twins.map((i) => i.table ?? "(sous-requête)");
      return `ORA-00918: ${up(col)}: column ambiguously specified - ${appearsIn(twins, sql)}` +
        ` - les tables ${list(tables)} portent le même alias ${alias} : donnez-leur des alias différents.`;
    }
  }
  // Tables du bloc où la citation ambiguë est résolue ; à défaut, toutes celles de l'instruction.
  const owners = resolutions(q, schema, col).find((r) => r.owners.length >= 2)?.owners ??
    q.items.filter((i) => hasColumn(columnsOf(schema, q, i), col));
  const head = `ORA-00918: ${oraName(col, sql)}: column ambiguously specified` +
    (owners.length >= 2 ? ` - ${appearsIn(owners, sql)}` : "");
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
  // Portée : la citation qu'aucune table visible ne résout, puis les tables de son bloc et des
  // blocs qui l'englobent, du plus proche au plus lointain (UPDATE T SET c = (SELECT kx FROM U) :
  // U, puis T). Citation introuvable : toutes les tables de l'instruction.
  const block = resolutions(q, schema, col).find((r) => !r.owners.length)?.block ?? null;
  const groups = block === null ? [items] : q.chain(block).map((b) => items.filter((i) => i.block === b));
  const visible = groups.flat();
  const elsewhere = Object.keys(schema).filter((t) => hasColumn(schema[t], col) &&
    !visible.some((i) => i.table && same(i.table, t)));
  if (!items.length && !q.t.some((_, k) => q.word(k) === "FROM")) {
    return elsewhere.length
      ? `la requête n'a pas de FROM : ${col} est une colonne de ${list(elsewhere, "ou de")} ` +
        `(SELECT … FROM ${elsewhere[0]}).`
      : "la requête n'a pas de FROM : précisez la table interrogée.";
  }
  // Portée : les tables du bloc où la colonne est écrite passent avant celles des blocs qui
  // l'englobent (UPDATE T SET c = (SELECT kx FROM U) : U, puis T).
  const scoped = groups[0] ?? [];
  if (block === 0 && scoped.length === 1 && scoped[0].table && ["INSERT", "UPDATE", "DELETE"].includes(q.word(0))) {
    // Colonne de la table visée : liste de INSERT, SET ou WHERE de l'UPDATE ou du DELETE.
    const cols = columnsOf(schema, q, scoped[0]);
    const near = closest(col, cols);
    const what = `la table ${tableName(schema, scoped[0].table) ?? scoped[0].table} n'a pas de colonne ${col}`;
    if (near) return `${what} : vouliez-vous dire ${near} ?`;
    if (cols.length) return `${what} (colonnes : ${cols.join(", ")}).`;
  }
  const names = visible.map((i) => i.table ?? q.label(i));
  const target = block > 0 && q.word(0) === "INSERT"
    ? items.find((i) => i.block === 0 && i.table && hasColumn(columnsOf(schema, q, i), col)) : null;
  if (target) {
    return `la colonne ${col} n'appartient à aucune table du FROM (${list(names)}) : elle est dans ` +
      `${target.table}, la table où l'on insère, que le SELECT ne lit pas.`;
  }
  // Une table qui a exactement cette colonne l'emporte sur un nom approchant.
  if (elsewhere.length) {
    return `la colonne ${col} n'appartient à aucune table du FROM (${list(names)}) : elle est dans ` +
      `${list(elsewhere, "ou dans")}. Ajoutez cette table au FROM avec sa condition de jointure.`;
  }
  for (const group of groups) {
    const near = closest(col, group.flatMap((i) => columnsOf(schema, q, i)));
    if (near) {
      const owner = group.find((i) => columnsOf(schema, q, i).includes(near));
      return `aucune table du FROM n'a de colonne ${col} : vouliez-vous dire ${near} (${q.label(owner)}) ?`;
    }
  }
  const near2 = closest(col, Object.values(schema).flat());
  if (near2) return `aucune table de la base n'a de colonne ${col} : vouliez-vous dire ${near2} ?`;
  const shown = visible.filter((i) => columnsOf(schema, q, i).length).slice(0, 3)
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
  const names = Object.keys(schema).sort((a, b) => a.localeCompare(b));
  const near = closest(bare, names);
  if (near) return `${head} - vouliez-vous dire ${near} ?`;
  const tables = names.filter((n) => !schema[TEMPORARY]?.has(n));
  return tables.length ? `${head} - tables de la base : ${tables.join(", ")}.` : head;
}

// ── Agrégats ─────────────────────────────────────────────────────────────────

function misusedAggregate(q, fn) {
  const calls = q.calls(fn);
  const nested = calls.find(({ k }) => q.info[k].agg > 0) ??
    [...AGGREGATES].flatMap((a) => q.calls(a)).find(({ k }) => q.info[k].agg > 0);
  // Avec GROUP BY, un agrégat imbriqué est traduit (Nested, oracle-compat.js) : seul reste ici
  // celui d'un bloc sans GROUP BY, que checkOracle refuse d'ordinaire avant.
  if (nested && !q.groupBlocks.has(q.info[nested.k].block)) {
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

// ── Fonctions analytiques ────────────────────────────────────────────────────

// Fonction analytique (… OVER (…)) hors du SELECT et de l'ORDER BY, ou argument d'un agrégat :
// SQLite dit « misuse of window function ». Oracle cite la première du texte : dans WHERE, ON,
// GROUP BY, START WITH, CONNECT BY ou SET, ORA-00934 pour un agrégat (SUM(…) OVER),
// ORA-30483 pour une fonction de fenêtrage ; dans HAVING ou un agrégat, toujours ORA-30483.
const ROW_CLAUSES = { WHERE: "WHERE", ON: "ON", GROUP: "GROUP BY", START: "START WITH", CONNECT: "CONNECT BY", SET: "SET" };
function misusedWindow(q) {
  const reading = readQuery(q);
  for (let k = 0; k + 1 < q.t.length; k++) {
    const name = q.word(k);
    if (!name || !q.isOp(k + 1, "(") || q.isOp(k - 1, ".")) continue;
    const close = q.matchParen(k + 1, q.t.length);
    if (close === null) continue;
    let over = close + 1;                          // IGNORE NULLS, FROM LAST avant OVER
    while (over < close + 5 && ["IGNORE", "RESPECT", "NULLS", "FROM", "FIRST", "LAST"].includes(q.word(over))) over++;
    if (q.word(over) !== "OVER") continue;
    let clause = q.info[k].clause;
    const sel = reading.selectOf(k);
    if (sel) {
      const before = Object.entries(sel.clauses).filter(([, p]) => p < k).sort((a, b) => b[1] - a[1]);
      clause = before.length ? before[0][0] : "SELECT";
      if (sel.ons.some(([a, b]) => k >= a && k < b)) clause = "ON";
    }
    const call = `${name}(…) OVER (…)`;
    if (q.info[k].agg > 0 || clause === "HAVING") {
      return "ORA-30483: window  functions are not allowed here - une fonction analytique se calcule en " +
        `dernier, sur les lignes du résultat : ${call} ne peut être ni l'argument d'un agrégat ni dans ` +
        "HAVING. Calculez-la dans une sous-requête du FROM, puis utilisez sa colonne au-dessus.";
    }
    if (!(clause in ROW_CLAUSES)) continue;
    const where = ROW_CLAUSES[clause];
    const head = AGGREGATES.has(name) ? "ORA-00934: group function is not allowed here"
      : "ORA-30483: window  functions are not allowed here";
    return `${head} - ${call} se calcule sur les lignes du résultat, après ${where === "SET" ? "la lecture des lignes" : where} : ` +
      "il n'a sa place que dans le SELECT et l'ORDER BY. Calculez-le dans une sous-requête du FROM " +
      "(SELECT …, " + call + " AS x FROM …), puis filtrez sur x au-dessus.";
  }
  return null;
}

// Agrégat DISTINCT dans une fenêtre que la traduction n'a pas réécrit (STDDEV, VARIANCE… : COUNT,
// MIN, MAX, SUM et AVG le sont, voir oracle-analytic.js).
function distinctWindow(q) {
  for (let k = 0; k + 2 < q.t.length; k++) {
    if (!q.isOp(k + 1, "(") || !["DISTINCT", "UNIQUE"].includes(q.word(k + 2))) continue;
    const close = q.matchParen(k + 1, q.t.length);
    if (close === null || q.word(close + 1) !== "OVER") continue;
    return `${q.word(k)}(DISTINCT …) OVER (…) n'est pas simulé ici : exécutez cette requête sous Oracle, ` +
      `ou calculez ${q.word(k)}(DISTINCT …) par partition dans une sous-requête (GROUP BY) jointe à la table.`;
  }
  return null;
}

// ── Fonctions ────────────────────────────────────────────────────────────────

// nom → [min, max (Infinity : sans limite), forme].
function wrongArguments(q, fn) {
  const name = up(fn);
  const calls = q.calls(name);
  if (!FUNCTIONS[name]) return "ORA-00909: invalid number of arguments" + (calls.length ? ` - vérifiez les arguments de ${name}.` : "");
  const { min, max, usage } = FUNCTIONS[name];
  const bad = calls.find(({ args }) => args.length < min || args.length > max) ?? calls[0];
  if (!bad) return `ORA-00909: invalid number of arguments - ${name} s'écrit ${usage}.`;
  return argumentsError(name, bad.args.length, q.word(bad.k + 2) === "DISTINCT");
}

function noFunction(q, fn, sql) {
  const name = up(fn);
  if (FUNCTIONS[name]?.simulated) return wrongArguments(q, name);
  return functionError(name, null, oraName(fn, sql));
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

// ORA-30926 d'un UPDATE dont la sous-requête d'un SET rend plusieurs lignes pour une même ligne de la
// table (setSubqueryRows d'oracle-run.js) : Oracle 23ai lit l'UPDATE comme une jointure.
export function updatedTwice(table) {
  return "ORA-30926: The operation attempted to update the same row twice - la sous-requête du SET rend " +
    `plusieurs lignes pour une même ligne de ${table} : Oracle lit cet UPDATE comme une jointure et ne ` +
    "modifie pas une ligne deux fois. Restreignez la sous-requête (condition plus précise, agrégat) pour " +
    "qu'elle rende au plus une ligne par ligne modifiée.";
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
  // JOIN absent ou mal écrit après INNER, LEFT… : l'erreur d'Oracle le dit déjà (oracle-syntax.js).
  if (/^ORA-(?:02000: missing JOIN|00905)/.test(strict)) return strict;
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
    // « DATE '2024-01-01' » : littéral typé, pas UPDATE mal écrit.
    if (["DATE", "TIMESTAMP", "INTERVAL"].includes(w) && t[k + 1]?.[0] === "str") continue;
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
  const present = new Set(Object.keys(db()).map(up));
  if ((code.match(DICTIONARY_VIEW) ?? []).some((v) => !present.has(up(v)))) return DICTIONARY_NOT_SIMULATED;
  const q = new Query(sql);
  const lexical = lexicalError(q);
  if (lexical) return lexical;
  let m;
  if ((m = /ambiguous column name: (\S+)/i.exec(message))) return ambiguous(q, db(), m[1], sql);
  if ((m = /no such column: (\S+)/i.exec(message))) return noColumn(q, db(), m[1], sql);
  if ((m = /cannot join using column (.+?) - column not present/i.exec(message))) {
    return `ORA-00904: "${up(m[1])}": invalid identifier - USING (${m[1]}) demande une colonne ${m[1]} des deux côtés de la ` +
      "jointure : si les colonnes ont des noms différents, écrivez JOIN … ON a.col1 = b.col2.";
  }
  if ((m = /has no column named (\S+)/i.exec(message))) return noColumn(q, db(), m[1], sql);
  if ((m = /no such table: (\S+)/i.exec(message))) return noTable(db(), m[1]);
  if ((m = /misuse of aggregate(?: function)?:? (\w+)\(\)/i.exec(message))) return misusedAggregate(q, m[1]);
  if (/misuse of window function/i.test(message)) {
    const window = misusedWindow(q);
    if (window) return window;
  }
  if (/DISTINCT is not supported for window functions/i.test(message)) {
    const window = distinctWindow(q);
    if (window) return window;
  }
  if (/near "FETCH": syntax error/i.test(message) && /\bWITH\s+TIES\b/i.test(code)) return TIES_NOT_SIMULATED;
  if (/near "FETCH": syntax error|near "PERCENT"/i.test(message) && /\bPERCENT\s+ROWS?\s+(ONLY|WITH)\b/i.test(code)) return PERCENT_NOT_SIMULATED;
  if (/cannot use window functions in recursive queries/i.test(message)) return RECURSIVE_WINDOW;
  if ((m = /wrong number of arguments to function (\w+)\(\)/i.exec(message))) return wrongArguments(q, m[1]);
  if ((m = /no such function: (\w+)/i.exec(message))) return noFunction(q, m[1], sql);
  if ((m = /sub-select returns (\d+) columns - expected 1/i.exec(message))) {
    return `ORA-00913: too many values - la sous-requête renvoie ${m[1]} colonnes alors qu'il n'en faut ` +
      "qu'une ici : gardez une seule colonne dans son SELECT, ou comparez une liste, (a, b) IN (SELECT a, b …).";
  }
  // Sous-requête d'une comparaison quantifiée (SELECT *), nommée par la CTE de sql-quantifiers.js.
  if ((m = /^table (q_\w*) has (\d+) values for (\d+) columns$/i.exec(message)) &&
      !new RegExp(`(?<![\\w$#])${m[1]}(?![\\w$#])`, "i").test(code)) {
    return `${+m[2] < +m[3] ? "ORA-00947: not enough values" : "ORA-00913: too many values"} - la sous-requête ` +
      `de ALL, ANY ou SOME renvoie ${m[2]} colonne(s) alors qu'il en faut ${m[3]}, autant que de valeurs comparées.`;
  }
  if ((m = /IN\(\.\.\.\) element has (\d+) terms? - expected (\d+)/i.exec(message))) {
    // Oracle lit un élément sans parenthèses de liste comme une valeur seule.
    return +m[1] === 1
      ? `ORA-00906: missing left parenthesis - chaque élément de la liste compare ${m[2]} valeurs : ` +
        `écrivez-le entre parenthèses, (a, b) IN ((1, 'x'), (2, 'y')).`
      : `${+m[1] < +m[2] ? "ORA-00947: not enough values" : "ORA-00913: too many values"} - chaque élément ` +
        `de la liste doit avoir ${m[2]} valeurs, comme la liste comparée.`;
  }
  if (/row value misused/i.test(message)) {
    return "ORA-00913: too many values - une sous-requête comparée par =, <, > … doit renvoyer une seule " +
      "colonne : gardez-en une dans son SELECT, ou comparez une liste, (a, b) IN (SELECT a, b …).";
  }
  if ((m = /SELECTs to the left and right of (UNION ALL|\w+) do not have the same number of result columns/i.exec(message))) {
    const op = up(m[1]) === "EXCEPT" && /\bMINUS\b/i.test(code) ? "MINUS" : up(m[1]);
    return "ORA-01789: query block has incorrect number of result columns - les SELECT reliés par " +
      `${op} doivent renvoyer le même nombre de colonnes, dans le même ordre et de types compatibles.`;
  }
  if ((m = /ORDER BY term out of range - should be between 1 and (\d+)/i.exec(message))) {
    return "ORA-01785: ORDER BY item must be the number of a SELECT-list expression - ORDER BY n désigne " +
      `la n-ième colonne du SELECT, qui en a ${m[1]}.`;
  }
  if ((m = /unrecognized token: "(.*)"$/is.exec(message))) return unrecognized(q, m[1]);
  // FROM t limit USING (k) : USING sans JOIN, une erreur de syntaxe sous Oracle.
  if (/a JOIN clause is required before USING/i.test(message)) return syntax(q, db(), "USING");
  if ((m = /near "(.*)": syntax error/is.exec(message))) return syntax(q, db(), m[1]);
  if (/incomplete input/i.test(message)) return syntax(q, db(), null);
  return message;
}
