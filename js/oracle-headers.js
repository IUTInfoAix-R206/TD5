// oracle-headers.js - en-têtes des colonnes d'un résultat, tels qu'Oracle les affiche.

import { scalarHeader } from "./oracle-scalar.js";
import { rewriteNestedJoins } from "./oracle-types.js";
import { SqlReader, ALIAS_WORDS } from "./query-reading.js";
import { KEYWORDS, unquoteId } from "./sql-tokens.js";

// SQLite nomme une colonne calculée d'après le texte exécuté, donc traduit (ORA_NVL(a, 0),
// ORA_ADD(a, 1), LEVEL_). Oracle (relevé sous 23ai avec DBMS_SQL.DESCRIBE_COLUMNS2) la
// nomme d'après la requête écrite :
//   - alias : en majuscules, sauf entre guillemets (tel quel) : nom x → X, a "x" → x ;
//   - colonne seule, qualifiée ou non : son nom, en majuscules sauf entre guillemets
//     (t.numPil → NUMPIL, "T".a → A, LEVEL → LEVEL) ;
//   - * ou t.* : les colonnes de la table, en majuscules (identifiants sans guillemets) ;
//   - toute autre expression : son texte, commentaires compris, sans aucun blanc (même
//     dans une chaîne) et en majuscules (même une chaîne ou un identifiant entre
//     guillemets) : nvl(a, 0) → NVL(A,0), 'Abc  d' → 'ABCD', t."low"+1 → T."LOW"+1.
// Seul le premier SELECT d'une union nomme les colonnes. oracleHeaders(sql, names) applique
// ces règles à la dernière instruction de `sql` (texte de l'étudiant) ; `names` (noms donnés
// par SQLite) sert pour les * et, si la requête n'est pas lue avec certitude (nombre de
// colonnes différent), pour tout le résultat, sans l'enveloppe ORA-01427 (scalarHeader).
// Les empreintes (canon.js) ignorent les noms : rien n'y change.

// Mots qui, avant un identifiant final, en font un opérande et non un alias : PRIOR nom.
const PREFIX_WORDS = ["PRIOR", "CONNECT_BY_ROOT"];
const JOIN_WORDS = ["JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS"];

class Headers extends SqlReader {
  constructor(sql, columnsOf) {
    super(sql);
    this.columnsOf = columnsOf;   // nom de table ou de vue → noms de ses colonnes, ou null
    this.ctes = new Map();        // nom (majuscules) → () => en-têtes, ou null
  }

  // Requête qui commence au jeton k (WITH, parenthèses ouvrantes) : position de son SELECT.
  // Les CTE rencontrés sont notés dans this.ctes.
  queryStart(k) {
    if (this.isWord(k, "WITH")) {
      k++;
      if (this.isWord(k, "RECURSIVE")) k++;
      for (;;) {
        if (k >= this.t.length || !["id", "qid"].includes(this.t[k].kind)) return null;
        const name = unquoteId(this.t[k].text);
        let m = k + 1, list = null;
        if (this.isOp(m, "(")) {
          const close = this.matchParen(m, this.t.length);
          if (close === null) return null;
          list = this.splitTop(m + 1, close).map(([x, y]) => (y === x + 1 ? unquoteId(this.t[x].text) : null));
          m = close + 1;
        }
        if (!this.isWord(m, "AS") || !this.isOp(m + 1, "(")) return null;
        const close = this.matchParen(m + 1, this.t.length);
        if (close === null) return null;
        const body = m + 2;
        k = close + 1;
        // SEARCH … SET o, CYCLE … SET c TO v DEFAULT v d'un élément récursif : colonnes o, c ajoutées.
        const recursive = this.t.slice(body, close).some(({ kind, text: x }) => ["id", "qid"].includes(kind) && unquoteId(x) === name);
        while (list && this.isWord(k, "SEARCH", "CYCLE")) {
          let set = k;
          while (set < this.t.length && !this.isWord(set, "SET")) set++;
          if (set + 1 >= this.t.length) return null;
          if (recursive) list = [...list, unquoteId(this.t[set + 1].text)];
          k = this.isWord(k, "CYCLE") ? set + 6 : set + 2;
        }
        this.ctes.set(name, list && !list.includes(null) ? () => list : () => this.query(body));
        if (!this.isOp(k, ",")) break;
        k++;
      }
    }
    while (this.isOp(k, "(")) k++;
    return this.isWord(k, "SELECT") ? k : null;
  }

