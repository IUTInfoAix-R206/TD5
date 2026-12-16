// oracle-clauses.js - ordre des clauses d'une requête SELECT, lu comme Oracle 23ai.
//
//   rewriteClauseOrder (en tête de translateOracle, idempotente) : Oracle admet HAVING avant
//   GROUP BY (SELECT … FROM … HAVING c GROUP BY g), SQLite non : les deux clauses sont remises
//   dans l'ordre GROUP BY g HAVING c.
//   checkClauses (contrôle strict, appelé par checkOracle) refuse comme Oracle :
//   - une clause GROUP BY ou HAVING écrite deux fois dans un bloc : ORA-01787 ;
//   - ORDER BY, FETCH ou OFFSET suivis d'une opération ensembliste (… ORDER BY g UNION …) :
//     ORA-03048 sur UNION, INTERSECT, MINUS ou EXCEPT (SQLite : message brut), ORA-00907
//     entre parenthèses ;
//   - ORDER BY sans FETCH ni OFFSET dans une requête entre parenthèses qui n'est ni une table
//     dérivée du FROM ni un WITH (sous-requête de IN, EXISTS, comparaison ou SELECT, branche
//     d'une opération ensembliste, CREATE … AS (…), INSERT INTO t (…)) : ORA-00907 ; vue en
//     ligne de MERGE … USING (…), UPDATE (…) ou DELETE FROM (…) admise.
// Tests : scripts/test-oracle-clauses.mjs ; sous Oracle, sonde « ordre des clauses ».
import { Rewriter } from "./oracle-compat.js";

const SET_OPS = ["UNION", "INTERSECT", "MINUS", "EXCEPT"];

// ── HAVING avant GROUP BY ────────────────────────────────────────────────────

export function rewriteClauseOrder(sql) {
  for (;;) {
    const r = new Rewriter(sql);
    const sel = r.reading().selects.find((s) => having(r, s));
    if (!sel) return sql;
    const t = r.t;
    const [ha, hb] = sel.region("HAVING");
    const [ga, gb] = sel.region("GROUP", 2);
    const text = (a, b) => r.src.slice(t[a][2], t[b - 1][3]);
    // HAVING c GROUP BY g → GROUP BY g HAVING c (les blancs qui suivent g restent en place).
    sql = sql.slice(0, t[sel.clauses.HAVING][2]) + `GROUP BY ${text(ga, gb)} HAVING ${text(ha, hb)}` +
      sql.slice(t[gb - 1][3]);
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
    // Clause écrite deux fois au premier niveau du bloc.
    const seen = new Set();
    for (let m = sel.k + 1, depth = 0; m < sel.end; m++) {
      if (r.isOp(m, "(")) depth++;
      else if (r.isOp(m, ")")) depth--;
      else if (depth === 0 && ((r.isWord(m, "GROUP") && r.isWord(m + 1, "BY")) || r.isWord(m, "HAVING"))) {
        const word = t[m][1].toUpperCase();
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
        `et OFFSET terminent la requête : placez-les après la dernière branche du ${t[sel.end][1].toUpperCase()}.`;
    }
    if (ends.length && sel.end < t.length && r.isWord(sel.end, ...SET_OPS)) {
      const op = t[sel.end][1].toUpperCase();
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
