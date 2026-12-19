// oracle-recursive.js - WITH récursif, lu comme Oracle 23ai.
//
// Sous Oracle, un élément du WITH est récursif dès que son corps cite son propre nom (même si
// une table porte ce nom) ; le mot RECURSIVE n'existe pas.
//   checkRecursive (contrôle strict, appelé par checkOracle) refuse comme Oracle, dans cet ordre :
//   - WITH RECURSIVE nom … : ORA-02000 (SQLite, lui, l'accepte) ;
//   - élément récursif sans liste de colonnes : ORA-32039 ;
//   - branches réunies par autre chose qu'un UNION ALL final : ORA-32040 ; plus de deux
//     branches : ORA-32041 ;
//   - nom cité dans une sous-requête d'une branche : ORA-32042 ; dans les deux branches : ORA-32043 ;
//   - liste de colonnes de longueur différente de celle du SELECT (récursif ou non) : ORA-32038 ;
//   - nom cité deux fois dans la branche récursive : ORA-32490 ;
//   - DISTINCT, GROUP BY, HAVING ou agrégat dans la branche récursive : ORA-32486.
//   rewriteRecursive (en tête de translateOracle, idempotente) : Oracle admet la branche
//   récursive écrite avant l'initialisation et un corps entre doubles parenthèses, SQLite non :
//   les deux branches sont échangées (ORDER BY, OFFSET, FETCH final restant en place), les
//   parenthèses en trop retirées.
//   expandRecursive (à la suite) : détection des cycles (ORA-32044), clauses SEARCH et CYCLE
//   (voir son commentaire) ; checkClauses refuse leurs fautes avec les codes d'Oracle.
// Tests : scripts/test-oracle-recursive.mjs ; sous Oracle, sonde « WITH récursif ».
import { SqlReader } from "./query-reading.js";
import { AGGREGATES } from "./oracle-functions.js";

const SET_OPS = ["UNION", "INTERSECT", "MINUS", "EXCEPT"];

// Nom d'un identifiant tel qu'Oracle le range : en majuscules, ou tel quel entre guillemets.
function nameAt(r, k) {
  const { kind, text, upper } = r.t[k];
  return kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : upper;
}

// Lecture d'un élément du WITH : branches de son corps au premier niveau ([début, fin[),
// opérateurs qui les séparent, et pour chaque branche les références directes à l'élément
// (dans le FROM de la branche elle-même) et celles faites dans ses sous-requêtes.
function readCte(r, reading, cte) {
  let open = cte.body, close = reading.match(open);
  // Corps entièrement entre parenthèses : ((… UNION ALL …)).
  while (r.isOp(open + 1, "(") && reading.match(open + 1) === close - 1) { open++; close--; }
  const name = nameAt(r, cte.name);
  // WITH internes : un élément de même nom masque celui-ci jusqu'à la fin de son bloc.
  const inner = reading.ctes.filter((c) => c.name > open && c.name < close);
  const hidden = inner.filter((c) => nameAt(r, c.name) === name).map((c) => {
    const b = reading.blocks[reading.blockOf(c.name)];
    return [c.name, b.open === cte.body ? close : reading.match(b.open)];
  });
  const innerBody = (m) => inner.some((c) => m > c.body && m < reading.match(c.body));
  const ops = [], parts = [];
  let a = open + 1;
  for (let m = a, depth = 0; m < close; m++) {
    if (r.isOp(m, "(")) depth++;
    else if (r.isOp(m, ")")) depth--;
    else if (depth === 0 && r.isWord(m, ...SET_OPS)) {
      const all = r.isWord(m, "UNION") && r.isWord(m + 1, "ALL");
      ops.push(all ? "UNION ALL" : r.t[m].upper);
      parts.push([a, m]);
      a = m + (all ? 2 : 1);
    }
  }
  parts.push([a, close]);
  const refs = reading.relations.filter((rel) => rel.table !== null && rel.schema === null &&
    rel.table > open && rel.table < close && nameAt(r, rel.table) === name &&
    !hidden.some(([s, e]) => rel.table > s && rel.table < e));
  const branches = parts.map(([s, e]) => {
    // Requête de la branche : la première qui n'est pas dans le corps d'un WITH interne.
    const sel = reading.selects.find((x) => x.k >= s && x.k < e && !innerBody(x.k)) ?? null;
    const mine = refs.filter((rel) => rel.table >= s && rel.table < e);
    const direct = mine.filter((rel) => sel && reading.selectOf(rel.table) === sel);
    return { start: s, end: e, sel, direct: direct.length, nested: mine.length - direct.length,
      with: r.isWord(s, "WITH") };
  });
  return { name, close, ops, branches, recursive: refs.length > 0 };
}

