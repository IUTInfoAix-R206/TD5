// oracle-grouping.js - GROUP BY ROLLUP, CUBE et GROUPING SETS d'Oracle, que SQLite ne connaît pas.
//
// Un GROUP BY de ce genre décrit plusieurs ensembles de regroupement (ROLLUP(a, b) : (a, b), (a),
// () ; CUBE(a, b) : toutes les parties ; GROUPING SETS (…) : la liste ; plusieurs éléments séparés
// par des virgules : leur produit). Chaque ensemble donne ses lignes ; une expression absente de
// l'ensemble y vaut NULL, et GROUPING(e) vaut 1 (GROUPING_ID : ces bits, le premier en tête).
// rewriteGrouping (traduction) ne duplique pas la requête : les lignes sont croisées avec une
// petite table des ensembles, et regroupées par ensemble :
//   SELECT <liste, e → CASE WHEN [ora_gs].m & 2^i THEN NULL ELSE e END>
//   FROM <FROM> CROSS JOIN (SELECT 0 AS i, 0 AS m UNION ALL SELECT 1, 1 …) [ora_gs]
//   WHERE … GROUP BY [ora_gs].i, <chaque e ainsi enveloppée> HAVING … ORDER BY …
// HAVING, ORDER BY (expressions, alias, numéros), DISTINCT et agrégats gardent leur sens ; sans
// ligne, aucune ligne (comme Oracle). Les expressions sont reconnues à l'identique (casse et
// blancs ignorés, avec ou sans préfixe pour une colonne seule), hors arguments d'agrégats et
// sous-requêtes. Non simulé (message explicite) : GROUPING SETS imbriqués, requête hiérarchique.
// flattenGrouping (contrôles stricts) : le même texte, GROUP BY réduit à la liste de ses
// expressions et GROUPING(a, …) lu comme ((a) + …) (ses arguments doivent être regroupés), pour que
// checkOracle juge la requête.
// Tests : scripts/test-oracle-grouping.mjs ; sous Oracle, sonde « ROLLUP, CUBE et GROUPING SETS ».
import { Rewriter, AGGREGATES } from "./oracle-compat.js";

export const GROUPING_NOT_SIMULATED = "La page ne simule pas GROUPING SETS imbriqués, ni ROLLUP, CUBE ou " +
  "GROUPING SETS avec une requête hiérarchique (CONNECT BY).";
const TAG = "[ora_gs]";
const GROUPING_FNS = ["GROUPING", "GROUPING_ID"];

const has = (sql) => /\b(ROLLUP|CUBE|GROUPING)\b/i.test(sql);

// Éléments du GROUP BY d'une requête : [{ kind: plain|rollup|cube|sets, parts, start, end }], ou
// null s'il n'y a ni ROLLUP, ni CUBE, ni GROUPING SETS.
function groupItems(r, sel) {
  const g = sel.region("GROUP", 2);
  if (!g) return null;
  const out = [];
  let special = false;
  for (const [s, e] of r.splitTop(g[0], g[1])) {
    if (r.isWord(s, "ROLLUP", "CUBE") && r.isOp(s + 1, "(") && r.matchParen(s + 1, e + 1) === e - 1) {
      special = true;
      out.push({ kind: r.t[s][1].toUpperCase() === "ROLLUP" ? "rollup" : "cube", parts: r.splitTop(s + 2, e - 1), start: s, end: e });
    } else if (r.isWord(s, "GROUPING") && r.isWord(s + 1, "SETS") && r.isOp(s + 2, "(") && r.matchParen(s + 2, e + 1) === e - 1) {
      special = true;
      out.push({ kind: "sets", parts: r.splitTop(s + 3, e - 1), start: s, end: e });
    } else out.push({ kind: "plain", parts: [[s, e]], start: s, end: e });
  }
  if (!special) return null;
  // Élément vide (ROLLUP(g,), GROUP BY ROLLUP(g),) : ORA-00936 (emptyGrouping), jamais simulé.
  const empty = ([s, e]) => e <= s;
  if (out.some((it) => it.parts.some(empty) || it.parts.some((p) => r.isOp(p[0], "(") &&
      r.matchParen(p[0], p[1]) === p[1] - 1 && p[1] - p[0] > 2 && r.splitTop(p[0] + 1, p[1] - 1).some(empty)))) {
    return { empty: true };
  }
  return out;
}

