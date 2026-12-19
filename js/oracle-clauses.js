// oracle-clauses.js - ordre des clauses d'une requête SELECT, lu comme Oracle 23ai.
//
//   rewriteClauseOrder (en tête de translateOracle, idempotente) : Oracle admet HAVING avant
//   GROUP BY (SELECT … FROM … HAVING c GROUP BY g), SQLite non : les deux clauses sont remises
//   dans l'ordre GROUP BY g HAVING c. SELECT UNIQUE et COUNT(UNIQUE x), synonymes d'Oracle de
//   DISTINCT, deviennent DISTINCT.
//   checkClauses (contrôle strict, appelé par checkOracle) refuse comme Oracle :
//   - une clause GROUP BY ou HAVING écrite deux fois dans un bloc : ORA-01787 ;
//   - ORDER BY, FETCH ou OFFSET suivis d'une opération ensembliste (… ORDER BY g UNION …) :
//     ORA-03048 sur UNION, INTERSECT, MINUS ou EXCEPT (SQLite : message brut), ORA-00907
//     entre parenthèses ;
//   - ORDER BY sans FETCH ni OFFSET dans une requête entre parenthèses qui n'est ni une table
//     dérivée du FROM ni un WITH (sous-requête de IN, EXISTS, comparaison ou SELECT, branche
//     d'une opération ensembliste, CREATE … AS (…), INSERT INTO t (…)) : ORA-00907 ; vue en
//     ligne de MERGE … USING (…), UPDATE (…) ou DELETE FROM (…) admise ;
//   - LIMIT n (MySQL, PostgreSQL, SQLite) : ORA-03049 (ORA-03047, ORA-00907 : limitClause) ;
//     SELECT TOP n (SQL Server) : ORA-00923.
//   checkWithPlace (contrôle strict) : WITH entre parenthèses là où Oracle n'en veut pas (misplacedWith) ;
//   rewriteDoubledParens (traduction) : ((SELECT …)) devient (SELECT …).
// Tests : scripts/test-oracle-clauses.mjs ; sous Oracle, sonde « ordre des clauses ».
import { AGGREGATES } from "./oracle-functions.js";
import { KEYWORDS } from "./sql-tokens.js";
import { SqlReader } from "./query-reading.js";

const SET_OPS = ["UNION", "INTERSECT", "MINUS", "EXCEPT"];

// ── HAVING avant GROUP BY ────────────────────────────────────────────────────

export function rewriteClauseOrder(sql) {
  return reorder(rewriteLoneHaving(rewriteGroupConstants(rewriteUnique(sql))));
}

// HAVING sans GROUP BY ni agrégat dans le bloc : Oracle le lit comme un WHERE (les contrôles
// stricts ont refusé toute colonne qu'il lirait, ORA-00979) ; SQLite le refuse.
function rewriteLoneHaving(sql) {
  if (!/\bHAVING\b/i.test(sql)) return sql;
  const r = new SqlReader(sql);
  const q = r.reading();
  const edits = [];
  for (const sel of q.selects) {
    const having = sel.region("HAVING");
    if (!having || sel.region("GROUP", 2)) continue;
    let counted = false;
    for (let m = sel.k + 1; m < having[1]; m++) {
      if (q.selectOf(m) === sel && r.isWord(m, ...AGGREGATES) && r.isOp(m + 1, "(")) counted = true;
    }
    if (counted) continue;
    const at = sel.clauses.HAVING;
    const where = sel.region("WHERE");
    if (where) {
      edits.push([r.t[at].start, r.t[at].end, ") AND"], [r.t[where[0]].start, r.t[where[0]].start, "("]);
    } else {
      edits.push([r.t[at].start, r.t[at].end, "WHERE"]);
    }
  }
  for (const [a, b, text] of edits.sort((x, y) => y[0] - x[0])) sql = sql.slice(0, a) + text + sql.slice(b);
  return sql;
}

// Nombre seul dans GROUP BY : Oracle regroupe par cette constante (GROUP BY 1 : un seul groupe),
// SQLite par la colonne de ce rang ; « 1+0 » est une constante pour les deux.
function rewriteGroupConstants(sql) {
  if (!/\bGROUP\s+BY\b/i.test(sql)) return sql;
  const r = new SqlReader(sql);
  const ends = [];
  for (const sel of r.reading().selects) {
    const group = sel.region("GROUP", 2);
    if (!group) continue;
    for (const [a, b] of r.splitTop(...group)) if (b - a === 1 && r.t[a].kind === "num") ends.push(r.t[a].end);
  }
  for (const end of ends.sort((x, y) => y - x)) sql = `${sql.slice(0, end)}+0${sql.slice(end)}`;
  return sql;
}