// Nombre d'éléments du SELECT, null s'il contient * ou t.* (colonnes inconnues ici).
function width(r, sel) {
  if (!sel) return null;
  const star = sel.items.some(([s, e]) => r.isOp(e - 1, "*") && (e - 1 === s || r.isOp(e - 2, ".")));
  return star ? null : sel.items.length;
}

// Fonction d'agrégat (sans OVER) au premier niveau de la requête sel.
function aggregated(r, reading, sel) {
  for (let m = sel.k + 1; m < sel.end; m++) {
    if (r.t[m].kind === "id" && AGGREGATES.has(r.t[m].upper) && r.isOp(m + 1, "(") &&
        reading.selectOf(m) === sel && !r.isWord(reading.match(m + 1) + 1, "OVER")) return true;
  }
  return false;
}

export function checkRecursive(r) {
  const t = r.t;
  const reading = r.reading();
  for (let m = 1; m < t.length - 1; m++) {
    const head = r.isWord(m - 1, "WITH") || (r.isOp(m - 1, ",") && reading.ctes.some((c) => reading.match(c.body) === m - 2));
    if (head && r.isWord(m, "RECURSIVE") && ["id", "qid"].includes(t[m + 1].kind) &&
        !(r.isWord(m + 1, "AS") && r.isOp(m + 2, "("))) {
      return "ORA-02000: missing AS keyword - WITH RECURSIVE est la syntaxe de PostgreSQL et de SQLite : sous " +
        "Oracle, un WITH est récursif dès qu'il se cite lui-même. Retirez RECURSIVE : WITH nom (colonnes) AS " +
        "(initialisation UNION ALL étape récursive).";
    }
  }
  for (const cte of reading.ctes) {
    const c = readCte(r, reading, cte);
    const element = `recursive WITH clause element ${c.name}`;
    if (!c.recursive) {
      const n = width(r, c.branches[0].sel);
      if (cte.columns.length && n !== null && n !== cte.columns.length) return columnCount(c.name, cte.columns.length, n);
      continue;
    }
    if (!cte.columns.length) {
      return `ORA-32039: missing column alias list in ${element} - un WITH qui cite son propre nom est ` +
        `récursif, même si une table porte ce nom : Oracle exige alors la liste de ses colonnes, ` +
        `WITH ${t[cte.name].text} (colonne1, colonne2, …) AS (…) ; s'il n'est pas récursif, donnez-lui un autre nom.`;
    }
    if (c.ops.at(-1) !== "UNION ALL") {
      return `ORA-32040: missing UNION ALL in ${element} - un WITH récursif réunit l'initialisation et ` +
        "l'étape récursive par UNION ALL (ni UNION, ni INTERSECT, ni MINUS) : la récursion s'arrête d'elle-même " +
        "quand l'étape ne produit plus de ligne.";
    }
    const limited = ["FETCH", "OFFSET"].find((x) => x in (c.branches.at(-1).sel?.clauses ?? {}));
    if (limited) {
      return `ORA-32040: missing UNION ALL in ${element} - ${limited} termine le corps de ce WITH : Oracle n'y ` +
        "admet pas de limite. Arrêtez la récursion par une condition dans l'étape (WHERE niveau < n), ou limitez " +
        "les lignes dans la requête qui lit le WITH.";
    }
    if (c.ops.length > 1) {
      return `ORA-32041: UNION ALL operation in ${element} must have only two branches. - un WITH récursif ` +
        "a exactement deux branches : l'initialisation UNION ALL l'étape récursive (pour partir de plusieurs " +
        "requêtes, réunissez-les dans un autre WITH).";
    }
    if (c.branches.some((b) => b.with)) {
      return "ORA-32034: unsupported use of WITH clause - une branche d'un WITH récursif ne commence pas par " +
        "son propre WITH : déclarez ces requêtes dans le WITH principal, avant l'élément récursif.";
    }
    const self = `${t[cte.name].text}`;
    if (c.branches.some((b) => b.nested) || !c.branches.some((b) => b.direct)) {
      return `ORA-32042: ${element} must reference itself directly in one of the UNION ALL branches - ` +
        `l'étape récursive cite ${self} directement dans son FROM, jamais dans une sous-requête (IN, EXISTS…).`;
    }
    if (c.branches.every((b) => b.direct)) {
      return `ORA-32043: missing initialization branch in ${element} - une seule des deux branches cite ` +
        `${self} : l'autre, l'initialisation, donne les premières lignes.`;
    }
    const anchor = c.branches.find((b) => !b.direct), step = c.branches.find((b) => b.direct);
    const n = width(r, anchor.sel);
    if (n !== null && n !== cte.columns.length) return columnCount(c.name, cte.columns.length, n);
    if (step.direct > 1) {
      return `ORA-32490: recursive query name referenced more than once in recursive branch of ${element} - ` +
        `l'étape récursive ne cite ${self} qu'une fois : joignez-le aux tables, pas à lui-même.`;
    }
    const sel = step.sel;
    if (sel && (r.isWord(sel.k + 1, "DISTINCT", "UNIQUE") || "GROUP" in sel.clauses || "HAVING" in sel.clauses ||
        aggregated(r, reading, sel))) {
      return "ORA-32486: unsupported operation in recursive branch of recursive WITH clause - l'étape récursive " +
        "n'emploie ni DISTINCT, ni GROUP BY, ni HAVING, ni fonction d'agrégat : elle calcule les lignes d'un niveau " +
        "à partir de celles du précédent. Regroupez ou dédoublonnez dans la requête qui lit le WITH.";
    }
    // Référence au WITH du côté complété de NULL d'une jointure externe : ORA-32487.
    const ref = reading.relations.find((x) => x.table !== null && x.schema === null && x.table >= step.start &&
      x.table < step.end && nameAt(r, x.table) === c.name && reading.selectOf(x.table) === sel);
    if (ref) {
      let before = ref.start - 1;
      if (r.isWord(before, "JOIN")) before--;
      if (r.isWord(before, "OUTER")) before--;
      const next = (ref.alias !== null ? ref.alias : ref.table) + 1;
      if ((r.isWord(ref.start - 1, "JOIN") && r.isWord(before, "LEFT", "FULL")) || r.isWord(next, "RIGHT", "FULL")) {
        return "ORA-32487: unsupported join in recursive WITH query - dans l'étape récursive, " +
          `${self} ne peut pas être du côté complété de NULL d'une jointure externe (à droite d'un LEFT JOIN, ` +
          "à gauche d'un RIGHT JOIN, dans un FULL JOIN) : partez de lui (FROM " + self + " LEFT JOIN t …) ou faites une jointure interne.";
      }
    }
    const clauses = readClauses(r, c.close);
    const error = clauses && checkClauses(r, cte, clauses);
    if (error) return error;
  }
  return null;
}

