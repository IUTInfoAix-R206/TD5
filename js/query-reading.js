// Lecture d'une requête : ce que la page sait de la structure d'un texte SQL, lu une seule fois
// sur les jetons communs (sql-tokens.js) : instructions, blocs SELECT et leurs
// parents, clause de chaque jeton, sous-requêtes du WITH. Les contrôles stricts, la traduction,
// les en-têtes, les explications d'erreur et la session l'interrogent au lieu de refaire le
// parcours. Elle ne refuse rien et tolère un texte incomplet (parenthèse non fermée).
// Voir GLOSSARY.md (« Lecture d'une requête »). Tests : scripts/test-query-reading.mjs.
import { SqlTokens, KEYWORDS } from "./sql-tokens.js";

const SET_OPS = ["UNION", "INTERSECT", "MINUS", "EXCEPT"];
// Clauses d'une requête SELECT, au premier niveau de ses parenthèses.
// Mots-clés de SQLite (KEYWORDS) qu'Oracle ne réserve pas : il les admet comme alias de colonne
// ou de table et comme nom de WITH (« k AS limit », « k first »).
export const ALIAS_WORDS = new Set(["GLOB", "REGEXP", "MATCH", "ESCAPE", "RECURSIVE", "LIMIT", "OFFSET", "FETCH",
  "FIRST", "NEXT", "ONLY", "OVER", "PARTITION", "WINDOW", "FILTER", "RANGE", "PRECEDING", "FOLLOWING",
  "UNBOUNDED", "KEY", "NULLS", "COLLATE", "RETURNING", "ISNULL", "NOTNULL"]);
// Ce qui suit un tel mot employé comme alias (et jamais une clause FETCH, OFFSET, LIMIT, WINDOW).
const AFTER_ALIAS = ["FROM", "WHERE", "GROUP", "HAVING", "ORDER", "JOIN", "INNER", "LEFT", "RIGHT", "FULL",
  "CROSS", "NATURAL", "ON", "USING", "UNION", "INTERSECT", "MINUS", "EXCEPT", "CONNECT", "START"];
// FETCH FIRST|NEXT ou OFFSET n en m : la clause, pas un alias (FROM t fetch FETCH FIRST 1 ROWS ONLY).
const rowLimit = (rw, m) => (rw.isWord(m, "FETCH") && rw.isWord(m + 1, "FIRST", "NEXT")) ||
  (rw.isWord(m, "OFFSET") && rw.t[m + 1]?.kind === "num");
const SELECT_CLAUSES = ["FROM", "WHERE", "GROUP", "HAVING", "ORDER", "FETCH", "OFFSET", "LIMIT", "WINDOW",
  "CONNECT", "START"];
// Mots qui terminent la condition ON d'une jointure du FROM.
const AFTER_ON = ["JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL", "USING"];
// Mots qui terminent une liste FROM ou une condition de jointure au même niveau.
const OTHER_CLAUSES = ["SELECT", "WHERE", "GROUP", "HAVING", "ORDER", "CONNECT", "START", "UNION",
  "INTERSECT", "MINUS", "EXCEPT", "FETCH", "OFFSET", "SET", "VALUES", "RETURNING"];
// Mots qui terminent la condition d'une jointure du FROM, et avec elle la liste de relations.
const JOIN_END = new Set([...AFTER_ON, ...OTHER_CLAUSES]);

// NTH_VALUE(v, n) FROM FIRST | LAST [IGNORE NULLS] OVER (…) : ce FROM n'est pas une clause.
function nthFrom(rw, m) {
  if (!rw.isWord(m, "FROM") || !rw.isWord(m + 1, "FIRST", "LAST") || !rw.isOp(m - 1, ")") || !rw.isWord(m + 2, "OVER", "IGNORE", "RESPECT")) return false;
  let k = m - 1;
  for (let depth = 0; k >= 0; k--) {
    depth += (rw.isOp(k, ")") ? 1 : 0) - (rw.isOp(k, "(") ? 1 : 0);
    if (depth === 0) break;
  }
  return k > 0 && rw.isWord(k - 1, "NTH_VALUE");
}