  query(k) {
    const at = this.queryStart(k);
    return at === null ? null : this.select(at);
  }

  // Éléments du SELECT au jeton k : [[début, fin], …] et position de la fin de la liste.
  items(k) {
    const sel = this.selectAt(k);
    const stop = sel.first;
    let a = k + 1;
    if (this.isWord(a, "DISTINCT", "UNIQUE", "ALL")) a++;
    if (a >= stop) return null;
    const items = this.splitTop(a, stop);
    if (items.some(([s, e]) => s >= e)) return null;
    return { items, from: sel.region("FROM") };
  }

  isStar([s, e]) {
    return this.isOp(e - 1, "*") && (e - s === 1 || this.isOp(e - 2, "."));
  }

  // Sources du FROM : [{ names: [nom, alias…], headers: () => en-têtes | null }], ou null si
  // la liste n'est pas lue avec certitude (NATURAL, USING : colonnes fusionnées).
  sources([a, b]) {
    const out = [];
    let m = a;
    while (m < b) {
      while (m < b && (this.isOp(m, ",") || this.isWord(m, ...JOIN_WORDS))) m++;
      if (m >= b) break;
      if (this.isWord(m, "NATURAL", "USING", "LATERAL")) return null;
      let headers, names = [];
      if (this.isOp(m, "(")) {
        const close = this.matchParen(m, b);
        if (close === null) return null;
        const inner = m + 1;
        headers = () => this.query(inner);
        m = close + 1;
      } else if (["id", "qid"].includes(this.t[m].kind)) {
        while (this.isOp(m + 1, ".") && ["id", "qid"].includes(this.t[m + 2]?.kind)) m += 2;
        const name = unquoteId(this.t[m].text);
        names.push(name);
        const cte = this.ctes.get(name);
        headers = cte ?? (() => this.columnsOf?.(name) ?? null);
        m++;
      } else {
        return null;
      }
      if (this.isWord(m, "AS")) m++;
      if (m < b && ["id", "qid"].includes(this.t[m].kind) && !this.isWord(m, "ON", ...JOIN_WORDS, "NATURAL", "USING")) {
        names.push(unquoteId(this.t[m].text));
        m++;
      }
      out.push({ names, headers });
      // Condition de jointure : jusqu'à la source suivante.
      if (this.isWord(m, "USING", "NATURAL")) return null;
      if (this.isWord(m, "ON")) {
        let depth = 0;
        for (m++; m < b; m++) {
          if (this.isOp(m, "(")) depth++;
          else if (this.isOp(m, ")")) depth--;
          else if (depth === 0 && (this.isOp(m, ",") || this.isWord(m, ...JOIN_WORDS, "NATURAL"))) break;
        }
      } else if (m < b && !this.isOp(m, ",") && !this.isWord(m, ...JOIN_WORDS, "NATURAL")) {
        return null;
      }
    }
    return out;
  }