// ── Clauses SEARCH et CYCLE ──────────────────────────────────────────────────

// Clauses qui suivent le corps d'un élément du WITH (close : sa « ) ») :
//   SEARCH DEPTH|BREADTH FIRST BY c [ASC|DESC] [NULLS FIRST|LAST], … SET o
//   CYCLE c, … SET m TO valeur DEFAULT valeur
// { search: { breadth, keys: [{ name, desc, nullsFirst }], set }, cycle: { cols, set, yes, no },
// end (jeton qui suit) } ; error : refus d'Oracle ; null sans clause.
function readClauses(r, close) {
  const t = r.t;
  let k = close + 1;
  if (!r.isWord(k, "SEARCH", "CYCLE")) return null;
  const ident = (m) => (m < t.length && ["id", "qid"].includes(t[m].kind) ? nameAt(r, m) : null);
  const fail = (m) => ({ error: m < t.length ? r.notValid(m) : "ORA-00921: unexpected end of SQL command" });
  const out = { search: null, cycle: null, end: k };
  if (r.isWord(k, "SEARCH")) {
    if (!r.isWord(k + 1, "DEPTH", "BREADTH")) return fail(k + 1);
    if (!r.isWord(k + 2, "FIRST")) return fail(k + 2);
    if (!r.isWord(k + 3, "BY")) return fail(k + 3);
    const breadth = r.isWord(k + 1, "BREADTH");
    const keys = [];
    for (k += 4; ; k++) {
      const name = ident(k);
      if (!name) return fail(k);
      const desc = r.isWord(k + 1, "DESC");
      if (r.isWord(k + 1, "ASC", "DESC")) k++;
      let nullsFirst = desc;
      if (r.isWord(k + 1, "NULLS") && r.isWord(k + 2, "FIRST", "LAST")) { nullsFirst = r.isWord(k + 2, "FIRST"); k += 2; }
      keys.push({ name, desc, nullsFirst });
      if (!r.isOp(k + 1, ",")) break;
      k++;
    }
    if (!r.isWord(k + 1, "SET")) return fail(k + 1);
    if (!ident(k + 2)) return fail(k + 2);
    out.search = { breadth, keys, set: ident(k + 2), text: t[k + 2].text };
    k += 3;
  }
  if (r.isWord(k, "CYCLE")) {
    const cols = [];
    for (k++; ; k++) {
      if (!ident(k)) return fail(k);
      cols.push(ident(k));
      if (!r.isOp(k + 1, ",")) break;
      k++;
    }
    if (!r.isWord(k + 1, "SET")) return fail(k + 1);
    if (!ident(k + 2)) return fail(k + 2);
    if (!r.isWord(k + 3, "TO")) return fail(k + 3);
    const value = (m) => (m < t.length && (["str", "num"].includes(t[m].kind) || r.isWord(m, "NULL", "TRUE", "FALSE")) ? t[m] : null);
    if (!value(k + 4)) return fail(k + 4);
    if (!r.isWord(k + 5, "DEFAULT")) return fail(k + 5);
    if (!value(k + 6)) return fail(k + 6);
    out.cycle = { cols, set: ident(k + 2), text: t[k + 2].text, yes: t[k + 4], no: t[k + 6] };
    k += 7;
  }
  if (r.isWord(k, "SEARCH")) {
    return { error: "ORA-00928: SELECT keyword missing - la clause SEARCH s'écrit avant la clause CYCLE." };
  }
  out.end = k;
  return out;
}