// UNIQUE après SELECT, ou en tête des arguments d'un agrégat (COUNT(UNIQUE x)) : DISTINCT.
function rewriteUnique(sql) {
  if (!/\bUNIQUE\b/i.test(sql)) return sql;
  const r = new SqlReader(sql);
  const t = r.t;
  let out = sql;
  for (let k = t.length - 1; k > 0; k--) {
    if (!r.isWord(k, "UNIQUE")) continue;
    if (!(r.isWord(k - 1, "SELECT") || (r.isOp(k - 1, "(") && k > 1 && r.isWord(k - 2, ...AGGREGATES)))) continue;
    out = out.slice(0, t[k].start) + "DISTINCT" + out.slice(t[k].end);
  }
  return out;
}

function reorder(sql) {
  for (;;) {
    const r = new SqlReader(sql);
    const sel = r.reading().selects.find((s) => having(r, s));
    if (!sel) return sql;
    const t = r.t;
    const [ha, hb] = sel.region("HAVING");
    const [ga, gb] = sel.region("GROUP", 2);
    const text = (a, b) => r.src.slice(t[a].start, t[b - 1].end);
    // HAVING c GROUP BY g → GROUP BY g HAVING c (les blancs qui suivent g restent en place).
    sql = sql.slice(0, t[sel.clauses.HAVING].start) + `GROUP BY ${text(ga, gb)} HAVING ${text(ha, hb)}` +
      sql.slice(t[gb - 1].end);
  }
}

// HAVING suivi immédiatement de GROUP BY (et non d'une autre clause) dans la requête sel.
function having(r, sel) {
  const h = sel.clauses.HAVING, g = sel.clauses.GROUP;
  if (h === undefined || g === undefined || h > g) return false;
  const after = Object.values(sel.clauses).filter((p) => p > h);
  return Math.min(...after) === g && sel.region("HAVING")[0] < g;
}

// ── Contrôles stricts ────────────────────────────────────────────────────────

export function checkClauses(r) {
  const t = r.t;
  const reading = r.reading();
  for (const sel of reading.selects) {
    const limit = limitClause(r, reading, sel);
    if (limit) return limit;
    // WHERE après GROUP BY ou HAVING : ORA-03048, avant tout contrôle du regroupement.
    const late = Math.min(sel.clauses.GROUP ?? Infinity, sel.clauses.HAVING ?? Infinity);
    const hierarchy = "START" in sel.clauses || "CONNECT" in sel.clauses;   // voir hierarchyOrder
    for (let m = late + 1, depth = 0; !hierarchy && m < sel.end; m++) {
      depth += (r.isOp(m, "(") ? 1 : 0) - (r.isOp(m, ")") ? 1 : 0);
      if (depth === 0 && r.isWord(m, "WHERE")) {
        return `${r.notValid(m).split(" - ")[0]} - WHERE s'écrit avant GROUP BY : il choisit les lignes avant le ` +
          "regroupement (une condition sur les groupes s'écrit dans HAVING).";
      }
    }
    // Clause écrite deux fois au premier niveau du bloc.
    const seen = new Set();
    for (let m = sel.k + 1, depth = 0; m < sel.end; m++) {
      if (r.isOp(m, "(")) depth++;
      else if (r.isOp(m, ")")) depth--;
      else if (depth === 0 && ((r.isWord(m, "GROUP") && r.isWord(m + 1, "BY")) || r.isWord(m, "HAVING"))) {
        const word = t[m].upper;
        if (seen.has(word)) {
          return `ORA-01787: only one clause allowed per query block - ${word === "GROUP" ? "GROUP BY" : word} ` +
            "figure deux fois : une requête n'a qu'un GROUP BY et qu'un HAVING (réunissez les conditions par AND).";
        }
        seen.add(word);
      }
    }
    const ends = ["ORDER", "FETCH", "OFFSET"].filter((c) => c in sel.clauses);
    const kind = reading.blocks[reading.blockOf(sel.k)].kind;
    // … ORDER BY g UNION … : le tri et la limite d'une opération ensembliste se placent après
    // sa dernière branche. Entre parenthèses, Oracle attend la « ) » : ORA-00907.
    if (ends.length && sel.end < t.length && r.isWord(sel.end, ...SET_OPS) && kind !== "top") {
      return "ORA-00907: missing right parenthesis - dans une requête entre parenthèses, ORDER BY, FETCH " +
        `et OFFSET terminent la requête : placez-les après la dernière branche du ${t[sel.end].upper}.`;
    }
    if (ends.length && sel.end < t.length && r.isWord(sel.end, ...SET_OPS)) {
      const op = t[sel.end].upper;
      const what = ends.map((c) => (c === "ORDER" ? "ORDER BY" : c)).join(", ");
      return `ORA-03048: SQL reserved word '${op}' is not syntactically valid following '${r.before(sel.end)}' - ` +
        `${what} porte sur tout le résultat : placez-le après la dernière branche du ${op}.`;
    }
    // ORDER BY sans limite dans une requête entre parenthèses (hors FROM et WITH, et hors vue en
    // ligne de MERGE … USING (…), UPDATE (…), DELETE FROM (…), qu'Oracle admet).
    const open = reading.blocks[reading.blockOf(sel.k)].open;
    if (open > 0 && r.isWord(open - 1, "USING", "UPDATE", "FROM", "JOIN")) continue;
    if ("ORDER" in sel.clauses && !("FETCH" in sel.clauses) && !("OFFSET" in sel.clauses) &&
        (kind === "sub" || kind === "branch") && sel.end < t.length && r.isOp(sel.end, ")")) {
      return "ORA-00907: missing right parenthesis - Oracle n'admet pas ORDER BY dans une requête entre " +
        "parenthèses, sauf une table dérivée du FROM ou un WITH, ou suivi de FETCH FIRST : l'ordre des " +
        "lignes d'une sous-requête n'a pas de sens, retirez-le (triez la requête englobante).";
    }
  }
  return null;
}