// readQuery(sql ou SqlTokens) → lecture :
// - tokens : les jetons ([nature, texte, début, fin]) ;
// - statements : [{ start, end, block }], instructions séparées par « ; » au premier niveau
//   (end exclu, sans le « ; ») ; block : son bloc principal ; statementOf(k) ;
// - match(k) : position de la « ) » qui ferme la « ( » en k, -1 sinon ;
// - blocks : [{ parent, kind, statement, open }], open = « ( » qui ouvre le bloc (début de
//   l'instruction pour « top ») ; kind : top (instruction), cte (corps d'un WITH), derived
//   (table dérivée du FROM), branch (1re branche entre parenthèses d'une opération
//   ensembliste, requête entière entre parenthèses, seul contenu d'une parenthèse, requête
//   d'un CREATE … AS (…)), sub (autre sous-requête) ; un enfant a un numéro plus grand que
//   son parent ; blockOf(k) ;
// - clauseAt(k) : clause du jeton k à son niveau de parenthèses : from (liste de relations,
//   après FROM, JOIN ou une virgule qui suit une condition de jointure), join (condition ON,
//   USING), call (arguments d'une fonction : le FROM d'EXTRACT ou de TRIM n'ouvre pas de
//   clause), other ;
// - ctes : [{ name, columns, body }] (positions : nom, colonnes listées, « ( » du corps) ;
// - afterSetOp(k) : une branche suivante d'une opération ensembliste a commencé dans le bloc de k ;
// - selects : une requête SELECT par mot SELECT, dans l'ordre du texte : { k (le mot SELECT),
//   end (« ) », « ; » ou opération ensembliste qui la termine, ou fin du texte), clauses
//   (mot → position de sa 1re occurrence au premier niveau : FROM WHERE GROUP HAVING ORDER FETCH
//   OFFSET LIMIT WINDOW CONNECT START ; GROUP et ORDER suivis de BY, ORDER aussi de SIBLINGS BY), first (1re clause ou end),
//   connects (positions de tous ses CONNECT BY : Oracle en admet plusieurs et garde le dernier),
//   region(nom, saut = 1) ([début, fin[ d'une clause, null si absente), regionAt(position, saut)
//   (la même pour une clause donnée par sa position), items ([début, fin,
//   alias] des éléments du SELECT, alias en majuscules ou null, hors de [début, fin[),
//   from ([{ start, schema, table, open, after, alias }] : relations du FROM au premier
//   niveau, après FROM, une virgule ou JOIN ; table : position de la dernière partie du nom
//   (c dans a.b.c), schema : celle de la partie qui la précède, null pour un nom simple ;
//   table et schema null pour une table dérivée dont open est la « ( » ; after : position
//   qui suit la relation (dernière partie du nom ou « ) ») ; alias : after si c'est un nom
//   qui n'est pas un mot clé, null sinon), ons ([début, fin[ des conditions ON des
//   jointures) } ; calculées à la première demande ;
// - selectOf(k) : la requête SELECT la plus intérieure qui contient k (mot SELECT exclu), null ;
// - relations : [{ start, schema, table, open, close, alias, at, source, joined }], relations
//   nommées après FROM, JOIN, INTO, UPDATE et DELETE sans FROM en tête d'instruction, à tout
//   niveau, dans l'ordre de ces mots puis des virgules qui les suivent (aussi après la
//   condition ON ou USING d'une jointure) ; lecture tolérante, celle des explications
//   d'erreurs : AS admis devant l'alias, la liste s'arrête au premier élément qui n'est ni un
//   nom ni une parenthèse fermée ; table dérivée : open et close (ses parenthèses), table null ;
//   FROM (a JOIN b …) : les relations de la jointure, pas la parenthèse ;
//   at : position du mot qui ouvre la liste ; source : numéro de l'élément du FROM (entre
//   virgules : les tables d'une jointure ANSI en partagent un) ; joined : membre d'une jointure
//   ANSI ; calculées à la première demande.
export function readQuery(source) {
  const rw = typeof source === "string" ? new SqlTokens(source) : source;
  const t = rw.t;
  const n = t.length;

  const closing = new Array(n).fill(-1);
  for (let m = 0, open = []; m < n; m++) {
    if (rw.isOp(m, "(")) open.push(m);
    else if (rw.isOp(m, ")") && open.length) closing[open.pop()] = m;
  }

  const stmt = new Array(n).fill(0), starts = [0];
  for (let m = 0, depth = 0; m < n; m++) {
    stmt[m] = starts.length - 1;
    if (rw.isOp(m, "(")) depth++;
    else if (rw.isOp(m, ")")) depth = Math.max(0, depth - 1);
    else if (rw.isOp(m, ";") && depth === 0) starts.push(m + 1);
  }

  // WITH nom [(colonnes)] AS ( … ) ; les sous-requêtes suivantes après une virgule.
  const ctes = [], cteBody = new Set();
  for (let m = 1; m < n; m++) {
    if (!(rw.isWord(m - 1, "WITH") || rw.isOp(m - 1, ",")) || !["id", "qid"].includes(t[m].kind)) continue;
    let k = m + 1;
    const columns = [];
    if (rw.isOp(k, "(")) {
      for (k++; k < n && !rw.isOp(k, ")"); k++) if (["id", "qid"].includes(t[k].kind)) columns.push(k);
      k++;
    }
    if (!(rw.isWord(k, "AS") && rw.isOp(k + 1, "("))) continue;
    cteBody.add(k + 1);
    ctes.push({ name: m, columns, body: k + 1 });
  }

  // « ( » de CREATE [OR REPLACE …] TABLE|VIEW nom [(colonnes)] AS ( … ) : la requête entre
  // parenthèses nomme les colonnes créées.
  const asParen = new Set();
  for (const st of starts) {
    if (!rw.isWord(st, "CREATE")) continue;
    let k = st + 1;
    while (rw.isWord(k, "OR", "REPLACE", "FORCE", "NOFORCE", "GLOBAL", "PRIVATE", "TEMPORARY")) k++;
    if (!rw.isWord(k, "TABLE", "VIEW")) continue;
    k += rw.isOp(k + 2, ".") ? 4 : 2;
    if (rw.isOp(k, "(")) { if (closing[k] < 0) continue; k = closing[k] + 1; }
    if (rw.isWord(k, "AS") && rw.isOp(k + 1, "(")) asParen.add(k + 1);
  }

  const setOpBefore = (m) => m > 0 && (rw.isWord(m - 1, ...SET_OPS) ||
    (m > 1 && rw.isWord(m - 1, "ALL") && rw.isWord(m - 2, "UNION")));
  // La « ( » en m ouvre une requête : SELECT ou WITH la suit, après d'autres « ( » qui n'entourent
  // que cette requête ou sa suite (opération ensembliste, tri, limite) ; ((SELECT …) + 1) n'en est pas une.
  const opensQuery = (m) => {
    let j = m;
    while (rw.isOp(j + 1, "(")) j++;
    if (!rw.isWord(j + 1, "SELECT", "WITH")) return false;
    for (; j > m; j--) {
      const c = closing[j];
      if (c >= 0 && c + 1 < n && !rw.isOp(c + 1, ")") && !rw.isWord(c + 1, ...SET_OPS, "ORDER", "FETCH", "OFFSET")) return false;
    }
    return true;
  };
  const blocks = [{ parent: -1, kind: "top", statement: 0, open: 0 }];
  const statements = [{ start: 0, block: 0 }];
  const blockOf = new Array(n).fill(0), clause = new Array(n).fill("other"), afterSet = new Array(n).fill(false);
  const setSeen = [false];
  const frames = [{ clause: "other", block: 0 }];
  const top = () => frames[frames.length - 1];
  const set = (c) => { if (top().clause !== "call") top().clause = c; };
  for (let m = 0; m < n; m++) {
    blockOf[m] = top().block;
    clause[m] = top().clause;
    afterSet[m] = setSeen[top().block];
    if (rw.isOp(m, "(")) {
      if (opensQuery(m)) {
        const close = closing[m];
        const branch = !setOpBefore(m) && (m === 0 || rw.isOp(m - 1, ";") || asParen.has(m) ||
          (close >= 0 && (rw.isWord(close + 1, ...SET_OPS) || (rw.isOp(m - 1, "(") && rw.isOp(close + 1, ")")))));
        const kind = cteBody.has(m) ? "cte" : top().clause === "from" ? "derived" : branch ? "branch" : "sub";
        blocks.push({ parent: top().block, kind, statement: stmt[m], open: m });
        setSeen.push(false);
        frames.push({ clause: "other", block: blocks.length - 1 });
      } else {
        const call = m > 0 && t[m - 1].kind === "id" && !KEYWORDS.has(t[m - 1].upper);
        // FROM ((SELECT …) k JOIN …) : la parenthèse d'une jointure garde la clause from.
        const joined = top().clause === "from" && rw.isOp(m + 1, "(");
        frames.push({ clause: call ? "call" : joined ? "from" : "other", block: top().block });
      }
      continue;
    }
    if (rw.isOp(m, ")")) { if (frames.length > 1) frames.pop(); continue; }
    if (rw.isOp(m, ";") && frames.length === 1) {
      blocks.push({ parent: -1, kind: "top", statement: stmt[m] + 1, open: m + 1 });
      setSeen.push(false);
      statements.push({ start: m + 1, block: blocks.length - 1 });
      frames[0] = { clause: "other", block: blocks.length - 1 };
      continue;
    }
    if (nthFrom(rw, m)) continue;
    if (rw.isWord(m, "FROM", "JOIN")) set("from");
    else if (rw.isWord(m, "ON", "USING")) set("join");
    else if (rw.isOp(m, ",") && top().clause === "join") set("from");
    else if (rw.isWord(m, ...OTHER_CLAUSES)) {
      if (rw.isWord(m, ...SET_OPS)) setSeen[top().block] = true;
      set("other");
    }
  }
  statements.forEach((s, i) => { s.end = i + 1 < statements.length ? statements[i + 1].start - 1 : n; });

  // Requêtes SELECT et relations : lues à la première demande (les explications d'erreurs ne
  // veulent que les relations).
  let selects = null, selectAt = null, relations = null;
  const readSelects = () => {
    if (selects !== null) return;
    selects = [];
    selectAt = new Array(n).fill(null);
    for (let k = 0; k < n; k++) {
      if (!rw.isWord(k, "SELECT")) continue;
      const sel = readSelect(rw, k);
      selects.push(sel);
      for (let m = k + 1; m < sel.end; m++) selectAt[m] = sel;
    }
  };

  return {
    tokens: t,
    statements,
    statementOf: (k) => stmt[k],
    match: (k) => closing[k] ?? -1,
    blocks,
    blockOf: (k) => blockOf[k],
    clauseAt: (k) => clause[k],
    ctes,
    afterSetOp: (k) => afterSet[k],
    get selects() { readSelects(); return selects; },
    selectOf: (k) => { readSelects(); return selectAt[k] ?? null; },
    get relations() { return (relations ??= readRelations(rw, statements, opensQuery)); },
  };
}