// Refus d'Oracle des clauses SEARCH et CYCLE d'un élément récursif, null si elles sont valides.
function checkClauses(r, cte, clauses) {
  if (clauses.error) return clauses.error;
  const cols = cte.columns.map((k) => nameAt(r, k));
  const { search, cycle } = clauses;
  for (const key of search?.keys ?? []) {
    if (!cols.includes(key.name)) {
      return "ORA-32489: element in sort specification list of SEARCH clause did not appear in the column alias " +
        `list of the WITH clause element - SEARCH … BY trie sur des colonnes de la liste du WITH (${cols.join(", ")}) : ${key.name} n'en est pas.`;
    }
  }
  if (search && cols.includes(search.set)) {
    return "ORA-32046: sequence column name for SEARCH clause must not be part of the column alias list - " +
      `SET ${search.set} crée une nouvelle colonne (le numéro de chaque ligne) : donnez-lui un nom absent de la liste du WITH.`;
  }
  for (const col of cycle?.cols ?? []) {
    if (!cols.includes(col)) {
      return "ORA-32485: element in cycle column list of CYCLE clause must appear in the column alias list of the " +
        `WITH clause element - CYCLE repère un cycle sur des colonnes de la liste du WITH (${cols.join(", ")}) : ${col} n'en est pas.`;
    }
  }
  if (cycle && cols.includes(cycle.set)) {
    return "ORA-32048: cycle mark column name for CYCLE clause must not be part of the column alias list - " +
      `SET ${cycle.set} crée une nouvelle colonne (la marque de cycle) : donnez-lui un nom absent de la liste du WITH.`;
  }
  if (search && cycle && search.set === cycle.set) {
    return "ORA-32482: sequence column for SEARCH clause must be different from the cycle mark column for CYCLE " +
      `clause - SEARCH et CYCLE créent chacune une colonne : ${search.set} ne peut nommer les deux.`;
  }
  if (cycle) {
    const one = (v) => (v.kind === "str" ? v.text.length === 3 : v.kind === "num" ? v.text.length === 1 : /^(TRUE|FALSE)$/i.test(v.text));
    if (![cycle.yes, cycle.no].every(one)) {
      return "ORA-32047: cycle mark value and non-cycle mark value must be one byte character string values or " +
        "boolean constants - les valeurs de TO et DEFAULT font un seul caractère ('Y' et 'N', '1' et '0').";
    }
    if (cycle.yes.text === cycle.no.text) {
      return "ORA-32481: cycle value for CYCLE clause must be different from the non-cycle value - TO et DEFAULT " +
        "distinguent les lignes qui ferment un cycle des autres : deux valeurs différentes.";
    }
  }
  return null;
}

