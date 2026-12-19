// oracle-nested.js - agrégats imbriqués : MAX(COUNT(*)) … GROUP BY.

import { SET_OPS, Checker } from "./oracle-checks.js";
import { AGGREGATES } from "./oracle-functions.js";

// SQLite ne les connaît pas. Le bloc devient
//   SELECT <liste> FROM (SELECT <agrégats intérieurs, colonnes lues> FROM … WHERE … GROUP BY …
//     HAVING …) _gN [OFFSET/FETCH]
// où chaque agrégat intérieur et chaque colonne lue par un agrégat extérieur (une colonne du
// GROUP BY, nestedChecks) devient une colonne _gN_i de la table dérivée : une ligne par
// groupe, que les agrégats extérieurs réduisent à une seule (COUNT(*) compte les groupes).
// L'ORDER BY, sans effet sur une ligne, est retiré ; celui d'une opération ensembliste reste.
class Nested extends Checker {
  translateBlock(sel, n) {
    const { k } = sel;
    let { end } = sel;
    const pos = { ...sel.clauses };
    const member = k > 0 && (this.isWord(k - 1, ...SET_OPS) || (this.isWord(k - 1, "ALL") && this.isWord(k - 2, "UNION")));
    const outerAt = !member ? Infinity : Math.min(...["ORDER", "FETCH", "OFFSET"].filter((c) => c in pos).map((c) => pos[c]));
    let rest = "";
    if (outerAt < end) {
      rest = this.gap(outerAt - 1, outerAt) + this.src.slice(this.t[outerAt].start, this.t[end - 1].end);
      end = outerAt;
      for (const c of Object.keys(pos)) if (pos[c] >= end) delete pos[c];
    }
    const g = `_g${n}`;
    const carried = [];
    const carry = (a, b) => {
      const text = this.text(a, b);
      const i = carried.indexOf(text);
      return `${g}_${i >= 0 ? i + 1 : carried.push(text)}`;
    };
    const subquery = (m, b) => {
      if (!this.isOp(m, "(") || !this.isSubquery(m)) return null;
      const close = this.matchParen(m, b) ?? b - 1;
      return [close + 1, this.text(m, close + 1)];
    };
    const call = (m) => this.t[m].kind === "id" && AGGREGATES.has(this.t[m].upper) && this.isOp(m + 1, "(")
      ? this.matchParen(m + 1, this.t.length) : null;
    // Dans un agrégat extérieur : agrégats intérieurs, colonnes et sous-requêtes (qui ne lisent
    // que des colonnes groupées) passent par la table dérivée, calculés pour chaque groupe.
    const inside = (m, b) => {
      if (this.isOp(m, "(") && this.isSubquery(m)) {
        const close = this.matchParen(m, b) ?? b - 1;
        return [close + 1, carry(m, close + 1)];
      }
      const close = call(m);
      if (close !== null) return [close + 1, carry(m, close + 1)];
      if (!["id", "qid"].includes(this.t[m].kind) || this.isOp(m + 1, "(")) return null;
      const skip = this.notColumn(m, b);
      if (skip !== null) return [skip, this.text(m, skip)];
      const next = this.isOp(m + 1, ".") && m + 2 < b && ["id", "qid"].includes(this.t[m + 2].kind) ? m + 3 : m + 1;
      return [next, carry(m, next)];
    };
    const outer = (m, b) => {
      const sub = subquery(m, b);
      if (sub) return sub;
      const close = call(m);
      if (close === null || this.isWord(close + 1, "OVER")) return null;
      return [close + 1, `${this.text(m, m + 2)}${this.replace(m + 2, close, inside)})`];
    };
    const list = this.replace(k + 1, pos.FROM, outer);
    const innerEnd = Math.min(end, ...["ORDER", "OFFSET", "FETCH"].filter((c) => c in pos).map((c) => pos[c]));
    const limitAt = Math.min(end, ...["OFFSET", "FETCH"].filter((c) => c in pos).map((c) => pos[c]));
    // Sans colonne à porter (agrégat imbriqué dans ORDER BY seulement) : une ligne par groupe.
    const columns = carried.map((text, i) => `${text} AS ${g}_${i + 1}`).join(", ") || "1";
    return `SELECT ${list} FROM (SELECT ${columns} ${this.text(pos.FROM, innerEnd)}) ${g}` +
      (limitAt < end ? ` ${this.text(limitAt, end)}` : "") + rest;
  }

  rewriteOne(n) {
    const blocks = this.reading().selects.filter((sel) => "GROUP" in sel.clauses && "FROM" in sel.clauses &&
      this.nestedAggregates(sel));
    for (const sel of blocks) {
      if (blocks.some((b) => sel.k < b.k && b.k < sel.end)) continue;   // du plus imbriqué vers l'extérieur
      const text = this.translateBlock(sel, n);
      return this.src.slice(0, this.t[sel.k].start) + text + this.src.slice(this.t[sel.end - 1].end);
    }
    return null;
  }
}

export function rewriteNestedAggregates(sql) {
  for (let n = 1; n < 50; n++) {
    const rewritten = new Nested(sql).rewriteOne(n);
    if (rewritten === null) break;
    sql = rewritten;
  }
  return sql;
}