// ── WITH entre parenthèses et parenthèses en trop ────────────────────────────

// Mots après lesquels une « ( » n'ouvre pas les arguments d'une fonction (ni VALUES).
const BEFORE_QUERY = ["IN", "EXISTS", "ALL", "ANY", "SOME", "AS", "FROM", "JOIN", "USING", "WHERE", "AND", "OR", "NOT",
  "SELECT", "DISTINCT", "UNIQUE", "ON", "HAVING", "WHEN", "THEN", "ELSE", "CASE", "BETWEEN", "LIKE", "BY", "PRIOR",
  ...SET_OPS];

const WITH_PLACE = "unsupported use of WITH clause - Oracle n'admet pas ici une requête qui commence par WITH : ni en " +
  "branche d'une opération ensembliste, ni entre parenthèses en tête d'instruction, dans CREATE … AS (…) ou " +
  "INSERT INTO … (…), ni entre doubles parenthèses. Écrivez le WITH en tête de l'instruction, avant le SELECT.";

// Relevé sous Oracle 23ai : (WITH …) est admis seul comme sous-requête, table dérivée ou corps d'un
// WITH ; ((WITH …)) ne l'est que dans le FROM. Ailleurs : ORA-32034, ou ORA-00936 là où Oracle
// attend une expression (élément du SELECT, argument, SET c = …) sans opérateur qui précède.
export function checkWithPlace(r) {
  const t = r.t;
  if (!t.some((_, m) => r.isWord(m, "WITH"))) return null;
  const q = r.reading();
  const setOpBefore = (m) => r.isWord(m - 1, ...SET_OPS) || (r.isWord(m - 1, "ALL") && r.isWord(m - 2, "UNION"));
  for (let m = 1; m < t.length; m++) {
    if (!r.isWord(m, "WITH") || !(r.isOp(m - 1, "(") || setOpBefore(m))) continue;
    const refused = misplacedWith(r, q, m, setOpBefore);
    if (refused) return refused;
  }
  return null;
}