// WITH récursif réécrit pour SQLite : l'élément P devient ora__rN, qui porte en plus le chemin
// de chaque ligne (ses ancêtres, ou leurs colonnes de CYCLE), son niveau, sa clé de tri de
// SEARCH et sa marque de cycle ; P lit ora__rN. Sans CYCLE, une ligne égale à un ancêtre lève
// ORA-32044 (ORA_RCYCLE) comme Oracle, au lieu de boucler ; avec CYCLE, elle est marquée et
// n'est plus développée. SEARCH numérote les lignes par ROW_NUMBER sur la clé (ORA_SKEY : en
// profondeur, clé du parent suivie des valeurs du BY ; en largeur, niveau puis valeurs).
// Un élément non récursif garde son corps, ses clauses (ignorées par Oracle) sont retirées.
// Non réécrit (laissé à SQLite) : * dans l'étape, ou dans l'initialisation avec SEARCH ou CYCLE,
// étape qui a d'autres clauses que FROM, WHERE et ORDER BY.
// Longueur gardée du chemin : large pour parcourir un graphe ou une hiérarchie (l'étape joint
// une table, ou CYCLE), courte pour un compteur, qui peut avoir 100 000 niveaux.
const PATH_LENGTH = 4000, COUNTER_LENGTH = 400;
function expandRecursive(sql) {
  for (const skip = new Set(); ;) {
    const r = new SqlReader(sql);
    const reading = r.reading();
    const t = r.t;
    const src = (a, b) => (a < b ? r.src.slice(t[a].start, t[b - 1].end) : "");
    const count = reading.ctes.filter((cte) => /^ORA__R\d+$/.test(nameAt(r, cte.name))).length;
    let edits = null;
    for (const cte of reading.ctes) {
      const name = nameAt(r, cte.name);
      // Éléments engendrés par la traduction (ora__rN, _h1 de CONNECT BY…) : déjà pour SQLite.
      if (/^(ORA__|_)/.test(name) || skip.has(cte.name)) continue;
      const c = readCte(r, reading, cte);
      const clauses = readClauses(r, c.close);
      if (clauses?.error) { skip.add(cte.name); continue; }
      if (!c.recursive) {
        if (clauses) { edits = [[t[c.close].end, t[clauses.end - 1].end, ""]]; break; }
        continue;
      }
      edits = expansion(r, reading, cte, c, clauses, `ora__r${count + 1}`);
      if (edits) break;
      skip.add(cte.name);
    }
    if (!edits) return sql;
    for (const [from, to, text] of edits.sort((x, y) => y[0] - x[0])) sql = sql.slice(0, from) + text + sql.slice(to);
  }

  // Modifications du texte qui réécrivent l'élément récursif cte, null si non réécrit.
  function expansion(r, reading, cte, c, clauses, inner) {
    const t = r.t;
    const src = (a, b) => (a < b ? r.src.slice(t[a].start, t[b - 1].end) : "");
    if (!cte.columns.length || c.ops.length !== 1 || c.ops[0] !== "UNION ALL") return null;
    const [anchor, step] = c.branches;
    if (anchor.direct || step.direct !== 1 || step.nested || !anchor.sel || !step.sel) return null;
    const star = (sel) => sel.items.some(([a, b]) => r.isOp(b - 1, "*"));
    const n = cte.columns.length;
    if (star(step.sel) || step.sel.items.length !== n) return null;
    if (Object.keys(step.sel.clauses).some((k) => !["FROM", "WHERE", "ORDER"].includes(k))) return null;
    if ((clauses?.search || clauses?.cycle) && (star(anchor.sel) || anchor.sel.items.length !== n)) return null;
    // Marques booléennes (TRUE, FALSE) : type BOOLEAN d'Oracle 23ai, non simulé.
    if (clauses?.cycle && [clauses.cycle.yes, clauses.cycle.no].some((v) => v.kind === "id")) return null;
    const rel = reading.relations.find((x) => x.table !== null && x.schema === null && x.table >= step.start &&
      x.table < step.end && nameAt(r, x.table) === c.name && reading.selectOf(x.table) === step.sel);
    if (!rel) return null;
    const cols = cte.columns.map((k) => t[k].text);
    const names = cte.columns.map((k) => nameAt(r, k));
    const A = rel.alias !== null ? t[rel.alias].text : t[rel.table].text;
    const item = (sel, i) => src(sel.items[i][0], sel.items[i][1]);
    const row = (sel, idx) => `json_array(${idx.map((i) => item(sel, i)).join(", ")})`;
    const parent = (idx) => `json_array(${idx.map((i) => `${A}.${cols[i]}`).join(", ")})`;
    const all = cols.map((_, i) => i);
    const { search, cycle } = clauses ?? {};
    const cyc = cycle ? cycle.cols.map((x) => names.indexOf(x)) : null;
    // Colonne de SEARCH ou CYCLE absente de la liste : refus d'Oracle (checkClauses), rien à réécrire.
    if (cyc?.includes(-1) || search?.keys.some((k) => !names.includes(k.name))) return null;
    // Chemin, calculé par SQLite sans fonction JS : textes JSON (json_array) de lignes, chacun
    // suivi de char(30), que JSON échappe (aucune valeur ne le contient), réduit à ses
    // derniers caractères ; la traduction ne touche ni concat, ni substring, ni
    // [instr] (instr d'Oracle deviendrait ORA_INSTR, || ORA_CONCAT : un appel JS par ligne).
    // Un cycle plus long que le chemin gardé est arrêté par les garde-fous (lignes, temps).
    const sep = "char(30)";
    const kept = cyc || step.sel.from.length > 1 ? PATH_LENGTH : COUNTER_LENGTH;
    let path, mark = "0";
    if (cyc) {
      // CYCLE : colonnes de CYCLE des ancêtres et de la ligne, marquée si elle égale un ancêtre.
      const prev = `COALESCE(${A}.ora__path, concat(${sep}, ${parent(cyc)}, ${sep}))`;
      const own = row(step.sel, cyc);
      path = `substring(concat(${prev}, ${own}, ${sep}), -${kept})`;
      mark = `CASE [instr](${prev}, concat(${sep}, ${own}, ${sep})) WHEN 0 THEN 0 ELSE 1 END`;
    } else {
      // Sans CYCLE : ancêtres de la ligne (toutes colonnes, lues sur le parent A, sans réévaluer
      // les expressions de l'étape). Le parent égal à l'un des siens lève ORA-32044 quand il est
      // développé : ses enfants sont ceux de cet ancêtre, la récursion ne s'arrêterait pas.
      const prev = `COALESCE(${A}.ora__path, ${sep})`;
      const self = parent(all);
      path = `CASE [instr](${prev}, concat(${sep}, ${self}, ${sep})) WHEN 0 THEN ` +
        `substring(concat(${prev}, ${self}, ${sep}), -${kept}) ELSE ORA_RCYCLE(${self}) END`;
    }
    let key = "''", start = "''";
    if (search) {
      const by = search.keys.map((k) => names.indexOf(k.name));
      // U (en profondeur) : un numéro propre à la ligne départage les égalités, qui garde
      // d'un seul tenant le sous-arbre de chaque ligne.
      const flags = search.keys.map((k) => (k.desc ? "D" : "A") + (k.nullsFirst ? "F" : "L")).join("") +
        (search.breadth ? "" : "U");
      const level = (l) => `ORA_SKEY('', 'AL', json_array(${l}))`;
      key = `ORA_SKEY(${search.breadth ? level(`${A}.ora__level + 1`) : `${A}.ora__key`}, '${flags}', ${row(step.sel, by)})`;
      start = `ORA_SKEY(${search.breadth ? level(0) : "''"}, '${flags}', ${row(anchor.sel, by)})`;
    }
    const before = (sel) => t[sel.first - 1].end;          // fin du dernier élément du SELECT
    const edits = [
      [t[cte.name].start, t[cte.body - 2].end, `${inner} (${cols.join(", ")}, ora__path, ora__level, ora__key, ora__cyc)`],
      [before(anchor.sel), before(anchor.sel), `, NULL, 0, ${start}, 0`],
      // Niveau lu par SEARCH BREADTH FIRST seulement (+ devient ORA_ADD : un appel JS par ligne).
      [before(step.sel), before(step.sel), `, ${path}, ${search?.breadth ? `${A}.ora__level + 1` : "0"}, ${key}, ${mark}`],
      [t[rel.table].start, t[rel.table].end, rel.alias !== null ? inner : `${inner} ${A}`],
    ];
    // ORDER BY du corps, sans effet (admis par Oracle) : retiré.
    const stop = step.sel.clauses.ORDER ?? step.end;
    const last = t[stop - 1].end;
    if (stop < step.end) edits.push([t[stop].start, t[step.end - 1].end, ""]);
    // Ligne marquée par CYCLE : plus développée. Sans CYCLE, aucune ligne n'est marquée.
    if (cyc && "WHERE" in step.sel.clauses) {
      const w = t[step.sel.clauses.WHERE].end;
      edits.push([w, w, " ("], [last, last, `) AND ${A}.ora__cyc = 0`]);
    } else if (cyc) {
      edits.push([last, last, ` WHERE ${A}.ora__cyc = 0`]);
    }
    const literal = (v) => (v.kind === "num" ? `'${v.text}'` : v.text);
    const extra = [], shown = [...cols];
    if (search) { shown.push(search.text); extra.push("ROW_NUMBER() OVER (ORDER BY ora__key)"); }
    if (cycle) { shown.push(cycle.text); extra.push(`CASE ora__cyc WHEN 1 THEN ${literal(cycle.yes)} ELSE ${literal(cycle.no)} END`); }
    const end = clauses ? t[clauses.end - 1].end : t[c.close].end;
    edits.push([t[c.close].end, end, `, ${t[cte.name].text} (${shown.join(", ")}) AS (SELECT ${[...cols, ...extra].join(", ")} FROM ${inner})`]);
    return edits;
  }
}