// GROUP BY ROLLUP, CUBE ou GROUPING SETS dont un élément est vide : ORA-00936 (contrôle strict).
export function emptyGrouping(sql) {
  if (!has(sql)) return null;
  const r = new Rewriter(sql);
  for (const sel of r.reading().selects) {
    if (groupItems(r, sel)?.empty) {
      return "ORA-00936: missing expression - un élément de ROLLUP, CUBE ou GROUPING SETS est vide " +
        "(virgule en trop) : écrivez ROLLUP(a, b), sans virgule finale.";
    }
  }
  return null;
}

const norm = (r, s, e) => r.t.slice(s, e).map((x) => (x[0] === "id" ? x[1].toUpperCase() : x[1])).join(" ");

// Expressions d'un élément ( (a, b) → a, b ; () → rien ; expression → elle-même ).
function members(r, [s, e]) {
  if (r.isOp(s, "(") && r.matchParen(s, e) === e - 1) {
    if (e - s === 2) return [];
    // (a + b) * 2 n'est pas une liste : seule une parenthèse qui couvre tout l'élément.
    return r.splitTop(s + 1, e - 1);
  }
  return [[s, e]];
}

// GROUP BY (a, b), (c) : Oracle lit a, b, c ; SQLite refuse une liste entre parenthèses, et les
// contrôles comparent les expressions sans elles. Laissé tel quel : ((a, b)), qu'Oracle refuse.
// GROUP BY () (toute la table) : retiré à côté d'une autre expression ; seul, la clause disparaît
// si la requête a un agrégat (une ligne même sans donnée), sinon GROUP BY NULL (aucune ligne sans
// donnée ; un agrégat d'agrégat garde aussi son GROUP BY).
export function unwrapGroupBy(sql) {
  if (!/\bGROUP\s+BY\b[^;]*\(/i.test(sql)) return sql;
  sql = dropEmptySets(sql);
  const r = new Rewriter(sql);
  const cuts = [];
  for (const sel of r.reading().selects) {
    const g = sel.region("GROUP", 2);
    for (let [s, e] of g ? r.splitTop(...g) : []) {
      for (let depth = 0; e - s > 2 && r.isOp(s, "(") && r.matchParen(s, e) === e - 1 && !r.isWord(s + 1, "SELECT", "WITH"); depth++) {
        const list = r.splitTop(s + 1, e - 1).length > 1;
        if (list && depth > 0) break;
        cuts.push(r.t[s], r.t[e - 1]);
        if (list) break;
        s++; e--;
      }
    }
  }
  let out = sql;
  for (const [, , a, b] of cuts.sort((x, y) => y[2] - x[2])) out = `${out.slice(0, a)} ${out.slice(b)}`;
  return out;
}

// Éléments () du GROUP BY (unwrapGroupBy) ; avec ROLLUP, CUBE ou GROUPING SETS, rewriteGrouping les lit.
function dropEmptySets(sql) {
  const r = new Rewriter(sql);
  const edits = r.reading().selects.map((sel) => emptySets(r, sel)).filter(Boolean);
  let out = sql;
  for (const [a, b, text] of edits.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + text + out.slice(b);
  return out;
}

function emptySets(r, sel) {
  const g = sel.region("GROUP", 2);
  const parts = g ? r.splitTop(...g) : [];
  const empty = ([s, e]) => e - s === 2 && r.isOp(s, "(") && r.isOp(s + 1, ")");
  if (!parts.some(empty) || parts.some(([s, e]) => e <= s) || groupItems(r, sel)) return null;
  const kept = parts.filter((p) => !empty(p)).map(([s, e]) => r.src.slice(r.t[s][2], r.t[e - 1][3]));
  let depth = 0, aggregate = false, nested = false;
  const inside = [];                             // profondeurs des agrégats ouverts
  for (const [a, b] of [...sel.items, sel.region("HAVING")].filter(Boolean)) {
    for (let m = a; m < b; m++) {
      if (r.isOp(m, "(") && r.isWord(m + 1, "SELECT", "WITH")) m = r.matchParen(m, b) ?? b;   // ses agrégats sont à elle
      else if (r.isOp(m, "(")) depth++;
      else if (r.isOp(m, ")")) { depth--; while (inside.length && inside[inside.length - 1] > depth) inside.pop(); }
      else if (r.t[m][0] === "id" && AGGREGATES.has(r.t[m][1].toUpperCase()) && r.isOp(m + 1, "(")) {
        if (r.isWord((r.matchParen(m + 1, b) ?? b) + 1, "OVER")) continue;
        aggregate = true;
        if (inside.length) nested = true;
        inside.push(depth + 1);
      }
    }
  }
  if (!kept.length && aggregate && !nested) return [r.t[g[0] - 2][2], r.t[g[1] - 1][3], ""];
  return [r.t[g[0]][2], r.t[g[1] - 1][3], kept.join(", ") || "NULL"];
}

export function flattenGrouping(sql) {
  if (!has(sql)) return sql;
  const r = new Rewriter(sql);
  const edits = [];
  for (const sel of r.reading().selects) {
    const items = groupItems(r, sel);
    if (!items || items.empty) continue;
    const exprs = [];
    for (const it of items) {
      for (const part of it.parts) for (const [s, e] of members(r, part)) exprs.push(sql.slice(r.t[s][2], r.t[e - 1][3]));
    }
    const g = sel.region("GROUP", 2);
    // Sans expression (GROUPING SETS (())) : GROUP BY retiré, la requête est un agrégat seul.
    if (!exprs.length) edits.push([r.t[g[0] - 2][2], r.t[g[1] - 1][3], ""]);
    else edits.push([r.t[g[0]][2], r.t[g[1] - 1][3], [...new Set(exprs)].join(", ")]);
  }
  // GROUPING(e) et GROUPING_ID(e1, …) : leurs arguments, lus comme des expressions du SELECT par
  // les contrôles (une colonne hors GROUP BY y donne ORA-00979, comme sous Oracle).
  for (let k = 0; k < r.t.length; k++) {
    if (!r.isWord(k, ...GROUPING_FNS) || !r.isOp(k + 1, "(")) continue;
    const close = r.matchParen(k + 1, r.t.length);
    if (close === null) continue;
    const args = r.splitTop(k + 2, close).map(([s, e]) => `(${sql.slice(r.t[s][2], r.t[e - 1][3])})`);
    if (args.length) edits.push([r.t[k][2], r.t[close][3], `(${args.join(" + ")})`]);
  }
  let out = sql;
  for (const [a, b, text] of edits.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + text + out.slice(b);
  return out;
}

export function rewriteGrouping(sql) {
  if (!has(sql)) return sql;
  const r = new Rewriter(sql);
  const t = r.t;
  const reading = r.reading();
  const edits = [];
  for (const sel of reading.selects) {
    const items = groupItems(r, sel);
    if (!items || items.empty) continue;
    if (sel.clauses.CONNECT !== undefined || sel.clauses.START !== undefined) throw new Error(GROUPING_NOT_SIMULATED);
    // Expressions distinctes (E) et ensembles de chaque élément (indices dans E).
    const E = [], keyOf = new Map();
    const index = ([s, e]) => {
      const key = norm(r, s, e);
      if (!keyOf.has(key)) { keyOf.set(key, E.length); E.push([s, e]); }
      return keyOf.get(key);
    };
    const components = items.map((it) => {
      if (it.kind === "plain") return [members(r, it.parts[0]).map(index)];
      if (it.kind === "sets") {
        // GROUPING SETS (a, (b, c), (), ROLLUP(…), CUBE(…)) : réunion des ensembles de chaque élément.
        return it.parts.flatMap((p) => {
          const [s, e] = p;
          if (r.isWord(s, "ROLLUP", "CUBE") && r.isOp(s + 1, "(") && r.matchParen(s + 1, e + 1) === e - 1) {
            return expand(r.t[s][1].toUpperCase() === "ROLLUP" ? "rollup" : "cube", r.splitTop(s + 2, e - 1));
          }
          if (r.isWord(s, "GROUPING") && r.isWord(s + 1, "SETS")) throw new Error(GROUPING_NOT_SIMULATED);
          return [members(r, p).map(index)];
        });
      }
      return expand(it.kind, it.parts);
    });
    function expand(kind, list) {
      const parts = list.map((p) => members(r, p).map(index));
      if (kind === "rollup") return parts.map((_, n) => parts.slice(0, parts.length - n).flat()).concat([[]]);
      const subsets = [];
      for (let mask = (1 << parts.length) - 1; mask >= 0; mask--) {
        subsets.push(parts.filter((_, i) => mask & (1 << (parts.length - 1 - i))).flat());
      }
      return subsets;
    }
    let sets = [[]];
    for (const comp of components) sets = sets.flatMap((s) => comp.map((c) => [...s, ...c]));
    if (E.length > 30) throw new Error(GROUPING_NOT_SIMULATED);
    const full = (1 << E.length) - 1;
    const masks = sets.map((s) => full & ~s.reduce((m, i) => m | (1 << i), 0));
    const table = `(${masks.map((m, i) => (i === 0 ? `SELECT ${i} AS i, ${m} AS m` : `SELECT ${i}, ${m}`)).join(" UNION ALL ")}) ${TAG}`;
    const text = (s, e) => sql.slice(t[s][2], t[e - 1][3]);
    const wrap = (i) => `CASE WHEN ${TAG}.m & ${1 << i} THEN NULL ELSE (${text(...E[i])}) END`;

    // FROM : la table des ensembles, en dernier.
    const from = sel.region("FROM");
    edits.push([t[from[1] - 1][3], t[from[1] - 1][3], ` CROSS JOIN ${table}`]);
    // GROUP BY : l'ensemble, puis chaque expression enveloppée.
    const g = sel.region("GROUP", 2);
    edits.push([t[g[0]][2], t[g[1] - 1][3], [`${TAG}.i`, ...E.map((_, i) => wrap(i))].join(", ")]);

    // Liste, HAVING, ORDER BY : expressions du GROUP BY et GROUPING(…).
    const regions = [[sel.k + 1, sel.first]];
    for (const c of ["HAVING", "ORDER"]) {
      const reg = sel.region(c, c === "ORDER" ? 2 : 1);
      if (reg) regions.push(reg);
    }
    // Alias de colonne : jamais une expression ; ORDER BY alias trie sur l'alias (priorité d'Oracle).
    const aliasAt = new Set(sel.items.filter(([, , a]) => a !== null).map(([, e]) => (r.isWord(e, "AS") ? e + 1 : e)));
    const aliases = new Set(sel.items.map(([, , a]) => a).filter((a) => a !== null));
    const order = sel.region("ORDER", 2);
    const relName = (i) => (i.alias !== null ? t[i.alias][1] : i.table !== null ? t[i.table][1] : "").toUpperCase();
    const outer = new Set(sel.from.map(relName).filter(Boolean));
    const singles = new Map();   // nom de colonne → indice, pour une expression qui est une colonne seule
    const shared = new Set();
    E.forEach(([s, e], i) => {
      const name = e - s === 1 && ["id", "qid"].includes(t[s][0]) ? t[s][1].toUpperCase()
        : e - s === 3 && r.isOp(s + 1, ".") ? t[s + 2][1].toUpperCase() : null;
      if (name === null) return;
      if (singles.has(name) && singles.get(name) !== i) shared.add(name);
      singles.set(name, i);
    });
    // Nom de colonne de deux expressions (fa.g, fb.g) : seulement à l'identique.
    for (const name of shared) singles.delete(name);
    for (const [a, b] of regions) {
      for (let k = a; k < b; k++) {
        // Sous-requête : seules ses citations qualifiées d'une relation de ce bloc (corrélées) lisent
        // la valeur regroupée, NULL sur une ligne de total.
        if (r.isOp(k, "(") && r.isWord(k + 1, "SELECT", "WITH")) {
          const close = r.matchParen(k, b) ?? b;
          for (let m = k + 1; m < close; m++) {
            if (!["id", "qid"].includes(t[m][0]) || !r.isOp(m + 1, ".") || !["id", "qid"].includes(t[m + 2]?.[0]) ||
                r.isOp(m - 1, ".") || r.isOp(m + 3, ".", "(")) continue;
            const q = t[m][1].toUpperCase();
            if (!outer.has(q)) continue;
            let owner = reading.selectOf(m);
            while (owner && owner !== sel && !owner.from.some((i) => relName(i) === q)) owner = reading.selectOf(owner.k);
            if (owner !== sel) continue;
            const i = keyOf.get(norm(r, m, m + 3)) ?? singles.get(t[m + 2][1].toUpperCase());
            if (i === undefined) continue;
            // Texte qualifié de l'étudiant : sans préfixe, le nom désignerait une table de la sous-requête.
            edits.push([t[m][2], t[m + 2][3], `CASE WHEN ${TAG}.m & ${1 << i} THEN NULL ELSE (${text(m, m + 3)}) END`]);
            m += 2;
          }
          k = close;
          continue;
        }
        // GROUPING(e) / GROUPING_ID(e1, …) → bits de l'ensemble.
        if (r.isWord(k, ...GROUPING_FNS) && r.isOp(k + 1, "(")) {
          const close = r.matchParen(k + 1, b);
          if (close === null) continue;
          const args = r.splitTop(k + 2, close).map(([s, e]) => keyOf.get(norm(r, s, e)) ?? singles.get(t[e - 1][1].toUpperCase()));
          if (args.some((i) => i === undefined)) continue;   // ORA-30470 sous Oracle : SQLite le dira
          const bits = args.map((i, n) => `((${TAG}.m >> ${i}) & 1) * ${1 << (args.length - 1 - n)}`);
          edits.push([t[k][2], t[close][3], `(${bits.join(" + ")})`]);
          k = close;
          continue;
        }
        // Argument d'agrégat : les lignes, pas l'ensemble.
        if (["id"].includes(t[k][0]) && AGGREGATES.has(t[k][1].toUpperCase()) && r.isOp(k + 1, "(")) {
          k = r.matchParen(k + 1, b) ?? b;
          continue;
        }
        // Expression du GROUP BY écrite telle quelle.
        let hit = null;
        for (let i = 0; i < E.length && hit === null; i++) {
          const [s, e] = E[i];
          const n = e - s;
          if (k + n <= b && norm(r, k, k + n) === norm(r, s, e) && !r.isOp(k - 1, ".") && !r.isOp(k + n, ".", "(")) hit = [i, n];
        }
        if (hit === null && ["id", "qid"].includes(t[k][0]) && !r.isOp(k + 1, "(")) {
          // Colonne seule, avec ou sans préfixe.
          const qualified = r.isOp(k + 1, ".") && ["id", "qid"].includes(t[k + 2]?.[0]);
          const last = qualified ? k + 2 : k;
          if (!r.isOp(k - 1, ".") && !r.isOp(last + 1, ".", "(") && singles.has(t[last][1].toUpperCase())) {
            const i = singles.get(t[last][1].toUpperCase());
            if (E[i][1] - E[i][0] <= 3) hit = [i, last - k + 1];
          }
        }
        if (hit === null) continue;
        const [i, n] = hit;
        if (aliasAt.has(k) || (order && k >= order[0] && n === 1 && aliases.has(t[k][1].toUpperCase()))) { k += n - 1; continue; }
        // Élément du SELECT qui est la colonne seule : il garde son nom (table dérivée, vue).
        const whole = sel.items.some(([s, e, a]) => a === null && s === k && e === k + n);
        const named = whole && ["id", "qid"].includes(t[k + n - 1][0]) ? ` AS ${t[k + n - 1][1]}` : "";
        edits.push([t[k][2], t[k + n - 1][3], wrap(i) + named]);
        k += n - 1;
      }
    }
  }
  if (!edits.length) return sql;
  let out = sql;
  for (const [a, b, text] of edits.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + text + out.slice(b);
  return out;
}
