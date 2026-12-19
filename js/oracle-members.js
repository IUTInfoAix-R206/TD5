// oracle-members.js - requêtes entre parenthèses (membres ensemblistes, EXISTS, INSERT, CREATE … AS).

import { SET_OPS } from "./oracle-checks.js";
import { SqlReader } from "./query-reading.js";

// Oracle accepte un membre entre parenthèses (SELECT a FROM t UNION ALL (SELECT a FROM u),
// (SELECT …) MINUS (SELECT …)), une instruction entière entre parenthèses et une requête
// entre parenthèses superflues là où il en attend une : EXISTS ((SELECT …)), WITH w AS
// ((SELECT …)), INSERT INTO t
// [(colonnes)] (SELECT …), CREATE VIEW v [(colonnes)] AS (SELECT …), de même CREATE TABLE ;
// SQLite les refuse. Passe préalable, avant les quantificateurs et la hiérarchie qui doivent
// voir des membres normaux : les parenthèses sont retirées quand le membre est un SELECT simple ;
// s'il porte un ORDER BY, un FETCH, une opération ensembliste ou un WITH, il devient
// SELECT * FROM (…), ce qui garde son regroupement (t MINUS (u MINUS v)) et sa limite ; un
// membre hiérarchique (CONNECT BY) aussi : sans parenthèses, la traduction en WITH RECURSIVE
// prendrait l'ORDER BY et le FETCH de toute l'opération pour les siens.

class QueryMembers extends SqlReader {
  startsQuery(k) {
    if (this.isWord(k, "SELECT", "WITH")) return true;
    return this.isOp(k, "(") && this.startsQuery(k + 1);
  }

  // Source d'un INSERT INTO t [(colonnes)] ou d'un CREATE VIEW|TABLE v [(colonnes)] AS,
  // en k. Une définition de WITH (w AS (SELECT …)) n'en est pas une.
  isSource(k) {
    const as = k > 0 && this.isWord(k - 1, "AS");
    let p = as ? k - 1 : k;
    if (p > 0 && this.isOp(p - 1, ")")) p = this.openOf(p - 1) ?? 0;
    let n = p - 1;
    if (n < 0 || !["id", "qid"].includes(this.t[n].kind)) return false;
    if (n > 1 && this.isOp(n - 1, ".")) n -= 2;
    if (n < 1) return false;
    return as ? this.isWord(n - 1, "VIEW", "TABLE")
      : this.isWord(n - 1, "INTO") && n > 1 && this.isWord(n - 2, "INSERT");
  }

  // « ( » en k ouvrant un membre : après UNION [ALL], INTERSECT, MINUS, EXCEPT ; avant l'un
  // d'eux en tête d'instruction ou juste après « ( » ; instruction entière ; parenthèses
  // superflues sous EXISTS, dans une définition de WITH, ou autour de la source d'un INSERT
  // ou d'un CREATE … AS. Une
  // sous-requête (IN (SELECT …) UNION …, IN ((SELECT …), 2)) n'en est pas un.
  // Renvoie [a, b, m, simple] : contenu [a, b) sans parenthèses superflues, « ) » en m.
  member(k, j) {
    if (!this.isOp(k, "(") || !this.startsQuery(k + 1)) return null;
    const m = this.matchParen(k, j);
    if (m === null) return null;
    const statement = k === 0 || this.isOp(k - 1, ";");
    const afterSetOp = k > 0 && (this.isWord(k - 1, ...SET_OPS) ||
      (k > 1 && this.isWord(k - 1, "ALL") && this.isWord(k - 2, "UNION")));
    const beforeSetOp = (statement || this.isOp(k - 1, "(")) && this.isWord(m + 1, ...SET_OPS);
    // EXISTS ((SELECT …)) ; WITH w AS ((SELECT …)) : AS ( n'ouvre qu'une définition de WITH,
    // la source d'un CREATE … AS ((…)) étant déjà traitée comme membre.
    const doubled = k > 1 && this.isOp(k - 1, "(") && this.isWord(k - 2, "EXISTS", "AS") &&
      this.isOp(m + 1, ")");
    if (!(statement || afterSetOp || beforeSetOp || doubled || this.isSource(k))) return null;
    let a = k + 1, b = m;
    while (this.isOp(a, "(") && this.matchParen(a, b) === b - 1) { a++; b--; }
    let simple = this.isWord(a, "SELECT"), depth = 0;
    for (let p = a; p < b && simple; p++) {
      if (this.isOp(p, "(")) depth++;
      else if (this.isOp(p, ")")) depth--;
      else if (depth === 0 && (this.isWord(p, ...SET_OPS, "FETCH", "OFFSET", "LIMIT") ||
          (this.isWord(p, "ORDER", "CONNECT") && this.isWord(p + 1, "BY")) ||
          (this.isWord(p, "START") && this.isWord(p + 1, "WITH")))) simple = false;
    }
    return [a, b, m, simple];
  }

  normalize(i, j) {
    let out = "", k = i;
    while (k < j) {
      if (k > i) out += this.gap(k - 1, k);
      const span = this.member(k, j);
      if (span === null) {
        out += this.t[k].text;
        k++;
      } else {
        const [a, b, m, simple] = span;
        const body = this.normalize(a, b);
        out += simple ? body : `SELECT * FROM (${body})`;
        k = m + 1;
      }
    }
    return out;
  }

  run() {
    if (this.t.length === 0) return this.src;
    return this.src.slice(0, this.t[0].start) + this.normalize(0, this.t.length) +
      this.src.slice(this.t[this.t.length - 1].end);
  }
}

export function rewriteQueryMembers(sql) {
  return new QueryMembers(sql).run();
}