// ── Exécution (fonctions appelées par SQLite) ────────────────────────────────

// Lève ORA-32044 : une ligne de l'étape récursive égale à l'un de ses ancêtres (row, inutilisé,
// lie l'appel à la ligne : SQLite ne l'évalue pas comme une constante).
export function oraRecursiveCycle(row) {
  throw "ORA-32044: cycle detected while executing recursive WITH query - une ligne de l'étape récursive " +
    "est égale (sur toutes ses colonnes) à l'une des lignes dont elle descend : la récursion ne s'arrêterait " +
    "pas. Ajoutez une condition d'arrêt, ou une clause CYCLE colonnes SET marque TO 'O' DEFAULT 'N' après le corps du WITH.";
}

// Clé de tri de SEARCH : prefix suivi des valeurs (tableau JSON), chacune codée pour que
// l'ordre des textes soit celui d'Oracle ; flags : A|D et F|L (NULL en premier, en dernier)
// par valeur. Nombre : 16 chiffres hexadécimaux ordonnés ; texte : 4 chiffres par caractère et
// 0000 final ; DESC : chiffres inversés. U final dans flags : un numéro unique suit les valeurs.
let searchRows = 0;
export function oraSearchKey(prefix, flags, values) {
  const list = JSON.parse(values);
  const invert = (s) => s.replace(/[0-9a-f]/g, (d) => (15 - parseInt(d, 16)).toString(16));
  return (prefix ?? "") + list.map((v, i) => {
    const desc = flags[2 * i] === "D", nullsFirst = flags[2 * i + 1] === "F";
    if (v === null) return nullsFirst ? "0" : "2";
    let body;
    if (typeof v === "number") {
      const view = new DataView(new ArrayBuffer(8));
      view.setFloat64(0, v + 0);
      let bits = view.getBigUint64(0);
      bits = bits >> 63n ? ~bits & 0xffffffffffffffffn : bits | (1n << 63n);
      body = bits.toString(16).padStart(16, "0");
    } else {
      body = [...String(v)].map((ch) => ch.codePointAt(0).toString(16).padStart(4, "0")).join("") + "0000";
    }
    return "1" + (desc ? invert(body) : body);
  }).join("") + (flags.endsWith("U") ? (searchRows = (searchRows + 1) % 0x100000000).toString(16).padStart(8, "0") : "");
}