  // Colonnes de * pour le FROM [a, b[, dans l'ordre d'Oracle : { cols: [{ name, expr, source,
  // merged }], fused, aliases }, ou null si une relation n'est pas lue avec certitude. Chaque
  // jointure donne d'abord ses colonnes fusionnées (ordre de USING, ou de la gauche pour NATURAL),
  // puis le reste de la gauche, puis le reste de la droite ; fused : une jointure USING ou NATURAL
  // a été lue. expr : expression qui rend la colonne ; source : relation (alias, sinon nom) dont
  // elle a le type, la droite pour une colonne fusionnée, la gauche après LEFT JOIN ;
  // full : l'autre relation d'une colonne fusionnée par FULL JOIN. aliases :
  // [[« ) » d'une table dérivée sans alias, alias interne qu'elle doit recevoir]].
  joinColumns([a, b]) {
    const isName = (m) => m < b && ["id", "qid"].includes(this.t[m].kind) &&
      !this.isWord(m, "ON", "USING", "NATURAL", "LATERAL", "AS", ...JOIN_WORDS);
    let fused = false;
    const aliases = [];
    // Relation, table dérivée ou jointure entre parenthèses en m : { cols, next }.
    const operand = (m) => {
      let names, qualifier = null, next;
      if (this.isOp(m, "(")) {
        const close = this.matchParen(m, b);
        if (close === null) return null;
        next = close + 1;
        if (!this.isWord(m + 1, "SELECT", "WITH")) {
          const group = this.joinColumns([m + 1, close]);
          if (!group || isName(next)) return null;
          fused ||= group.fused;
          aliases.push(...group.aliases);
          return { cols: group.cols, next };
        }
        names = this.query(m + 1);
      } else if (isName(m)) {
        while (this.isOp(m + 1, ".") && isName(m + 2)) m += 2;
        const name = unquoteId(this.t[m].text);
        const cte = this.ctes.get(name);
        names = cte ? cte() : this.columnsOf?.(name) ?? null;
        qualifier = this.t[m].text;
        next = m + 1;
      } else return null;
      if (isName(next)) qualifier = this.t[next++].text;
      else if (qualifier === null) aliases.push([next - 1, qualifier = `"ora_d${m}"`]);
      if (!names || new Set(names).size !== names.length || names.some((n) => n.includes('"'))) return null;
      const cols = names.map((name) => ({
        name, expr: `${qualifier}."${name}"`, source: unquoteId(qualifier), merged: false,
      }));
      return { cols, next };
    };
    const out = [];
    let m = a;
    while (m < b) {
      const first = operand(m);
      if (!first) return null;
      let left = first.cols;
      m = first.next;
      while (m < b && !this.isOp(m, ",")) {
        const from = m;
        while (m < b && this.isWord(m, "NATURAL", ...JOIN_WORDS)) m++;
        if (m === from || !this.isWord(m - 1, "JOIN")) return null;
        // Mots de cette jointure, pas ceux d'une jointure entre parenthèses de son opérande.
        const words = this.t.slice(from, m).map(({ upper }) => upper);
        const has = (w) => words.includes(w);
        const right = operand(m);
        if (!right) return null;
        m = right.next;
        const count = (cols, name) => cols.filter((c) => c.name === name).length;
        let common = [];
        if (has("NATURAL")) {
          fused = true;
          common = [...new Set(left.map((c) => c.name))].filter((n) => count(right.cols, n));
        } else if (this.isWord(m, "USING")) {
          const close = this.isOp(m + 1, "(") ? this.matchParen(m + 1, b) : null;
          if (close === null) return null;
          fused = true;
          common = this.splitTop(m + 2, close).map(([x, y]) => (y === x + 1 ? unquoteId(this.t[x].text) : null));
          m = close + 1;
        } else if (this.isWord(m, "ON")) {
          let depth = 0;
          for (m++; m < b; m++) {
            if (this.isOp(m, "(")) depth++;
            else if (this.isOp(m, ")")) depth--;
            else if (depth === 0 && (this.isOp(m, ",") || this.isWord(m, "NATURAL", ...JOIN_WORDS))) break;
          }
        } else if (!has("CROSS")) return null;
        // Colonne commune absente ou en double : Oracle refuse ou SQLite joint autrement.
        if (common.some((n) => count(left, n) !== 1 || count(right.cols, n) !== 1)) return null;
        const merged = common.map((name) => {
          const l = left.find((c) => c.name === name), r = right.cols.find((c) => c.name === name);
          const expr = has("FULL") ? `COALESCE(${l.expr}, ${r.expr})` : has("RIGHT") ? r.expr : l.expr;
          // Déjà fusionnée par FULL JOIN : elle reste calculée dans les jointures suivantes.
          const from = has("LEFT") ? l : r;
          return { name, expr, source: from.source, merged: true, full: has("FULL") ? l.source : from.full ?? null };
        });
        const rest = (cols) => cols.filter((c) => !common.includes(c.name));
        left = [...merged, ...rest(left), ...rest(right.cols)];
      }
      out.push(...left);
      if (m < b) { m++; if (m >= b) return null; }
    }
    return { cols: out, fused, aliases };
  }