// Relations nommées après FROM, JOIN, INTO, UPDATE et DELETE (voir relations ci-dessus) : la
// lecture tolérante des explications d'erreurs, qui suit un texte souvent erroné.
function readRelations(rw, statements, opensQuery) {
  const t = rw.t;
  const word = (k) => rw.word(k);
  const isName = (k) => k < t.length && ["id", "qid"].includes(t[k].kind) && !KEYWORDS.has(t[k].upper);
  const heads = new Set(statements.map((s) => s.start));
  const relations = [];
  const groups = new Map();                                // relation → « ( » des jointures qui l'ouvrent
  const relation = (m) => {
    // FROM (a JOIN b ON …) : la première relation de la jointure ; les autres suivent leur JOIN.
    if (rw.isOp(m, "(") && !opensQuery(m)) {
      const close = rw.matchParen(m, t.length), before = relations.length;
      if (close !== null && relation(m + 1) !== null && relations.length > before) {
        const first = relations[relations.length - 1];
        groups.set(first, [...(groups.get(first) ?? []), m]);
        return close + 1;
      }
      relations.length = before;
    }
    const item = { start: m, schema: null, table: null, open: null, close: null, alias: null };
    if (rw.isOp(m, "(")) {
      const close = rw.matchParen(m, t.length);
      if (close === null) return null;
      Object.assign(item, { open: m, close });
      m = close + 1;
    } else if (isName(m)) {
      item.table = m++;
      if (rw.isOp(m, ".") && isName(m + 1)) { item.schema = item.table; item.table = m + 1; m += 2; }   // schéma.table
    } else {
      return null;
    }
    if (word(m) === "AS") m++;
    if (isName(m)) item.alias = m++;
    relations.push(item);
    return m;
  };
  // Fin de la condition d'une jointure (ON …, USING (…)) commencée en m : la virgule qui ouvre
  // l'élément suivant du FROM, ou null (fin du FROM, autre jointure, clause suivante).
  const afterJoin = (m) => {
    for (let j = m + 1; j < t.length; j++) {
      if (rw.isOp(j, "(")) { const close = rw.matchParen(j, t.length); if (close === null) return null; j = close; continue; }
      if (rw.isOp(j, ",")) return j;
      if (rw.isOp(j, ")") || rw.isOp(j, ";") || JOIN_END.has(word(j))) return null;
    }
    return null;
  };
  let sources = 0;
  for (let k = 0; k < t.length; k++) {
    const w = word(k);
    if (nthFrom(rw, k)) continue;
    if (!["FROM", "JOIN", "INTO", "UPDATE"].includes(w) && !(w === "DELETE" && heads.has(k) && word(k + 1) !== "FROM")) continue;
    // JOIN : même élément du FROM que la relation qui le précède au même niveau.
    const left = w === "JOIN" ? relations.findLast((r) => r.start < k && [r.start, ...(groups.get(r) ?? [])].some((p) => depthBetween(rw, p, k))) : null;
    if (left) left.joined = true;
    for (let m = k + 1, first = true; ; first = false) {
      const before = relations.length;
      m = relation(m);
      if (relations.length > before) {
        const item = relations[relations.length - 1];
        item.at = k;
        item.source = first && left ? left.source : ++sources;
        item.joined = Boolean(first && left);
      }
      if (m !== null && ["ON", "USING"].includes(word(m))) m = afterJoin(m);
      if (m === null || !rw.isOp(m, ",")) break;
      m++;
    }
  }
  return relations;
}