function columnCount(name, listed, written) {
  return "ORA-32038: number of WITH clause column names does not match number of elements in select list - " +
    `WITH ${name} nomme ${listed} colonne${listed > 1 ? "s" : ""}, sa requête en donne ${written}.`;
}

// Branche récursive écrite avant l'initialisation : échangées (texte de chaque branche, blancs
// compris, sans l'UNION ALL qui les sépare).
export function rewriteRecursive(sql) {
  for (;;) {
    const r = new SqlReader(sql);
    const reading = r.reading();
    // Corps récursif entièrement entre parenthèses, que SQLite ne lit pas comme récursif : les
    // parenthèses en trop sont retirées.
    const wrapped = reading.ctes.find((cte) => r.isOp(cte.body + 1, "(") &&
      reading.match(cte.body + 1) === reading.match(cte.body) - 1 && readCte(r, reading, cte).recursive);
    if (wrapped) {
      const a = wrapped.body + 1, b = reading.match(a);
      sql = sql.slice(0, r.t[a].start) + sql.slice(r.t[a].end, r.t[b].start) + sql.slice(r.t[b].end);
      continue;
    }
    const swap = reading.ctes.map((cte) => readCte(r, reading, cte)).find((c) =>
      c.recursive && c.ops.length === 1 && c.ops[0] === "UNION ALL" &&
      c.branches[0].direct && !c.branches[1].direct && !c.branches.some((b) => b.nested));
    if (!swap) return expandRecursive(sql);
    const t = r.t;
    const [first, second] = swap.branches;
    // ORDER BY, OFFSET ou FETCH qui termine la 2e branche porte sur l'union : il reste à la fin.
    const c = second.sel?.clauses ?? {};
    const tail = Math.min(second.end, ...["ORDER", "OFFSET", "FETCH"].filter((x) => x in c).map((x) => c[x]));
    const text = (a, b) => r.src.slice(t[a].start, t[b - 1].end);
    sql = sql.slice(0, t[first.start].start) + `${text(second.start, tail)} UNION ALL ${text(first.start, first.end)}` +
      sql.slice(t[tail - 1].end);
  }
}