  // * d'un SELECT dont le FROM a une jointure USING ou NATURAL, écrit colonne par colonne dans
  // l'ordre d'Oracle (SQLite laisse la colonne fusionnée à sa place dans la table de gauche).
  // Requête hiérarchique (CONNECT BY) : * et alias.* aussi, car sa traduction recopie une vue,
  // une requête WITH ou une table dérivée avec une colonne de plus ([ora-rid], Hierarchy).
  // Une liste qui n'est pas sûre reste *.
  expandStars() {
    for (const cte of this.reading().ctes) {
      if (this.isWord(cte.name - 1, "WITH")) this.queryStart(cte.name - 1);
    }
    const edits = [];
    for (const { k } of this.reading().selects) {
      const list = this.items(k);
      if (!list?.from) continue;
      const sel = this.selectAt(k);
      const hierarchical = "CONNECT" in sel.clauses && this.isWord(sel.clauses.CONNECT + 1, "BY");
      const stars = list.items.filter(([s, e]) => e - s === 1 && this.isOp(s, "*"));
      const qualified = !hierarchical ? [] : list.items.filter(([s, e]) => e - s === 3 && this.isOp(e - 1, "*") &&
        this.isOp(e - 2, ".") && ["id", "qid"].includes(this.t[s].kind));
      if (!stars.length && !qualified.length) continue;
      const found = this.joinColumns(list.from);
      if (!found || (!found.fused && !hierarchical)) continue;
      for (const [s, e] of qualified) {
        const name = unquoteId(this.t[s].text);
        const cols = found.cols.filter((c) => !c.merged && c.source.toUpperCase() === name.toUpperCase());
        if (cols.length) edits.push([this.t[s].start, this.t[e - 1].end, cols.map((c) => c.expr).join(", ")]);
      }
      if (!stars.length) {
        for (const [close, alias] of found.aliases) edits.push([this.t[close].end, this.t[close].end, ` ${alias}`]);
        continue;
      }
      const single = (c) => found.cols.filter((x) => x.name.toUpperCase() === c.name.toUpperCase()).length === 1;
      // Fusionnée et seule de son nom : SQLite la lit sans qualificatif, comme Oracle.
      const text = found.cols.map((c) => (c.merged ? `${single(c) ? `"${c.name}"` : c.expr} AS "${c.name}"` : c.expr)).join(", ");
      for (const [s] of stars) edits.push([this.t[s].start, this.t[s].end, text]);
      for (const [close, alias] of found.aliases) edits.push([this.t[close].end, this.t[close].end, ` ${alias}`]);
    }
    let out = "", at = 0;
    for (const [from, to, text] of edits.sort((x, y) => x[0] - y[0])) {
      out += this.src.slice(at, from) + text;
      at = to;
    }
    return out + this.src.slice(at);
  }