function misplacedWith(r, q, at, setOpBefore) {
  const t = r.t;
  // « ( » qui englobe le jeton k, -1 au premier niveau.
  const enclosing = (k) => {
    for (let j = k - 1, depth = 0; j >= 0; j--) {
      if (r.isOp(j, ")")) depth++;
      else if (r.isOp(j, "(") && depth-- === 0) return j;
      else if (r.isOp(j, ";") && depth === 0) return -1;
    }
    return -1;
  };
  const call = (k) => k > 0 && t[k - 1].kind === "id" && !KEYWORDS.has(t[k - 1].upper) && !r.isWord(k - 1, ...BEFORE_QUERY);
  let open = at, bad = false, wrapped = false;
  if (r.isOp(at - 1, "(")) open = at - 1;
  for (;;) {
    const close = open === at ? -1 : q.match(open);
    if (open !== at && close < 0) return null;             // parenthèse non fermée : autre erreur
    const head = open === 0 || r.isOp(open - 1, "(", ";");
    if (setOpBefore(open) || (head && r.isWord(close + 1, ...SET_OPS, "ORDER", "FETCH", "OFFSET"))) {
      bad = true;
      const outer = enclosing(open);
      if (outer < 0) return `ORA-32034: ${WITH_PLACE}`;
      open = outer;
    } else if (r.isOp(open - 1, "(") && !call(open - 1) && r.isOp(close + 1, ")")) {
      wrapped = true;
      open--;
    } else break;
  }
  const before = open - 1;
  const with32034 = `ORA-32034: ${WITH_PLACE}`;
  if (open === 0 || r.isOp(before, ";") || r.isWord(before, "VALUES")) return with32034;
  // VALUES ((WITH …) + 1) : refusé aussi, mais VALUES ((WITH …), 2) est admis.
  if (r.isOp(before, "(") && r.isWord(before - 1, "VALUES") && !r.isOp(q.match(open) + 1, ",")) return with32034;
  if (q.clauseAt(open) === "from") return bad ? with32034 : null;
  if (r.isWord(before, "USING") || q.ctes.some((c) => c.body === open)) return bad || wrapped ? with32034 : null;
  if (r.isWord(before, "AS") || insertSource(r, open)) return with32034;
  if (!bad && !wrapped) return null;
  if (r.isWord(before, "CASE")) return "ORA-00923: FROM keyword not found where expected - ((WITH …)) : retirez les parenthèses en trop.";
  return afterOperator(r, before) ? with32034
    : "ORA-00936: missing expression - Oracle n'admet pas ici une requête qui commence par WITH dans des " +
      "parenthèses en trop, ou en branche d'une opération ensembliste : écrivez (WITH … SELECT …) entre " +
      "parenthèses simples, ou placez le WITH en tête de l'instruction.";
}

// INSERT INTO [schéma.]t [(colonnes)] ( … : la « ( » en k ouvre la source.
function insertSource(r, k) {
  let m = k - 1;
  if (r.isOp(m, ")")) m = (r.openOf(m) ?? 0) - 1;
  if (r.isOp(m - 1, ".")) m -= 2;
  return r.isWord(m - 1, "INTO");
}

// Le jeton k est un opérateur dont on lit l'opérande droit, ou ouvre la liste d'un IN, ANY ou ALL.
// Le « = » d'une affectation de SET n'en est pas un.
function afterOperator(r, k) {
  if (r.isOp(k, "(")) return r.isWord(k - 1, "IN", "ANY", "ALL", "SOME");
  if (r.isWord(k, "IN", "EXISTS", "LIKE", "BETWEEN", "ANY", "ALL", "SOME")) return true;
  const back = (from, words) => {
    for (let j = from, depth = 0; j >= 0; j--) {
      if (r.isOp(j, ")")) depth++;
      else if (r.isOp(j, "(") && depth-- === 0) return null;
      else if (depth === 0 && r.isWord(j, ...words)) return r.t[j].upper;
    }
    return null;
  };
  if (r.isWord(k, "AND")) return back(k - 1, ["BETWEEN", "AND", "OR", "WHERE", "ON", "HAVING", "WHEN", "SELECT"]) === "BETWEEN";
  if (r.isOp(k, "=") && ["id", "qid"].includes(r.t[k - 1]?.kind)) {
    const name = r.isOp(k - 2, ".") ? k - 3 : k - 1;
    if (r.isWord(name - 1, "SET") || (r.isOp(name - 1, ",") && back(name - 1, ["SET", "WHERE", "SELECT"]) === "SET")) return false;
  }
  return r.t[k].kind === "op" && !r.isOp(k, ",", ")");
}

