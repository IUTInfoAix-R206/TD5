// oracle-analytic.js - formes d'Oracle que SQLite n'a pas, réécrites en syntaxe Oracle que la
// suite de la traduction (translateOracle, oracle-compat.js) sait traiter ; appelé en tête de
// translateOracle, idempotent.
//
//   1. FETCH FIRST|NEXT n ROW[S] WITH TIES : les n premières lignes et celles à égalité avec la
//      dernière. Devient FETCH … (nombre de lignes de rang ≤ n) ROWS ONLY : la requête reste
//      celle de l'étudiant (colonnes, *, en-têtes, ordre), seul le nombre de lignes est calculé,
//      par une copie de la requête qui classe ses lignes (RANK() OVER (ORDER BY clés)) :
//        … ORDER BY clés FETCH FIRST (SELECT COUNT(*) FROM (SELECT RANK() OVER (ORDER BY
//        ora__k1 …) AS ora__rk FROM (SELECT clés AS ora__k1, …, éléments FROM …) ora__t) ora__r
//        WHERE ora__rk <= n) ROWS ONLY
//      Avec OFFSET o : rangs ≤ o + n, moins les o lignes sautées. Sans ORDER BY, WITH TIES
//      vaut ONLY (Oracle). Position (ORDER BY 2) ou alias du SELECT : son expression. Non
//      simulé (WITH TIES laissé, refus expliqué par error-explain.js) : après une opération
//      ensembliste, et dans une sous-requête qui cite une table de la requête englobante
//      (SQLite n'admet pas de corrélation dans LIMIT).
//   2. RATIO_TO_REPORT(e) OVER (…) → (e) / NULLIF(SUM(e) OVER (…), 0) : NULL pour une somme
//      nulle, comme Oracle.
//   3. COUNT(DISTINCT e) OVER (…) (ou UNIQUE) : SQLite refuse DISTINCT dans une fenêtre. Le nombre
//      de valeurs distinctes de la partition est rang dense croissant + rang dense décroissant
//      - 1, moins 1 si la partition contient NULL (NULL y compte comme une valeur) ;
//      MIN/MAX(DISTINCT e) OVER = MIN/MAX(e) OVER. Oracle refuse ORDER BY dans ces fenêtres
//      (ORA-30487) : elles sont laissées, error-explain.js explique le refus de SQLite, comme
//      pour SUM/AVG(DISTINCT …) OVER, non simulés.
// checkWindows (contrôle strict, appelé par checkOracle) refuse comme Oracle une fonction de
// fenêtrage sans OVER (ORA-30484), une fenêtre sans ORDER BY pour un classement, LAG, LEAD ou
// un cadre ROWS/RANGE (ORA-30485), un ORDER BY dans la fenêtre d'un agrégat DISTINCT ou de
// RATIO_TO_REPORT (ORA-30487) : SQLite les accepte ou les refuse autrement.
// Tests : scripts/test-oracle-analytic.mjs ; sous Oracle, sondes de verify-oracle-session.
import { Rewriter } from "./oracle-compat.js";
import { FUNCTIONS } from "./oracle-functions.js";

const SET_OPS = ["UNION", "INTERSECT", "MINUS", "EXCEPT"];

export function rewriteAnalytic(sql) {
  return rewriteWindows(rewriteTies(sql));
}

// ── FETCH … WITH TIES ────────────────────────────────────────────────────────

// Réécrit une clause WITH TIES à la fois (la plus à gauche qui se traduit), jusqu'à n'en plus
// trouver : la copie d'une requête contient ainsi des sous-requêtes déjà réécrites.
function rewriteTies(sql) {
  for (let done = new Set(); ;) {
    const r = new Rewriter(sql);
    const found = r.reading().selects.map((sel) => ties(r, sel)).find((x) => x && !done.has(x.at));
    if (!found) return sql;
    if (found.text === null) { done.add(found.at); continue; }
    sql = sql.slice(0, found.from) + found.text + sql.slice(found.to);
    done = new Set();
  }
}

