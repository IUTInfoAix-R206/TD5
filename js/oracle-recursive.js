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
// Tests : scripts/test-oracle-recursive.mjs ; sous Oracle, sonde « WITH récursif ».
import { Rewriter } from "./oracle-compat.js";
import { AGGREGATES } from "./oracle-functions.js";

const SET_OPS = ["UNION", "INTERSECT", "MINUS", "EXCEPT"];

// Nom d'un identifiant tel qu'Oracle le range : en majuscules, ou tel quel entre guillemets.
function nameAt(r, k) {
  const [kind, text] = r.t[k];
  return kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : text.toUpperCase();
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
      ops.push(all ? "UNION ALL" : r.t[m][1].toUpperCase());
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
    if (r.t[m][0] === "id" && AGGREGATES.has(r.t[m][1].toUpperCase()) && r.isOp(m + 1, "(") &&
        reading.selectOf(m) === sel && !r.isWord(reading.match(m + 1) + 1, "OVER")) return true;
  }
  return false;
}

export function checkRecursive(r) {
  const t = r.t;
  const reading = r.reading();
  for (let m = 1; m < t.length - 1; m++) {
    const head = r.isWord(m - 1, "WITH") || (r.isOp(m - 1, ",") && reading.ctes.some((c) => reading.match(c.body) === m - 2));
    if (head && r.isWord(m, "RECURSIVE") && ["id", "qid"].includes(t[m + 1][0]) &&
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
        `WITH ${t[cte.name][1]} (colonne1, colonne2, …) AS (…) ; s'il n'est pas récursif, donnez-lui un autre nom.`;
    }
    if (c.ops.at(-1) !== "UNION ALL") {
      return `ORA-32040: missing UNION ALL in ${element} - un WITH récursif réunit l'initialisation et ` +
        "l'étape récursive par UNION ALL (ni UNION, ni INTERSECT, ni MINUS) : la récursion s'arrête d'elle-même " +
        "quand l'étape ne produit plus de ligne.";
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
    const self = `${t[cte.name][1]}`;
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
  }
  return null;
}

function columnCount(name, listed, written) {
  return "ORA-32038: number of WITH clause column names does not match number of elements in select list - " +
    `WITH ${name} nomme ${listed} colonne${listed > 1 ? "s" : ""}, sa requête en donne ${written}.`;
}

// Branche récursive écrite avant l'initialisation : échangées (texte de chaque branche, blancs
// compris, sans l'UNION ALL qui les sépare).
export function rewriteRecursive(sql) {
  for (;;) {
    const r = new Rewriter(sql);
    const reading = r.reading();
    // Corps récursif entièrement entre parenthèses, que SQLite ne lit pas comme récursif : les
    // parenthèses en trop sont retirées.
    const wrapped = reading.ctes.find((cte) => r.isOp(cte.body + 1, "(") &&
      reading.match(cte.body + 1) === reading.match(cte.body) - 1 && readCte(r, reading, cte).recursive);
    if (wrapped) {
      const a = wrapped.body + 1, b = reading.match(a);
      sql = sql.slice(0, r.t[a][2]) + sql.slice(r.t[a][3], r.t[b][2]) + sql.slice(r.t[b][3]);
      continue;
    }
    const swap = reading.ctes.map((cte) => readCte(r, reading, cte)).find((c) =>
      c.recursive && c.ops.length === 1 && c.ops[0] === "UNION ALL" &&
      c.branches[0].direct && !c.branches[1].direct && !c.branches.some((b) => b.nested));
    if (!swap) return sql;
    const t = r.t;
    const [first, second] = swap.branches;
    // ORDER BY, OFFSET ou FETCH qui termine la 2e branche porte sur l'union : il reste à la fin.
    const c = second.sel?.clauses ?? {};
    const tail = Math.min(second.end, ...["ORDER", "OFFSET", "FETCH"].filter((x) => x in c).map((x) => c[x]));
    const text = (a, b) => r.src.slice(t[a][2], t[b - 1][3]);
    sql = sql.slice(0, t[first.start][2]) + `${text(second.start, tail)} UNION ALL ${text(first.start, first.end)}` +
      sql.slice(t[tail - 1][3]);
  }
}