  // En-têtes du SELECT au jeton k, * développés d'après le FROM ; null si une source est inconnue.
  select(k) {
    const list = this.items(k);
    if (!list) return null;
    let sources;
    const out = [];
    for (const item of list.items) {
      if (!this.isStar(item)) { out.push(this.header(...item)); continue; }
      if (item[1] - item[0] === 1 && list.from) {
        const joined = this.joinColumns(list.from);
        if (joined?.fused) { out.push(...joined.cols.map((c) => c.name)); continue; }
      }
      sources ??= list.from ? this.sources(list.from) : null;
      if (!sources) return null;
      let picked = sources;
      if (item[1] - item[0] > 1) {
        const qual = unquoteId(this.t[item[1] - 3].text);
        picked = sources.filter((src) => src.names.includes(qual));
        if (picked.length !== 1) return null;
      }
      for (const src of picked) {
        const h = src.headers();
        if (!h) return null;
        out.push(...h);
      }
    }
    return out;
  }

  header(s, e) {
    const t = this.t;
    // Alias : « AS x », ou identifiant final juste après la fin d'une expression (« ) »,
    // nombre, chaîne, identifiant, END), jamais après un opérateur ou un mot comme IS,
    // AND, COLLATE, PRIOR (a IS NULL, a BETWEEN 1 AND b, PRIOR nom : expressions).
    if (e - s >= 3 && this.isWord(e - 2, "AS") && ["id", "qid"].includes(t[e - 1].kind)) return unquoteId(t[e - 1].text);
    const last = t[e - 1], prev = e - s >= 2 ? t[e - 2] : null;
    if (prev && (last.kind === "qid" || (last.kind === "id" && (!KEYWORDS.has(last.upper) || ALIAS_WORDS.has(last.upper)) &&
        !["NULL", "TRUE", "FALSE"].includes(last.upper))) &&
        ((prev.kind === "op" && prev.text === ")") || ["num", "str", "qid"].includes(prev.kind) ||
         (prev.kind === "id" && (prev.upper === "END" || (!KEYWORDS.has(prev.upper) && !PREFIX_WORDS.includes(prev.upper)))))) {
      return unquoteId(last.text);
    }
    // Colonne seule, éventuellement qualifiée : a, t.a, "T"."a".
    let plain = (e - s) % 2 === 1;
    for (let m = s; m < e; m++) {
      if ((m - s) % 2 === 0 ? !["id", "qid"].includes(t[m].kind) : !this.isOp(m, ".")) plain = false;
    }
    if (plain) return unquoteId(t[e - 1].text);
    return this.src.slice(t[s].start, t[e - 1].end).replace(/\s+/g, "").toUpperCase();
  }

  headers(names) {
    // Dernière instruction non vide.
    let start = 0;
    for (let m = 0; m < this.t.length - 1; m++) if (this.isOp(m, ";") && !this.isOp(m + 1, ";")) start = m + 1;
    const k = this.queryStart(start);
    if (k === null) return null;
    const full = this.select(k);
    if (full && full.length === names.length) return full;
    // Sources inconnues : avant le premier * même position, après le dernier même
    // position depuis la fin ; entre les deux, noms de SQLite.
    const { items } = this.items(k) ?? {};
    if (!items) return null;
    const first = items.findIndex((it) => this.isStar(it));
    const last = items.length - 1 - [...items].reverse().findIndex((it) => this.isStar(it));
    // Un * donne au moins une colonne.
    if (first < 0 ? items.length !== names.length : items.length > names.length) return null;
    const out = names.map((n) => scalarHeader(n).toUpperCase());
    const head = first < 0 ? items.length : first;
    for (let i = 0; i < head; i++) out[i] = this.header(...items[i]);
    if (first >= 0) {
      for (let i = last + 1; i < items.length; i++) out[names.length - (items.length - i)] = this.header(...items[i]);
    }
    return out;
  }
}

// columnsOf(nom) : en-têtes des colonnes d'une table ou d'une vue de la base, pour développer
// les * ; null si inconnue. sqliteColumns(db) les tire de SQLite.
export function oracleHeaders(sql, names, columnsOf = null) {
  try {
    return new Headers(sql, columnsOf).headers(names) ?? names.map(scalarHeader);
  } catch {
    return names.map(scalarHeader);
  }
}