// Clause FETCH … WITH TIES de la requête sel : { at, from, to, text } (text null : non simulée,
// at : position du texte de FETCH), null sans telle clause.
function ties(r, sel) {
  const t = r.t;
  const f = sel.clauses.FETCH;
  if (f === undefined || !r.isWord(f + 1, "FIRST", "NEXT")) return null;
  let rows = f + 2;
  for (let depth = 0; rows < sel.end && !(depth === 0 && r.isWord(rows, "ROW", "ROWS")); rows++) {
    depth += (r.isOp(rows, "(") ? 1 : 0) - (r.isOp(rows, ")") ? 1 : 0);
  }
  if (!(r.isWord(rows + 1, "WITH") && r.isWord(rows + 2, "TIES"))) return null;
  const at = t[f][2];
  const count = rows === f + 2 ? "1" : r.src.slice(t[f + 2][2], t[rows - 1][3]);
  const tail = { at, from: t[rows + 1][2], to: t[rows + 2][3] };
  if (!("ORDER" in sel.clauses)) return { ...tail, text: "ONLY" };
  if (r.reading().afterSetOp(sel.k) || (sel.k > 0 && r.isWord(sel.k - 1, ...SET_OPS, "ALL")) ||
      r.isWord(sel.clauses.ORDER + 1, "SIBLINGS") || correlated(r, sel)) {
    return { ...tail, text: null };
  }
  const src = (a, b) => (a < b ? r.src.slice(t[a][2], t[b - 1][3]) : "");
  // Un * ou t.* de la liste : la n-ième colonne n'est plus le n-ième élément (ORDER BY n).
  const star = sel.items.some(([x, y]) => r.isOp(y - 1, "*") && (y - 1 === x || r.isOp(y - 2, ".")));
  const [oa, ob] = sel.region("ORDER", 2);
  const parts = r.splitTop(oa, ob);
  if (star && parts.some(([x, y]) => t[x][0] === "num" && (x + 1 === y || r.isWord(x + 1, "ASC", "DESC", "NULLS")))) {
    return { ...tail, text: null };
  }
  const keys = parts.map(([x, y], i) => {
    let e = y;                                       // fin de l'expression : ASC|DESC [NULLS …]
    if (r.isWord(e - 2, "NULLS") && r.isWord(e - 1, "FIRST", "LAST")) e -= 2;
    if (r.isWord(e - 1, "ASC", "DESC")) e -= 1;
    const item = e !== x + 1 ? null : t[x][0] === "num" ? sel.items[Number(t[x][1]) - 1]
      : ["id", "qid"].includes(t[x][0]) ? sel.items.find(([, , alias]) => alias !== null &&
        alias === (t[x][0] === "qid" ? t[x][1].slice(1, -1).toUpperCase() : t[x][1].toUpperCase())) : null;
    const expr = item ? `(${src(item[0], item[1])})` : src(x, e);
    return { value: `${expr} AS ora__k${i + 1}`, order: `ora__k${i + 1}${e < y ? " " + src(e, y) : ""}` };
  });
  let a = sel.k + 1;
  const distinct = r.isWord(a, "DISTINCT", "UNIQUE") ? "DISTINCT " : "";
  if (r.isWord(a, "DISTINCT", "UNIQUE", "ALL")) a++;
  // Corps de la requête : FROM … jusqu'à ORDER BY (GROUP BY, HAVING, CONNECT BY compris).
  const body = src(sel.first, sel.clauses.ORDER);
  const inner = `SELECT ${distinct}${keys.map((k) => k.value).join(", ")}, ${src(a, sel.first)} ${body}`;
  const ranked = `SELECT RANK() OVER (ORDER BY ${keys.map((k) => k.order).join(", ")}) AS ora__rk ` +
    `FROM (${inner}) ora__t`;
  const offset = "OFFSET" in sel.clauses && sel.clauses.OFFSET < f ? src(sel.clauses.OFFSET + 1, f).replace(/\s*\bROWS?\s*$/i, "") : null;
  const limit = offset === null
    ? `(SELECT COUNT(*) FROM (${ranked}) ora__r WHERE ora__rk <= (${count}))`
    : `(SELECT CASE WHEN COUNT(*) > (${offset}) THEN COUNT(*) - (${offset}) ELSE 0 END ` +
      `FROM (${ranked}) ora__r WHERE ora__rk <= (${offset}) + (${count}))`;
  return { at, from: t[f + 2][2], to: t[rows + 2][3], text: `${limit} ROWS ONLY`, };
}

