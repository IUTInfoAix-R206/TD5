// oracle-analytic.js - formes d'Oracle que SQLite n'a pas, réécrites en syntaxe Oracle que la
// suite de la traduction (translateOracle, oracle-translate.js) sait traiter ; appelé en tête de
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
//      vaut ONLY (Oracle). Position (ORDER BY 2) ou alias du SELECT : son expression.
//      Après une opération ensembliste : la copie classe l'ensemble entier (WITH ora__u
//      (ora__c1, …) AS (…)), clés par position ou nom de colonne de la 1re branche. Dans une
//      sous-requête qui cite une table de la requête englobante (SQLite n'admet pas de
//      corrélation dans LIMIT) : la requête devient une table dérivée classée par RANK (et
//      ROW_NUMBER pour OFFSET), filtrée sur le rang ; DISTINCT : classement après un SELECT
//      DISTINCT intérieur. Non simulé (WITH TIES laissé, refus expliqué par error-explain.js) :
//      * avec ORDER BY n, clé d'ensemble qui n'est ni position ni colonne, ORDER SIBLINGS BY.
//   2. RATIO_TO_REPORT(e) OVER (…) → (e) / NULLIF(SUM(e) OVER (…), 0) : NULL pour une somme
//      nulle, comme Oracle.
//   3. COUNT(DISTINCT e) OVER (…) (ou UNIQUE) : SQLite refuse DISTINCT dans une fenêtre. Le nombre
//      de valeurs distinctes de la partition est rang dense croissant + rang dense décroissant
//      - 1, moins 1 si la partition contient NULL (NULL y compte comme une valeur) ;
//      MIN/MAX(DISTINCT e) OVER = MIN/MAX(e) OVER. Oracle refuse ORDER BY dans ces fenêtres
//      (ORA-30487, checkWindows).
//   4. SUM/AVG(DISTINCT e) OVER (…) et MEDIAN(e) OVER (…) : SQLite n'admet en fenêtre que ses
//      propres agrégats ; json_group_array(e) OVER (…) recueille les valeurs de la fenêtre et
//      ORA_W_SUM_DISTINCT, ORA_W_AVG_DISTINCT, ORA_W_MEDIAN (oracle-install.js) les calculent.
//      MEDIAN refuse DISTINCT (ORA-30482) et ORDER BY (ORA-30487).
//   5. IGNORE NULLS | RESPECT NULLS (après la parenthèse, ou après la valeur) et FROM FIRST | LAST
//      de FIRST_VALUE, LAST_VALUE, NTH_VALUE, LAG et LEAD : RESPECT NULLS et FROM FIRST, formes par
//      défaut, sont retirés ; sinon les valeurs de la fenêtre sont recueillies de même (LAG : les
//      lignes d'avant, LEAD : celles d'après) et ORA_W_NTH en prend la n-ième.
//      withoutNullTreatment : le même texte sans ces mots, pour les contrôles.
// checkWindows (contrôle strict, appelé par checkOracle) refuse comme Oracle une fonction de
// fenêtrage sans OVER (ORA-30484), une fenêtre sans ORDER BY pour un classement, LAG, LEAD ou
// un cadre ROWS/RANGE (ORA-30485), un ORDER BY dans la fenêtre d'un agrégat DISTINCT ou de
// RATIO_TO_REPORT (ORA-30487) : SQLite les accepte ou les refuse autrement.
// Tests : scripts/test-oracle-analytic.mjs ; sous Oracle, sondes de verify-oracle-session.
import { SqlReader } from "./query-reading.js";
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
    const r = new SqlReader(sql);
    const found = r.reading().selects.map((sel) => percent(r, sel) ?? ties(r, sel)).find((x) => x && !done.has(x.at));
    if (!found) return sql;
    if (found.text === null) { done.add(found.at); continue; }
    sql = sql.slice(0, found.from) + found.text + sql.slice(found.to);
    done = new Set();
  }
}