// Colonnes de * (Headers.joinColumns : [{ name, source, merged, full }]) de la requête sql quand son FROM
// a une jointure USING ou NATURAL ; null sinon, ou si elles ne sont pas sûres.
export function joinStarColumns(sql, columnsOf) {
  if (!/\b(USING|NATURAL)\b/i.test(sql)) return null;
  try {
    const headers = new Headers(rewriteNestedJoins(sql), columnsOf);
    const k = headers.queryStart(0);
    const from = k === null ? null : headers.selectAt(k).region("FROM");
    const found = from && headers.joinColumns(from);
    return found?.fused ? found.cols : null;
  } catch {
    return null;
  }
}

// SELECT * sur une jointure USING ou NATURAL, à appliquer avant translateOracle : voir
// Headers.expandStars ; columnsOf comme pour oracleHeaders.
export function expandJoinStars(sql, columnsOf) {
  if (!/\b(USING|NATURAL|CONNECT)\b/i.test(sql) || !sql.includes("*")) return sql;
  try {
    return new Headers(rewriteNestedJoins(sql), columnsOf).expandStars();
  } catch {
    return sql;
  }
}

// En-têtes des colonnes d'une table ou d'une vue SQLite, d'après son texte de création :
//   - table : en majuscules, sauf une colonne déclarée entre guillemets (crochets une fois
//     traduite) ;
//   - vue : liste de colonnes CREATE VIEW v (a, "b") (comme une table), sinon en-têtes de
//     sa requête.
// quoted = false (session : elle écrit tout nom entre crochets, vues comprises, et ses
// identifiants sont insensibles à la casse) : toujours en majuscules.
export function sqliteColumns(db, { quoted = true } = {}) {
  if (!quoted) {
    const exact = sqliteColumns(db);
    return (name) => exact(name)?.map((n) => n.toUpperCase()) ?? null;
  }
  const columnsOf = (name, depth = 0) => {
    const found = db.exec("SELECT type, sql FROM sqlite_master WHERE name = ? COLLATE NOCASE " +
      "UNION ALL SELECT type, sql FROM sqlite_temp_master WHERE name = ? COLLATE NOCASE", [name, name]);
    if (!found.length) return null;
    const [type, text] = found[0].values[0];
    const info = db.exec("SELECT name FROM pragma_table_info(?)", [name]);
    const names = info.length ? info[0].values.map((r) => String(r[0])) : [];
    if (!names.length) return null;
    const upper = names.map((n) => n.toUpperCase());
    if (!text) return upper;
    const r = new Headers(text, depth < 8 ? (n) => columnsOf(n, depth + 1) : null);
    if (type === "view") {
      // CREATE VIEW v [(colonnes)] AS requête
      let k = 0;
      while (k < r.t.length && !r.isWord(k, "AS") && !r.isOp(k, "(")) k++;
      if (r.isOp(k, "(")) {
        const close = r.matchParen(k, r.t.length);
        const list = close === null ? [] : r.splitTop(k + 1, close).map(([x, y]) => (y === x + 1 ? unquoteId(r.t[x].text) : null));
        return list.length === names.length && !list.includes(null) ? list : upper;
      }
      const heads = r.isWord(k, "AS") ? r.query(k + 1) : null;
      return heads && heads.length === names.length ? heads : upper;
    }
    // Colonnes déclarées entre guillemets : premier jeton de chaque élément de la liste
    // (pas une contrainte, ni un nom cité dans CHECK ou REFERENCES).
    const open = r.t.findIndex((_, k) => r.isOp(k, "("));
    const close = open < 0 ? null : r.matchParen(open, r.t.length);
    const kept = new Set(close === null ? [] : r.splitTop(open + 1, close)
      .filter(([x, y]) => y > x && r.t[x].kind === "qid")
      .map(([x]) => unquoteId(r.t[x].text)));
    return names.map((n, i) => (kept.has(n) ? n : upper[i]));
  };
  return (name) => columnsOf(name);
}