// La requête sel cite-t-elle (nom.colonne) une relation de la requête qui l'englobe, sans en
// avoir une de ce nom (une relation à alias ne se nomme que par lui) ? Une telle référence ne se
// lit pas dans LIMIT, sous SQLite. Une colonne de la requête englobante citée sans préfixe
// n'est pas repérée : SQLite la dit inconnue.
function correlated(r, sel) {
  const t = r.t;
  const name = (k) => (k === null || k === undefined ? null : t[k][0] === "qid" ? t[k][1].slice(1, -1).toUpperCase() : t[k][1].toUpperCase());
  const inside = (k) => k > sel.k && k < sel.end;
  const local = new Set(), outer = new Set();
  for (const rel of r.reading().relations) {
    const own = inside(rel.start);
    const names = [name(rel.alias), rel.table !== null && !(own && rel.alias !== null) ? name(rel.table) : null];
    for (const n of names.filter(Boolean)) (own ? local : outer).add(n);
  }
  for (let k = sel.k + 1; k < sel.end - 1; k++) {
    if (["id", "qid"].includes(t[k][0]) && r.isOp(k + 1, ".") && !r.isOp(k - 1, ".")) {
      const n = name(k);
      if (outer.has(n) && !local.has(n)) return true;
    }
  }
  return false;
}

// ── Fonctions analytiques ────────────────────────────────────────────────────

function rewriteWindows(sql) {
  for (;;) {
    const r = new Rewriter(sql);
    const found = windowCall(r);
    if (!found) return sql;
    sql = sql.slice(0, found.from) + found.text + sql.slice(found.to);
  }
}

// Premier appel à réécrire : { from, to, text }, null s'il n'y en a pas.
function windowCall(r) {
  const t = r.t;
  const src = (a, b) => (a < b ? r.src.slice(t[a][2], t[b - 1][3]) : "");
  for (let k = 0; k + 1 < t.length; k++) {
    const fn = r.isWord(k, "RATIO_TO_REPORT", "COUNT", "MIN", "MAX") && r.isOp(k + 1, "(") &&
      (k === 0 || !r.isOp(k - 1, ".")) ? t[k][1].toUpperCase() : null;
    if (!fn) continue;
    const close = r.matchParen(k + 1, t.length);
    if (close === null || !r.isWord(close + 1, "OVER") || !r.isOp(close + 2, "(")) continue;
    const end = r.matchParen(close + 2, t.length);
    if (end === null || ordered(r, close + 3, end)) continue;
    const spec = src(close + 3, end);
    const distinct = r.isWord(k + 2, "DISTINCT", "UNIQUE");
    if (fn === "RATIO_TO_REPORT") {
      if (distinct) continue;
      const e = src(k + 2, close);
      return { from: t[k][2], to: t[end][3], text: `((${e}) / NULLIF(SUM(${e}) OVER (${spec}), 0))` };
    }
    if (!distinct || k + 3 >= close) continue;
    const e = src(k + 3, close);
    if (fn !== "COUNT") return { from: t[k + 2][2], to: t[k + 3][2], text: "" };
    const part = spec.trim() ? `${spec} ` : "";
    return {
      from: t[k][2], to: t[end][3],
      text: `(DENSE_RANK() OVER (${part}ORDER BY ${e} ASC NULLS LAST) + ` +
        `DENSE_RANK() OVER (${part}ORDER BY ${e} DESC NULLS FIRST) - 1 - ` +
        `MAX(CASE WHEN (${e}) IS NULL THEN 1 ELSE 0 END) OVER (${spec}))`,
    };
  }
  return null;
}