// La position a et la position b sont au même niveau de parenthèses, sans « ) » ni « ; » entre elles.
function depthBetween(rw, a, b) {
  let depth = 0;
  for (let j = a; j < b; j++) {
    if (rw.isOp(j, "(")) depth++;
    else if (rw.isOp(j, ")")) { if (--depth < 0) return false; }
    else if (rw.isOp(j, ";") && depth === 0) return false;
  }
  return depth === 0;
}

// Requête SELECT dont le mot SELECT est en k (voir selects ci-dessus).
function readSelect(rw, k) {
  const t = rw.t;
  const isName = (m) => m >= 0 && m < t.length && (t[m].kind === "id" || t[m].kind === "qid");
  let end = k + 1;
  for (let depth = 0; end < t.length; end++) {
    if (rw.isOp(end, "(")) depth++;
    else if (rw.isOp(end, ")")) {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && (rw.isOp(end, ";") || rw.isWord(end, ...SET_OPS))) break;
  }
  const clauses = {}, connects = [];
  for (let m = k + 1, depth = 0; m < end; m++) {
    if (rw.isOp(m, "(")) depth++;
    else if (rw.isOp(m, ")")) depth--;
    else if (depth === 0 && t[m].kind === "id") {
      const up = t[m].upper;
      const alias = ALIAS_WORDS.has(up) && (rw.isWord(m - 1, "AS") || m + 1 >= end ||
        rw.isOp(m + 1, ",", ")", ";", ".") || rw.isWord(m + 1, ...AFTER_ALIAS) || rowLimit(rw, m + 1));
      if (SELECT_CLAUSES.includes(up) && !nthFrom(rw, m) && !alias && !(up in clauses) && (!["GROUP", "ORDER"].includes(up) || rw.isWord(m + 1, "BY") ||
          (up === "ORDER" && rw.isWord(m + 1, "SIBLINGS") && rw.isWord(m + 2, "BY")))) {
        clauses[up] = m;
      }
      if (up === "CONNECT" && !alias && rw.isWord(m + 1, "BY")) connects.push(m);
    }
  }
  const regionAt = (at, skip = 1) =>
    [at + skip, Math.min(end, ...[...Object.values(clauses), ...connects].filter((p) => p > at))];
  const region = (name, skip = 1) => (name in clauses ? regionAt(clauses[name], skip) : null);
  const first = Object.keys(clauses).length ? Math.min(...Object.values(clauses)) : end;

  // Éléments du SELECT : [début, fin, alias], l'alias (et son AS) hors de [début, fin[.
  let a = k + 1;
  if (rw.isWord(a, "DISTINCT", "UNIQUE", "ALL")) a++;
  const items = rw.splitTop(a, first).map(([s, e]) => {
    let alias = null;
    if (e - s >= 3 && rw.isWord(e - 2, "AS")) {
      alias = t[e - 1].upper; e -= 2;
    } else if (e - s >= 2 && isName(e - 1) && !(t[e - 1].kind === "id" && KEYWORDS.has(t[e - 1].upper) &&
        !ALIAS_WORDS.has(t[e - 1].upper)) &&
        !(t[e - 2].kind === "op" && t[e - 2].text !== ")")) {
      alias = t[e - 1].upper; e -= 1;
    }
    return [s, e, alias];
  });

  // Relations du FROM et conditions ON, au premier niveau.
  const from = [], ons = [];
  const frm = region("FROM");
  if (frm) {
    for (let m = frm[0], depth = 0, on = null; m <= frm[1]; m++) {
      const stop = m === frm[1] || (depth === 0 && (rw.isOp(m, ",") || rw.isWord(m, ...AFTER_ON)));
      if (stop && on !== null) { ons.push([on, m]); on = null; }
      if (m === frm[1]) break;
      if (depth === 0 && rw.isWord(m, "ON")) on = m + 1;
      if (depth === 0 && (m === frm[0] || rw.isOp(m - 1, ",") || rw.isWord(m - 1, "JOIN"))) {
        const item = { start: m, schema: null, table: null, open: null, after: null, alias: null };
        if (isName(m)) {
          item.table = m;                                   // [schéma.]table, ou a.b.c
          while (rw.isOp(item.table + 1, ".") && isName(item.table + 2)) { item.schema = item.table; item.table += 2; }
          item.after = item.table + 1;
        } else if (rw.isOp(m, "(")) {
          item.open = m;
          const close = rw.matchParen(m, frm[1]);
          item.after = close === null ? frm[1] : close + 1;
        }
        const word = item.after !== null && item.after < frm[1] && t[item.after].kind === "id" ? t[item.after].upper : null;
        if (item.after !== null && item.after < frm[1] && isName(item.after) && (!KEYWORDS.has(word) ||
            (ALIAS_WORDS.has(word) && !rowLimit(rw, item.after) && !(word === "LIMIT" && t[item.after + 1]?.kind === "num"))))
          item.alias = item.after;
        if (item.after !== null || item.open !== null) from.push(item);
      }
      depth += (rw.isOp(m, "(") ? 1 : 0) - (rw.isOp(m, ")") ? 1 : 0);
    }
  }
  return { k, end, clauses, connects, first, region, regionAt, items, from, ons };
}

// Jetons d'un texte SQL avec la lecture de sa requête.
export class SqlReader extends SqlTokens {
  // Lecture du texte (query-reading.js), faite une fois : les contrôles et les réécritures
  // ne changent pas les jetons d'une instance.
  reading() {
    return (this.queryReading ??= readQuery(this));
  }

  // Requête SELECT dont le mot SELECT est en k.
  selectAt(k) {
    return this.reading().selects.find((s) => s.k === k);
  }
}