// ((SELECT …)) : Oracle y lit (SELECT …). Les parenthèses d'un appel de fonction et de VALUES sont gardées.
export function rewriteDoubledParens(sql) {
  if (!/\(\s*(?:(?:--[^\n]*\n|\/\*[^]*?\*\/)\s*)*\(/.test(sql)) return sql;
  const r = new SqlReader(sql), t = r.t;
  const q = r.reading();
  const drop = [];
  for (let m = 0; m + 2 < t.length; m++) {
    if (!r.isOp(m, "(") || !r.isOp(m + 1, "(") || q.match(m) < 0 || q.match(m + 1) !== q.match(m) - 1) continue;
    let k = m + 1;
    while (r.isOp(k, "(")) k++;
    if (!r.isWord(k, "SELECT", "WITH") || (m > 0 && t[m - 1].kind === "id" && !r.isWord(m - 1, ...BEFORE_QUERY))) continue;
    // Le contenu doit être une requête : ((SELECT …) + 1) n'en est pas une.
    if (!q.blocks.some((b) => b.open === m + 1)) continue;
    drop.push(m + 1, q.match(m + 1));
  }
  if (!drop.length) return sql;
  let out = "", at = 0;
  for (const k of drop.sort((a, b) => a - b)) { out += sql.slice(at, t[k].start); at = t[k].end; }
  return out + sql.slice(at);
}

// ── LIMIT et TOP (autres SGBD) ───────────────────────────────────────────────

const LIMIT_HINT = "Oracle n'a pas de LIMIT (MySQL, PostgreSQL, SQLite) : pour garder les n premières lignes, " +
  "écrivez FETCH FIRST n ROWS ONLY à la fin de la requête, après ORDER BY (OFFSET m ROWS FETCH NEXT n ROWS " +
  "ONLY pour sauter m lignes).";

// SELECT [DISTINCT] TOP n … (SQL Server) : ORA-00923. … LIMIT n (ou ALL) : ORA-03049 sur LIMIT ;
// juste après une table du FROM, Oracle lit LIMIT comme son alias et refuse le nombre
// (ORA-03047), et de même comme une colonne après WHERE, ORDER BY… ; entre parenthèses, il attend la « ) » (ORA-00907). Après START WITH et
// CONNECT BY (sans ORDER BY ensuite), Oracle cite le premier mot de ces clauses (« '...START' »).
function limitClause(r, reading, sel) {
  const t = r.t;
  const top = sel.k + (r.isWord(sel.k + 1, "DISTINCT", "UNIQUE", "ALL") ? 2 : 1);
  if (r.isWord(top, "TOP") && t[top + 1]?.kind === "num") {
    return "ORA-00923: FROM keyword not found where expected - TOP n est la syntaxe de SQL Server : Oracle " +
      "garde les n premières lignes par FETCH FIRST n ROWS ONLY, à la fin de la requête (après ORDER BY).";
  }
  const k = sel.clauses.LIMIT;
  const num = t[k + 1]?.kind === "num", paren = r.isOp(k + 1, "(");
  if (k === undefined || !(num || paren || r.isOp(k + 1, "-") || r.isWord(k + 1, "ALL"))) return null;
  if (reading.blocks[reading.blockOf(sel.k)].kind !== "top") {
    return `ORA-00907: missing right parenthesis - ${LIMIT_HINT}`;
  }
  if ((num || paren) && sel.from.some((f) => f.after === k)) {
    const what = num ? `ORA-03047: number '${t[k + 1].text}'` : "ORA-03048: SQL reserved word '('";
    return `${what} is not syntactically valid following '${r.before(k + 1)}' - ` +
      `Oracle lit LIMIT comme un alias de la table. ${LIMIT_HINT}`;
  }
  // WHERE LIMIT 1, ORDER BY LIMIT 1 : une expression est attendue, Oracle lit LIMIT comme une colonne.
  if (num && r.isWord(k - 1, "WHERE", "AND", "OR", "NOT", "HAVING", "BY", "ON")) {
    return `ORA-03047: number '${t[k + 1].text}' is not syntactically valid following '${r.before(k + 1)}' - ` +
      `Oracle lit LIMIT comme une colonne. ${LIMIT_HINT}`;
  }
  const c = sel.clauses;
  let cited = r.before(k);
  if ("START" in c && "CONNECT" in c && Math.max(c.START, c.CONNECT) < k) {
    // Après la hiérarchie, la citation repart d'ORDER BY, FETCH ou OFFSET s'il y en a un.
    const tail = ["ORDER", "FETCH", "OFFSET"].map((x) => c[x]).filter((p) => p > Math.max(c.START, c.CONNECT) && p < k);
    const lead = Math.min(...["START", "CONNECT", "GROUP", "HAVING"].filter((x) => c[x] < k).map((x) => c[x]));
    const text = tail.length ? r.src.slice(t[Math.min(...tail)].start, t[k].start) : "";
    cited = !tail.length ? `...${t[lead].upper}` : text.length <= 30 ? `...${text}` : cited;
  }
  return `ORA-03049: SQL keyword 'LIMIT' is not syntactically valid following '${cited}' - ${LIMIT_HINT}`;
}