// La fenêtre [a, b[ a-t-elle un ORDER BY ou un cadre (ROWS, RANGE, GROUPS) à son premier niveau ?
function ordered(r, a, b) {
  for (let m = a, depth = 0; m < b; m++) {
    if (r.isOp(m, "(")) depth++;
    else if (r.isOp(m, ")")) depth--;
    else if (depth === 0 && (r.isWord(m, "ORDER", "ROWS", "RANGE", "GROUPS"))) return true;
  }
  return false;
}

// ── Contrôles stricts ────────────────────────────────────────────────────────

// Fonctions dont la fenêtre doit être ordonnée (ORA-30485 sans ORDER BY).
// Mots après lesquels « nom ( » nomme un objet : CREATE TABLE lead (…), INSERT INTO rank (…).
const OBJECT_BEFORE = ["TABLE", "VIEW", "INTO", "UPDATE", "FROM", "JOIN", "CONSTRAINT", "INDEX", "REFERENCES", "EXISTS"];
const NEEDS_ORDER = ["RANK", "DENSE_RANK", "ROW_NUMBER", "CUME_DIST", "PERCENT_RANK", "NTILE", "LAG", "LEAD"];

// Refus d'Oracle pour la première fonction de fenêtrage mal écrite de r (Rewriter), null sinon.
export function checkWindows(r) {
  const t = r.t;
  for (let k = 0; k + 1 < t.length; k++) {
    if (t[k][0] !== "id" || !r.isOp(k + 1, "(") || (k > 0 && r.isOp(k - 1, "."))) continue;
    const name = t[k][1].toUpperCase();
    const close = r.matchParen(k + 1, t.length);
    if (close === null) continue;
    // Nom de table, de vue, de CTE ou de contrainte (LEAD, RANK… ne sont pas réservés), pas un appel.
    if ((k > 0 && r.isWord(k - 1, ...OBJECT_BEFORE)) || r.inCreateIndex(k) ||
        (r.isWord(close + 1, "AS") && r.isOp(close + 2, "("))) continue;
    const over = r.isWord(close + 1, "OVER") && r.isOp(close + 2, "(");
    if (FUNCTIONS[name]?.kind === "fenêtre" && !r.isWord(close + 1, "OVER", "WITHIN")) {
      return "ORA-30484: missing OVER clause, or invalid identifier found for window function - " +
        `${name} est une fonction analytique : elle s'écrit ${FUNCTIONS[name].usage}.`;
    }
    if (!over) continue;
    const end = r.matchParen(close + 2, t.length);
    if (end === null) continue;
    const top = (frame, ...words) => {
      for (let m = close + 3, depth = 0; m < end; m++) {
        if (r.isOp(m, "(")) depth++;
        else if (r.isOp(m, ")")) depth--;
        else if (depth === 0 && r.isWord(m, ...words) && (!frame || r.isWord(m + 1, "BETWEEN", "UNBOUNDED", "CURRENT") ||
          (m + 1 < end && t[m + 1][0] === "num"))) return true;
      }
      return false;
    };
    const order = top(false, "ORDER");
    if (order && (name === "RATIO_TO_REPORT" || r.isWord(k + 2, "DISTINCT", "UNIQUE"))) {
      const what = name === "RATIO_TO_REPORT" ? "RATIO_TO_REPORT" : `${name}(DISTINCT …)`;
      return `ORA-30487: ORDER BY not allowed here - la fenêtre de ${what} porte sur toute la ` +
        "partition : elle ne s'ordonne pas, écrivez OVER (PARTITION BY …) ou OVER ().";
    }
    if (!order && NEEDS_ORDER.includes(name)) {
      return "ORA-30485: missing ORDER BY expression in the window specification - " +
        `${name} dépend de l'ordre des lignes : écrivez OVER ([PARTITION BY …] ORDER BY …).`;
    }
    if (!order && top(true, "ROWS", "RANGE", "GROUPS")) {
      return "ORA-30485: missing ORDER BY expression in the window specification - un cadre " +
        "(ROWS, RANGE) se compte dans l'ordre des lignes : ajoutez ORDER BY … avant lui.";
    }
  }
  return null;
}