// FETCH FIRST p PERCENT ROWS … de la requête sel : p PERCENT devient le nombre de lignes
// correspondant, ORA_PERCENT(p, (SELECT COUNT(*) FROM (requête sans ORDER BY, OFFSET ni FETCH))),
// compté avant OFFSET comme Oracle. Même résultat que ties ; non simulée si sel est corrélée.
function percent(r, sel) {
  const t = r.t;
  const f = sel.clauses.FETCH;
  if (f === undefined || !r.isWord(f + 1, "FIRST", "NEXT")) return null;
  let p = f + 2;
  for (let depth = 0; p < sel.end && !(depth === 0 && r.isWord(p, "ROW", "ROWS", "PERCENT")); p++) {
    depth += (r.isOp(p, "(") ? 1 : 0) - (r.isOp(p, ")") ? 1 : 0);
  }
  if (p === f + 2 || !r.isWord(p, "PERCENT") || !r.isWord(p + 1, "ROW", "ROWS") || !r.isWord(p + 2, "ONLY", "WITH")) return null;
  const at = t[f].start;
  const compound = r.reading().afterSetOp(sel.k) || (sel.k > 0 && r.isWord(sel.k - 1, ...SET_OPS, "ALL"));
  const start = compound ? compoundStart(r, sel) : sel.k;
  if (correlated(r, sel) || start < 0) return { at, from: at, to: at, text: null };
  const stop = Math.min(...["ORDER", "OFFSET", "FETCH"].filter((c) => c in sel.clauses).map((c) => sel.clauses[c]));
  const rows = r.src.slice(t[start].start, t[stop - 1].end);
  return { at, from: t[f + 2].start, to: t[p].end,
    text: `ORA_PERCENT(${r.src.slice(t[f + 2].start, t[p - 1].end)}, (SELECT COUNT(*) FROM (${rows}) ora__n))` };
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
  const at = t[f].start;
  const count = rows === f + 2 ? "1" : r.src.slice(t[f + 2].start, t[rows - 1].end);
  const tail = { at, from: t[rows + 1].start, to: t[rows + 2].end };
  if (!("ORDER" in sel.clauses)) return { ...tail, text: "ONLY" };
  const src = (a, b) => (a < b ? r.src.slice(t[a].start, t[b - 1].end) : "");
  const offset = "OFFSET" in sel.clauses && sel.clauses.OFFSET < f ? src(sel.clauses.OFFSET + 1, f).replace(/\s*\bROWS?\s*$/i, "") : null;
  // Nombre de lignes à garder : celles de rang ≤ (o +) n dans ranked (requête qui classe les lignes).
  const limit = (ranked) => (offset === null
    ? `(SELECT COUNT(*) FROM (${ranked}) ora__r WHERE ora__rk <= (${count}))`
    : `(SELECT CASE WHEN COUNT(*) > (${offset}) THEN COUNT(*) - (${offset}) ELSE 0 END ` +
      `FROM (${ranked}) ora__r WHERE ora__rk <= (${offset}) + (${count}))`);
  if (r.isWord(sel.clauses.ORDER + 1, "SIBLINGS")) return { ...tail, text: null };
  if (r.reading().afterSetOp(sel.k) || (sel.k > 0 && r.isWord(sel.k - 1, ...SET_OPS, "ALL"))) {
    const ranked = compoundRanking(r, sel);
    return ranked === null ? { ...tail, text: null } : { at, from: t[f + 2].start, to: t[rows + 2].end, text: `${limit(ranked)} ROWS ONLY` };
  }
  if (correlated(r, sel)) {
    const text = correlatedTies(r, sel, count, offset);
    return text === null ? { ...tail, text: null } : { at, from: t[sel.k].start, to: t[rows + 2].end, text };
  }
  // Un * ou t.* de la liste : la n-ième colonne n'est plus le n-ième élément (ORDER BY n).
  const star = sel.items.some(([x, y]) => r.isOp(y - 1, "*") && (y - 1 === x || r.isOp(y - 2, ".")));
  const [oa, ob] = sel.region("ORDER", 2);
  const parts = r.splitTop(oa, ob);
  if (star && parts.some(([x, y]) => t[x].kind === "num" && (x + 1 === y || r.isWord(x + 1, "ASC", "DESC", "NULLS")))) {
    return { ...tail, text: null };
  }
  const keys = parts.map(([x, y], i) => {
    let e = y;                                       // fin de l'expression : ASC|DESC [NULLS …]
    if (r.isWord(e - 2, "NULLS") && r.isWord(e - 1, "FIRST", "LAST")) e -= 2;
    if (r.isWord(e - 1, "ASC", "DESC")) e -= 1;
    const item = e !== x + 1 ? null : t[x].kind === "num" ? sel.items[Number(t[x].text) - 1]
      : ["id", "qid"].includes(t[x].kind) ? sel.items.find(([, , alias]) => alias !== null &&
        alias === (t[x].kind === "qid" ? t[x].text.slice(1, -1).toUpperCase() : t[x].upper)) : null;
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
  return { at, from: t[f + 2].start, to: t[rows + 2].end, text: `${limit(ranked)} ROWS ONLY` };
}

// Sous-requête corrélée (SQLite n'en admet pas dans LIMIT) : la requête sel devient une table
// dérivée qui classe ses lignes (RANK, et ROW_NUMBER pour OFFSET), filtrée sur le rang.
// Colonnes : alias ou nom de colonne de chaque élément, ora__cN sinon. null (non simulé) avec
// DISTINCT ou un * dans la liste.
function correlatedTies(r, sel, count, offset) {
  const t = r.t;
  const src = (a, b) => (a < b ? r.src.slice(t[a].start, t[b - 1].end) : "");
  if (sel.items.length === 0 || sel.items.some(([x, y]) => r.isOp(y - 1, "*"))) return null;
  const distinct = r.isWord(sel.k + 1, "DISTINCT", "UNIQUE");
  const same = (a, b) => src(...a).replace(/\s+/g, "").toUpperCase() === src(...b).replace(/\s+/g, "").toUpperCase();
  const column = ([x, y, alias]) => {
    if (alias !== null && alias !== undefined) return `"${alias}"`;
    return ["id", "qid"].includes(t[y - 1].kind) && (y - 1 === x || r.isOp(y - 2, ".")) ? `"${t[y - 1].kind === "qid" ? t[y - 1].text.slice(1, -1) : t[y - 1].upper}"` : null;
  };
  // Clés : expression de l'élément désigné (position, alias) ; avec DISTINCT, colonne ora__cN
  // de l'élément (Oracle exige que la clé soit dans la liste : ORA-01791).
  const keys = [];
  for (const [x, y] of r.splitTop(...sel.region("ORDER", 2))) {
    let e = y;
    if (r.isWord(e - 2, "NULLS") && r.isWord(e - 1, "FIRST", "LAST")) e -= 2;
    if (r.isWord(e - 1, "ASC", "DESC")) e -= 1;
    let i = e !== x + 1 ? -1 : t[x].kind === "num" ? Number(t[x].text) - 1
      : ["id", "qid"].includes(t[x].kind) ? sel.items.findIndex(([, , alias]) => alias !== null &&
        alias === (t[x].kind === "qid" ? t[x].text.slice(1, -1) : t[x].upper)) : -1;
    if (i < 0 && distinct) i = sel.items.findIndex((item) => same(item, [x, e]));
    if (distinct && !(i >= 0 && i < sel.items.length)) return null;
    const item = sel.items[i];
    keys.push(`${distinct ? `ora__c${i + 1}` : item ? `(${src(item[0], item[1])})` : src(x, e)}${e < y ? " " + src(e, y) : ""}`);
  }
  const order = keys.join(", ");
  const inner = sel.items.map((item, i) => `${src(item[0], item[1])} AS ora__c${i + 1}`).join(", ");
  const outer = sel.items.map((item, i) => `ora__c${i + 1}${column(item) ? " AS " + column(item) : ""}`).join(", ");
  const body = src(sel.first, sel.clauses.ORDER);
  const rn = offset === null ? "" : `, ROW_NUMBER() OVER (ORDER BY ${order}) AS ora__rn`;
  const ranks = `RANK() OVER (ORDER BY ${order}) AS ora__rk${rn}`;
  const ranked = distinct
    ? `SELECT ora__d.*, ${ranks} FROM (SELECT DISTINCT ${inner} ${body}) ora__d`
    : `SELECT ${inner}, ${ranks} ${body}`;
  const where = offset === null ? `ora__rk <= (${count})` : `ora__rk <= (${offset}) + (${count}) AND ora__rn > (${offset})`;
  return `SELECT ${outer} FROM (${ranked}) ora__w WHERE ${where} ORDER BY ora__rk`;
}

// Opération ensembliste dont sel est la dernière branche : requête qui classe ses lignes,
// sur une copie nommée ora__u (ora__c1, …) ; null si une clé de l'ORDER BY n'est ni une
// position ni le nom d'une colonne de la 1re branche, ou si celle-ci a un * (nombre de colonnes).
function compoundRanking(r, sel) {
  const t = r.t;
  const reading = r.reading();
  const src = (a, b) => (a < b ? r.src.slice(t[a].start, t[b - 1].end) : "");
  const start = compoundStart(r, sel);
  if (start < 0) return null;
  const first = reading.selects.find((s) => s.k >= start);
  if (!first || first.items.some(([x, y]) => r.isOp(y - 1, "*"))) return null;
  const name = (k) => (t[k].kind === "qid" ? t[k].text.slice(1, -1) : t[k].upper);
  const columnOf = ([x, y, alias]) => (alias !== null && alias !== undefined ? alias
    : ["id", "qid"].includes(t[y - 1].kind) && (y - 1 === x || r.isOp(y - 2, ".")) ? name(y - 1) : null);
  const names = first.items.map(columnOf);
  const keys = [];
  for (const [x, y] of r.splitTop(...sel.region("ORDER", 2))) {
    let e = y;
    if (r.isWord(e - 2, "NULLS") && r.isWord(e - 1, "FIRST", "LAST")) e -= 2;
    if (r.isWord(e - 1, "ASC", "DESC")) e -= 1;
    if (e !== x + 1) return null;
    const i = t[x].kind === "num" ? Number(t[x].text) - 1 : ["id", "qid"].includes(t[x].kind) ? names.indexOf(name(x)) : -1;
    if (!(i >= 0 && i < names.length)) return null;
    keys.push(`ora__c${i + 1}${e < y ? " " + src(e, y) : ""}`);
  }
  const cols = names.map((_, i) => `ora__c${i + 1}`).join(", ");
  return `WITH ora__u (${cols}) AS (${src(start, sel.clauses.ORDER)}) ` +
    `SELECT RANK() OVER (ORDER BY ${keys.join(", ")}) AS ora__rk FROM ora__u`;
}

// Premier jeton de l'opération ensembliste dont sel est la dernière branche, -1 sinon.
function compoundStart(r, sel) {
  const reading = r.reading();
  const B = reading.blockOf(sel.k);
  const block = reading.blocks[B];
  for (let m = block.kind === "top" ? block.open : block.open + 1; m < sel.k; m++) {
    if (reading.blockOf(m) !== B) continue;
    if (r.isWord(m, "SELECT") || (r.isOp(m, "(") && reading.blocks.some((x) => x.open === m && x.kind === "branch"))) return m;
  }
  return -1;
}

// La requête sel cite-t-elle (nom.colonne) une relation de la requête qui l'englobe, sans en
// avoir une de ce nom (une relation à alias ne se nomme que par lui) ? Une telle référence ne se
// lit pas dans LIMIT, sous SQLite. Une colonne de la requête englobante citée sans préfixe
// n'est pas repérée : SQLite la dit inconnue.
function correlated(r, sel) {
  const t = r.t;
  const name = (k) => (k === null || k === undefined ? null : t[k].kind === "qid" ? t[k].text.slice(1, -1).toUpperCase() : t[k].upper);
  const inside = (k) => k > sel.k && k < sel.end;
  const local = new Set(), outer = new Set();
  for (const rel of r.reading().relations) {
    const own = inside(rel.start);
    const names = [name(rel.alias), rel.table !== null && !(own && rel.alias !== null) ? name(rel.table) : null];
    for (const n of names.filter(Boolean)) (own ? local : outer).add(n);
  }
  for (let k = sel.k + 1; k < sel.end - 1; k++) {
    if (["id", "qid"].includes(t[k].kind) && r.isOp(k + 1, ".") && !r.isOp(k - 1, ".")) {
      const n = name(k);
      if (outer.has(n) && !local.has(n)) return true;
    }
  }
  return false;
}

// ── Fonctions analytiques ────────────────────────────────────────────────────

const NULL_TREATMENT = /\b(?:IGNORE|RESPECT)\s+NULLS\b|\bFROM\s+(?:FIRST|LAST)\b/i;

// Appel f(valeur [IGNORE|RESPECT NULLS] [, …]) [FROM FIRST|LAST] [IGNORE|RESPECT NULLS] OVER (…) au
// jeton k : { fn, args, ignore, last, over, end }, null si ces mots n'y sont pas, ou mal placés.
function nullTreatment(r, k) {
  if (!r.isWord(k, "FIRST_VALUE", "LAST_VALUE", "NTH_VALUE", "LAG", "LEAD") || !r.isOp(k + 1, "(") ||
      (k > 0 && r.isOp(k - 1, "."))) return null;
  const close = r.matchParen(k + 1, r.t.length);
  if (close === null) return null;
  const fn = r.t[k].upper;
  const args = r.splitTop(k + 2, close);
  const treated = (m) => r.isWord(m, "IGNORE", "RESPECT") && r.isWord(m + 1, "NULLS");
  let mark = null, last = false, over = close + 1;
  if (args.length && args[0][1] - args[0][0] > 2 && treated(args[0][1] - 2)) {
    mark = args[0][1] - 2;
    args[0] = [args[0][0], mark];
  }
  let moved = mark !== null;
  if (fn === "NTH_VALUE" && r.isWord(over, "FROM") && r.isWord(over + 1, "FIRST", "LAST")) {
    last = r.isWord(over + 1, "LAST");
    over += 2;
    moved = true;
  }
  if (mark === null && treated(over)) { mark = over; over += 2; moved = true; }
  if (!moved || !r.isWord(over, "OVER") || !r.isOp(over + 1, "(")) return null;
  const end = r.matchParen(over + 1, r.t.length);
  if (end === null || !args.length) return null;
  return { fn, args, ignore: mark !== null && r.isWord(mark, "IGNORE"), last, over, end };
}

// Texte de la requête sans IGNORE NULLS, RESPECT NULLS ni FROM FIRST | LAST bien placés.
export function withoutNullTreatment(sql) {
  if (!NULL_TREATMENT.test(sql)) return sql;
  return rewriteCalls(sql, (r, k, call, src) => `${call.fn}(${call.args.map(([a, b]) => src(a, b)).join(", ")}) ${src(call.over, call.end + 1)}`);
}

// En tête de la traduction : FROM FIRST n'y est pas une clause.
export function rewriteNullTreatment(sql) {
  if (!NULL_TREATMENT.test(sql)) return sql;
  return rewriteCalls(sql, (r, k, { fn, args, ignore, last, over, end }, src) => {
    const [value, n = "1", fallback = "NULL"] = args.map(([a, b]) => src(a, b));
    if (!ignore && !last) return `${fn}(${args.map(([a, b]) => src(a, b)).join(", ")}) ${src(over, end + 1)}`;
    const shift = { LAG: "UNBOUNDED PRECEDING AND 1 PRECEDING", LEAD: "1 FOLLOWING AND UNBOUNDED FOLLOWING" }[fn];
    const spec = src(over + 2, end) + (shift ? ` ROWS BETWEEN ${shift}` : "");
    const values = `json_group_array(${value}) OVER (${spec})`;
    const back = last || fn === "LAST_VALUE" || fn === "LAG" ? 1 : 0;
    return `ORA_W_NTH(${values}, ${shift || fn === "NTH_VALUE" ? n : 1}, ${back}, ${ignore ? 1 : 0}, ${shift ? fallback : "NULL"})`;
  });
}

function rewriteCalls(sql, text) {
  for (let from = 0; ;) {
    const r = new SqlReader(sql);
    const src = (a, b) => (a < b ? r.src.slice(r.t[a].start, r.t[b - 1].end) : "");
    let k = from, call = null;
    while (k < r.t.length && !(call = nullTreatment(r, k))) k++;
    if (!call) return sql;
    sql = sql.slice(0, r.t[k].start) + text(r, k, call, src) + sql.slice(r.t[call.end].end);
    from = k;
  }
}

function rewriteWindows(sql) {
  for (;;) {
    const r = new SqlReader(sql);
    const found = windowCall(r);
    if (!found) return sql;
    sql = sql.slice(0, found.from) + found.text + sql.slice(found.to);
  }
}

// Premier appel à réécrire : { from, to, text }, null s'il n'y en a pas.
function windowCall(r) {
  const t = r.t;
  const src = (a, b) => (a < b ? r.src.slice(t[a].start, t[b - 1].end) : "");
  for (let k = 0; k + 1 < t.length; k++) {
    const fn = r.isWord(k, "RATIO_TO_REPORT", "COUNT", "MIN", "MAX", "SUM", "AVG", "MEDIAN") && r.isOp(k + 1, "(") &&
      (k === 0 || !r.isOp(k - 1, ".")) ? t[k].upper : null;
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
      return { from: t[k].start, to: t[end].end, text: `((${e}) / NULLIF(SUM(${e}) OVER (${spec}), 0))` };
    }
    // MEDIAN(e) OVER (…), SUM/AVG(DISTINCT e) OVER (…) : valeurs de la fenêtre recueillies par
    // json_group_array (agrégat de SQLite admis en fenêtre), calcul en JavaScript.
    if (fn === "MEDIAN") {
      if (distinct || k + 2 >= close) continue;
      return { from: t[k].start, to: t[end].end, text: `ORA_W_MEDIAN(json_group_array(${src(k + 2, close)}) OVER (${spec}))` };
    }
    if (!distinct || k + 3 >= close) continue;
    const e = src(k + 3, close);
    if (fn === "SUM" || fn === "AVG") {
      return { from: t[k].start, to: t[end].end, text: `ORA_W_${fn}_DISTINCT(json_group_array(${e}) OVER (${spec}))` };
    }
    if (fn !== "COUNT") return { from: t[k + 2].start, to: t[k + 3].start, text: "" };
    const part = spec.trim() ? `${spec} ` : "";
    return {
      from: t[k].start, to: t[end].end,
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

// Refus d'Oracle pour la première fonction de fenêtrage mal écrite de r (SqlReader), null sinon.
export function checkWindows(r) {
  const t = r.t;
  for (let k = 0; k + 1 < t.length; k++) {
    if (t[k].kind !== "id" || !r.isOp(k + 1, "(") || (k > 0 && r.isOp(k - 1, "."))) continue;
    const name = t[k].upper;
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
    if (name === "MEDIAN" && r.isWord(k + 2, "DISTINCT", "UNIQUE")) {
      return "ORA-30482: DISTINCT option not allowed for this function - MEDIAN porte sur toutes les " +
        "valeurs : retirez DISTINCT.";
    }
    if (!over) continue;
    const end = r.matchParen(close + 2, t.length);
    if (end === null) continue;
    // Fonction analytique dans les arguments ou la fenêtre d'une autre.
    for (let m = k + 2; m < end; m++) {
      if (r.isOp(m, "(") && r.isWord(m + 1, "SELECT", "WITH")) { m = r.matchParen(m, end) ?? end; continue; }
      if (m !== close + 1 && r.isOp(m - 1, ")") && r.isWord(m, "OVER") && r.isOp(m + 1, "(")) {
        return "ORA-30483: window  functions are not allowed here - une fonction analytique ne peut être ni " +
          `l'argument ni dans la fenêtre d'une autre (${name}) : calculez la première dans une sous-requête du ` +
          "FROM, puis l'autre au-dessus.";
      }
    }
    const top = (frame, ...words) => {
      for (let m = close + 3, depth = 0; m < end; m++) {
        if (r.isOp(m, "(")) depth++;
        else if (r.isOp(m, ")")) depth--;
        else if (depth === 0 && r.isWord(m, ...words) && (!frame || r.isWord(m + 1, "BETWEEN", "UNBOUNDED", "CURRENT") ||
          (m + 1 < end && t[m + 1].kind === "num"))) return true;
      }
      return false;
    };
    const order = top(false, "ORDER");
    if (order && (name === "RATIO_TO_REPORT" || name === "MEDIAN" || r.isWord(k + 2, "DISTINCT", "UNIQUE"))) {
      const what = name === "RATIO_TO_REPORT" || name === "MEDIAN" ? name : `${name}(DISTINCT …)`;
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
