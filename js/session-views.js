// session-views.js - lecture du SELECT d'une vue, comme Oracle : d'où vient chaque colonne, quelles tables
// gardent leur clé, et donc ce qu'un INSERT, un UPDATE ou un DELETE peut modifier à travers elle.

import { AGGREGATES, RESERVED } from "./oracle-functions.js";
import { joinStarColumns } from "./oracle-headers.js";
import { find, quote, unquote } from "./session-names.js";
import { Parser, bareQuery } from "./session-parser.js";

export class ViewReader {
  constructor(catalog) {
    this.catalog = catalog;
  }

  // Tables du côté complété de NULL d'une jointure externe du premier bloc (LEFT, RIGHT, FULL) :
  // Oracle déclare nullables les colonnes qui en viennent (USER_TAB_COLUMNS d'une vue).
  outerTables(text) {
    const p = new Parser(text);
    const out = new Set();
    if (!p.isWord(0, "SELECT")) return out;
    const sel = p.selectAt(0);
    if (!sel) return out;
    const keys = sel.from.map((item) => {
      if (item.table === null || item.table === undefined) return null;
      return find(this.catalog.tables, unquote(p.t[item.table].text))?.key ?? null;
    });
    for (let i = 1; i < sel.from.length; i++) {
      for (let m = sel.from[i - 1].after; m < sel.from[i].start; m++) {
        // LEFT, RIGHT ou FULL suivi de OUTER ou JOIN (pas la fonction LEFT( d'une condition).
        if (!p.isWord(m + 1, "OUTER", "JOIN")) continue;
        if (p.isWord(m, "LEFT", "FULL")) out.add(keys[i]);
        if (p.isWord(m, "RIGHT", "FULL")) for (let j = 0; j < i; j++) out.add(keys[j]);
      }
    }
    out.delete(null);
    return out;
  }

  // Vue de requête text, lue à chaque LMD (les clés ont pu changer) : { tables (feuilles : tables de
  // base que la vue lit, à travers les vues et les sous-requêtes que leur relation laisse voir),
  // preserved (rangs préservés par la clé : de cette table, on atteint toutes les autres par
  // l'égalité de toutes les colonnes d'une de leurs clés, et elle n'est pas du côté complété de NULL
  // d'une jointure externe), nullable (rangs de ce côté), full (rangs des feuilles d'un FULL JOIN),
  // apart (rang → vue de plusieurs tables ? : relation de ce côté qui n'est pas
  // une table, qu'Oracle ne tient pas pour jointe sur sa clé), selecting (preserved d'un INSERT … SELECT), edges
  // (égalités [rang, colonne, rang, colonne] des jointures), origins ([rang, colonne de base, son
  // nom] de chaque colonne, colonne null pour une feuille opaque ; null pour une expression), grouped (GROUP
  // BY : INSERT seul), sealed (lit une seule relation, elle-même regroupée), groupKeys (rangs des
  // colonnes de la vue qui en sont les clés de regroupement), ordered, distinct (DISTINCT sur une vue : INSERT seul), flat (ses relations sont des
  // tables, ou des vues d'une table), rows (la requête, suivie du rowid de chaque feuille) }.
  // types ({ col, notNull } de chaque colonne qui en reprend une autre, null pour une expression).
  // { closed, offset, types } : requête dont Oracle ne modifie rien (agrégat, fenêtre, DISTINCT, opération
  // ensembliste, FETCH, CONNECT BY ; offset : OFFSET sans FETCH). null si la forme n'est pas lue.
  // keys : colonnes de la vue, pour * avec USING ou NATURAL ; ctes : requêtes WITH visibles.
  readView(text, keys = null, ctes = new Map()) {
    const p = new Parser(bareQuery(text));
    const main = p.isWord(0, "WITH") ? this.withQueries(p, ctes = new Map(ctes)) : 0;
    if (main === null || !p.isWord(main, "SELECT")) return null;
    const sel = p.selectAt(main);
    if (!sel || !sel.from.length) return null;
    const union = this.setOperation(p.sub(main, p.t.length));
    const grouped = sel.clauses.GROUP !== undefined;
    let closed = union || this.aggregated(p, sel, grouped) || ["FETCH", "OFFSET", "CONNECT", "START"].some((c) => sel.clauses[c] !== undefined);
    const offset = !union && sel.clauses.OFFSET !== undefined && sel.clauses.FETCH === undefined;
    const distinct = p.isWord(main + 1, "DISTINCT", "UNIQUE") && !this.distinctKept(p, sel, ctes);
    const key = (m) => unquote(p.t[m].text).toUpperCase();
    const column = (o, col) => o.cols.find((c) => c.key === col);
    const has = (o, col) => column(o, col) !== undefined;
    const unread = () => (closed ? { closed, offset, types: null } : null);
    const relations = [], tables = [], nullable = new Set(), apart = new Map(), edges = [];
    const merged = new Map();                      // colonne de USING ou NATURAL → rang de sa table
    const sides = new Set();                       // rangs des feuilles d'un FULL JOIN
    const computed = new Set();                    // colonnes communes d'un FULL JOIN
    const link = (i, a, j, b) => {                 // relation i, colonne a = relation j, colonne b
      const [x, y] = [column(relations[i], a), column(relations[j], b)];
      if (x && y && x.leaf !== null && y.leaf !== null) edges.push([x.leaf, x.base, y.leaf, y.base]);
    };
    for (const [i, item] of sel.from.entries()) {
      const relation = this.viewRelation(p, item, i, ctes);
      if (!relation) return unread();
      relation.at = tables.length;                 // rang de sa première feuille
      for (const c of relation.cols) if (c.leaf !== null) c.leaf += relation.at;
      edges.push(...relation.edges.map(([a, x, b, y]) => [a + relation.at, x, b + relation.at, y]));
      for (const j of relation.nullable) nullable.add(j + relation.at);
      for (const j of relation.full) sides.add(j + relation.at);
      for (const [j, whole] of relation.apart) apart.set(j + relation.at, whole);
      tables.push(...relation.leaves);
      relations.push(relation);
      if (i === 0) continue;
      let natural = false, left = false, right = false, full = false;
      for (let m = sel.from[i - 1].after; m < item.start; m++) {
        if (p.isWord(m, "NATURAL")) natural = true;
        // LEFT ou RIGHT suivi de OUTER ou JOIN (pas la fonction LEFT( d'une condition).
        if (p.isWord(m + 1, "OUTER", "JOIN")) {
          if (p.isWord(m, "LEFT")) left = true;
          if (p.isWord(m, "RIGHT")) right = true;
          if (p.isWord(m, "FULL")) full = true;
        }
      }
      // Côté complété de NULL : une vue de plusieurs tables y reste entière, et une relation qui
      // n'est pas une table n'y compte pas comme jointe sur sa clé (sauf regroupée).
      const pad = (o) => o.leaves.forEach((leaf, n) => {
        nullable.add(o.at + n);
        if (o.leaves.length > 1 || (!o.plain && !leaf.keys)) apart.set(o.at + n, o.leaves.length > 1);
      });
      if (full) {
        for (const o of relations) o.leaves.forEach((_, n) => sides.add(o.at + n));
        relations.forEach(pad);
      }
      for (const o of relations) if (full || (o === relation ? left : right)) o.padded = true;
      if (left) pad(relation);
      if (right) relations.slice(0, i).forEach(pad);
      const using = [item.after, item.after + 1].find((m) => p.isWord(m, "USING"));
      let shared = [];
      if (using !== undefined) {
        const close = p.matchParen(using + 1, p.t.length);
        if (close === null) return null;
        shared = p.splitTop(using + 2, close).map(([a]) => key(a));
      } else if (natural) {
        shared = relation.cols.map((c) => c.key).filter((c) => relations.slice(0, i).some((o) => has(o, c)));
      }
      for (const col of shared) {
        // Oracle attribue la colonne commune à la dernière table, à celle de gauche après LEFT.
        const before = merged.get(col) ?? relations.findIndex((o) => has(o, col));
        for (let j = 0; j < i; j++) link(j, col, i, col);
        merged.set(col, left ? before : i);
        if (full) computed.add(col);               // ni d'une table ni de l'autre : calculée
      }
    }
    const ref = (a, b) => {
      if (b - a === 3 && p.isOp(a + 1, ".")) {
        const i = relations.findIndex((o) => o.name === key(a));
        return i >= 0 && has(relations[i], key(a + 2)) ? [i, key(a + 2)] : null;
      }
      if (b - a !== 1 || !["id", "qid"].includes(p.t[a].kind)) return null;
      const col = key(a);
      if (merged.has(col)) return [merged.get(col), col, true];
      const owners = relations.flatMap((o, i) => (has(o, col) ? [i] : []));
      return owners.length === 1 ? [owners[0], col] : null;
    };
    // Colonnes de chaque table égalées à une colonne d'une autre table (ON et WHERE, conjonctions).
    const regions = [...sel.ons, sel.region("WHERE")].filter(Boolean);
    // Parenthèses qui englobent toute une condition ou tout un conjoint : ON (a = b).
    const bare = (a, b) => {
      while (b - a > 2 && p.isOp(a, "(") && p.matchParen(a, b) === b - 1) { a++; b--; }
      return [a, b];
    };
    for (let [a, b] of regions) {
      [a, b] = bare(a, b);
      const parts = [];
      let depth = 0, from = a, or = false, between = false;
      for (let m = a; m < b; m++) {
        if (p.isOp(m, "(")) depth++;
        else if (p.isOp(m, ")")) depth--;
        else if (depth > 0) continue;
        else if (p.isWord(m, "OR")) or = true;
        else if (p.isWord(m, "BETWEEN")) between = true;
        else if (p.isWord(m, "AND") && between) between = false;
        else if (p.isWord(m, "AND")) {
          parts.push([from, m]);
          from = m + 1;
        }
      }
      if (or) continue;
      parts.push([from, b]);
      for (let [s, e] of parts) {
        [s, e] = bare(s, e);
        const eq = p.t.slice(s, e).findIndex((t, j) => p.isOp(s + j, "="));
        if (eq < 0) continue;
        const left = ref(s, s + eq), right = ref(s + eq + 1, e);
        if (!left || !right || left[0] === right[0]) continue;
        link(left[0], left[1], right[0], right[1]);
      }
    }
    const origins = [], items = [], read = [], types = [];   // items : la liste du SELECT, * développé
    const add = (found, text) => {
      const virtual = !found || (found[2] && computed.has(found[1]));
      const col = virtual ? null : column(relations[found[0]], found[1]);
      origins.push(!col || col.leaf === null ? null : [col.leaf, col.col, col.base]);
      read.push(found);
      types.push(!virtual && col.info ? { ...col.info, notNull: col.info.notNull && !relations[found[0]].padded && !union } : null);
      items.push(text);
    };
    for (const [a, b] of sel.items) {
      if (p.isOp(b - 1, "*") && (b - a === 1 || p.isOp(b - 2, "."))) {
        if (merged.size) {
          if (!keys || b - a !== 1 || sel.items.length > 1) return unread();
          // Colonnes de *, dans l'ordre d'Oracle ; null si deux portent le même nom.
          const names = joinStarColumns(p.src, this.catalog.catalogColumns())?.map((c) => c.name.toUpperCase());
          if (!names || names.length !== keys.length || new Set(names).size < names.length) return unread();
          for (const k of names) {
            const owner = merged.get(k) ?? relations.findIndex((o) => has(o, k));
            if (owner < 0) return unread();
            add([owner, k, merged.has(k)], quote(k));
          }
          continue;
        }
        relations.forEach((o, i) => {
          if (b - a === 1 || o.name === key(a)) for (const c of o.cols) add([i, c.key], `${o.text}.${quote(c.key)}`);
        });
        continue;
      }
      add(ref(a, b), p.text(a, b));
    }
    let distinctKeys = null;
    if (distinct) {
      // DISTINCT qui garde la clé primaire de sa table : INSERT accepté. UPDATE et DELETE : sur la
      // table, une sous-requête ou un WITH, si leur WHERE nomme toute la clé (distinctKeys : rangs
      // de ses colonnes) ; sur une vue nommée ou une jointure, jamais (distinctKeys vide). Relevé
      // sous Oracle 23ai.
      const [item] = sel.from;
      const written = item.table !== null && (item.open === null || item.open === undefined) ? unquote(p.t[item.table].text) : null;
      const named = written !== null && !ctes.has(written.toUpperCase()) && find(this.catalog.views, written);
      const pk = tables.length === 1 && tables[0].table?.cons.find((c) => c.type === "P");
      const at = pk ? pk.cols.map((k) => origins.findIndex((o) => o?.[1]?.key === k)) : null;
      if (!at || at.includes(-1)) closed = true;
      else distinctKeys = !named && relations.length === 1 ? at : [];
    }
    if (closed) return { closed, offset, types: union ? this.unionTypes(p, main, keys, ctes) ?? types : types };
    const preserved = this.preservedBy(tables, edges, nullable, apart);
    const selecting = this.preservedBy(tables, edges, nullable, new Map([...apart].filter(([, whole]) => whole)));
    const [only] = relations;
    const sealed = relations.length === 1 && (only.grouped || only.sealed);
    // Clés de regroupement : celles du GROUP BY, ou de la relation regroupée lue seule.
    let groupKeys = null;
    const same = (x, y) => x && y && x[0] === y[0] && x[1] === y[1];
    const ranks = (found) => {
      const at = found.map((x) => read.findIndex((y) => same(x, y)));
      return at.length && !at.includes(-1) ? at : null;
    };
    if (grouped) {
      const [from, to] = sel.region("GROUP", 2);
      groupKeys = ranks(p.splitTop(from, to).map(([a, b]) => ref(a, b)));
    } else if (sealed && only.groupKeys) groupKeys = ranks(only.groupKeys.map((k) => [0, k]));
    // FROM, chaque vue ou sous-requête remplacée par sa requête suivie des rowid de ses tables.
    let from = "", at = sel.clauses.FROM;
    for (const [i, item] of sel.from.entries()) {
      const { source, text, plain } = relations[i];
      if (!source && (plain || item.open === null || item.alias !== null)) continue;
      from += `${p.text(at, item.start)} ${source ? `(${source})` : p.text(item.start, item.after)} ${text} `;
      at = item.alias !== null ? item.alias + 1 : item.after;
    }
    from += p.text(at, p.t.length);
    const rows = `${p.text(0, main)} SELECT ${[...items, ...relations.flatMap((o) => o.rowids)].join(", ")} ${from}`;
    return { tables, preserved: sealed ? only.preserved : preserved, selecting: sealed ? only.preserved : selecting, nullable, full: sides, apart, edges, origins, types,
      grouped, sealed, groupKeys, ordered: sel.clauses.ORDER !== undefined,
      distinct, distinctKeys, flat: main === 0 && !distinct && relations.every((o) => o.plain || (o.leaves.length === 1 && o.leaves[0].table)), rows };
  }

  // Types des colonnes d'une opération ensembliste, relevés sous Oracle : un nombre ne garde que la
  // précision commune à toutes les branches, un TIMESTAMP la plus grande, un texte prend la plus grande taille (CHAR si toutes
  // ont le même). null si une branche n'est pas lue.
  unionTypes(p, main, keys, ctes) {
    const cuts = [main];
    for (let m = main, depth = 0; m < p.t.length; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      else if (depth === 0 && p.isWord(m, "UNION", "INTERSECT", "MINUS", "EXCEPT")) cuts.push(p.isWord(m + 1, "ALL") ? m + 2 : m + 1);
    }
    const ends = cuts.slice(1).map((m) => (p.isWord(m - 1, "ALL") ? m - 2 : m - 1));
    const branches = cuts.map((a, i) => this.readView(p.text(a, ends[i] ?? p.t.length), keys, ctes)?.types);
    if (branches.some((b) => b?.length !== branches[0]?.length || !b)) return null;
    return branches[0].map((first, i) => {
      const cols = branches.map((b) => b[i]?.col);
      const text = (c) => /CHAR/.test(c.type);
      if (!first || cols.some((c) => !c || text(c) !== text(first.col))) return first;
      const same = cols.every((c) => c.type === first.col.type && c.size === first.col.size && c.precision === first.col.precision && c.scale === first.col.scale);
      if (same) return { col: first.col, notNull: false };
      if (first.col.type === "NUMBER") return { col: { ...first.col, precision: null, scale: null }, notNull: false };
      if (cols.every((c) => c.type === "TIMESTAMP")) return { col: { ...first.col, scale: Math.max(...cols.map((c) => c.scale)) }, notNull: false };
      if (first.col.size === null || cols.some((c) => c.size === null)) return first;
      return { col: { ...first.col, type: "VARCHAR2", size: Math.max(...cols.map((c) => c.size)) }, notNull: false };
    });
  }

  // Requêtes WITH d'une vue, lues dans ctes (nom → { body, keys, ctes } : chacune voit les
  // précédentes) ; rang du SELECT principal, null si la forme n'est pas lue.
  withQueries(p, ctes) {
    let k = 1;
    for (;;) {
      if (!["id", "qid"].includes(p.t[k]?.kind)) return null;
      const name = unquote(p.t[k++].text).toUpperCase();
      let keys = null;
      if (p.isOp(k, "(")) {
        const close = p.matchParen(k, p.t.length);
        if (close === null) return null;
        keys = p.splitTop(k + 1, close).map(([a]) => unquote(p.t[a].text).toUpperCase());
        k = close + 1;
      }
      const close = p.isWord(k, "AS") && p.isOp(k + 1, "(") ? p.matchParen(k + 1, p.t.length) : null;
      if (close === null) return null;
      const seen = new Map(ctes);
      ctes.set(name, { body: p.text(k + 2, close), keys, ctes: seen });
      k = close + 1;
      if (!p.isOp(k, ",")) return k;
      k++;
    }
  }

  // Feuilles préservées par la clé : d'elles, on atteint toutes les autres par des égalités sur
  // toutes les colonnes d'une clé.
  preservedBy(tables, edges, nullable, apart) {
    const keysOf = (leaf) => (leaf.table ? (leaf.table.cons ?? []).filter((c) => c.type === "P" || c.type === "U").map((c) => c.cols)
      : leaf.keys ? [leaf.keys] : []);
    const joined = (j, col, seen) => edges.some(([a, x, b, y]) => (a === j && x === col && seen.has(b)) || (b === j && y === col && seen.has(a)));
    const reaches = (i) => {
      const seen = new Set([i]);
      for (let more = true; more;) {
        more = false;
        tables.forEach((leaf, j) => {
          if (seen.has(j) || apart.has(j) || !keysOf(leaf).some((cols) => cols.every((col) => joined(j, col, seen)))) return;
          seen.add(j);
          more = true;
        });
      }
      return seen.size === tables.length;
    };
    return tables.map((_, i) => i).filter((i) => !nullable.has(i) && reaches(i));
  }

  // Relation item du FROM d'une vue (readView) : { name, text (écriture), plain (table), leaves
  // (ses feuilles : { table de base, checks (vues WITH CHECK OPTION traversées), fixed (colonnes de
  // jointure d'une telle vue), blocked (lue par une telle vue de jointure), readOnly, why }, table
  // null et keys pour une feuille opaque, dont Oracle ne modifie aucune colonne : triée,
  // dédoublonnée, agrégée, regroupée dans une jointure…), cols ([{ key, leaf (rang dans leaves,
  // null pour une expression), col (colonne de base), base (son nom, pour les égalités), info (voir types) }]),
  // rowids, source (requête d'une vue ou d'une sous-requête, null si laissée telle quelle) }, et les
  // nullable, full, apart, edges, preserved, grouped, sealed de sa requête. null si elle n'est pas lue.
  viewRelation(p, item, rank, ctes) {
    const open = item.open !== null && item.open !== undefined;
    const label = item.alias ?? item.table;
    const name = label === null ? `ORA__S${rank}` : unquote(p.t[label].text).toUpperCase();
    const text = label === null ? name : p.t[label].text;
    const written = open ? null : unquote(p.t[item.table].text);
    const none = { nullable: [], full: [], apart: [], edges: [], preserved: [0], grouped: false, sealed: false, groupKeys: null };
    const cte = open || item.schema !== null ? undefined : ctes.get(written.toUpperCase());
    const table = open || cte ? null : find(this.catalog.tables, written);
    if (table) {
      return { ...none, name, text, plain: true, leaves: [{ table, checks: [], fixed: [], blocked: false, readOnly: false }],
        cols: table.cols.map((col) => ({ key: col.key, leaf: 0, col, base: col.key, info: { col, notNull: this.catalog.notNull(table, col.key) } })), rowids: [`${text}.rowid`], source: null };
    }
    const view = open || cte ? null : find(this.catalog.views, written);
    if (!open && !view && !cte) return null;
    const body = open ? p.text(item.open + 1, item.after - 1) : cte ? cte.body : view.text;
    const visible = open ? ctes : cte ? cte.ctes : new Map();
    const keys = view ? view.cols.map((c) => c.key) : cte?.keys ?? this.itemNames(body, visible);
    if (!keys) return null;
    const inner = this.readView(body, keys, visible);
    if (!inner || inner.distinct) return null;
    const info = (i) => (view ? { col: view.cols[i], notNull: view.cols[i].notNull } : inner.types?.[i] ?? null);
    // Une relation triée, fermée, ou regroupée dans une jointure (ses clés : celles du regroupement).
    const many = p.reading().selectOf(item.start)?.from.length !== 1;
    const regrouped = !inner.closed && (inner.grouped || inner.sealed);
    if (inner.closed || inner.ordered || (regrouped && many)) {
      const why = inner.closed ? "qui ne désigne pas les lignes d'une table (agrégat, DISTINCT, opération ensembliste, FETCH…)"
        : inner.ordered ? "triée (ORDER BY)" : "regroupée (GROUP BY)";
      const groupKeys = !inner.closed && !inner.ordered ? inner.groupKeys?.map((i) => keys[i]) ?? null : null;
      return { ...none, name, text, plain: false, leaves: [{ table: null, keys: groupKeys, why, checks: [], fixed: [], blocked: false,
        readOnly: Boolean(view?.readOnly) || Boolean(inner.tables?.some((o) => o.readOnly)) }],
      cols: keys.map((k, i) => ({ key: k, leaf: 0, col: null, base: k, info: info(i) })), rowids: ["NULL"], source: null };
    }
    if (inner.origins.length !== keys.length) return null;
    const rowids = inner.tables.map((_, j) => `ora__rid${j}`);
    const size = keys.length + rowids.length;
    const joined = (j) => inner.edges.flatMap(([a, x, b, y]) => [...(a === j ? [x] : []), ...(b === j ? [y] : [])]);
    const leaves = inner.tables.map((leaf, j) => ({
      ...leaf,
      checks: [...leaf.checks, ...(view?.check ? [{ view, rows: inner.rows, width: keys.length + j, size }] : [])],
      fixed: [...leaf.fixed, ...(view?.check ? joined(j) : [])],
      blocked: leaf.blocked || Boolean(view?.check && inner.tables.length > 1),
      readOnly: leaf.readOnly || Boolean(view?.readOnly),
    }));
    return {
      name, text, plain: false, leaves, source: `WITH ora__w${rank} (${[...keys.map(quote), ...rowids].join(", ")}) AS (${inner.rows}) SELECT * FROM ora__w${rank}`,
      cols: keys.map((k, i) => {
        const [leaf, col, base] = inner.origins[i] ?? [null, null, k];
        return { key: k, leaf, col, base, info: info(i) };
      }),
      rowids: rowids.map((r) => `${text}.${r}`), nullable: [...inner.nullable], full: [...inner.full], apart: [...inner.apart], edges: inner.edges,
      preserved: inner.preserved, grouped: inner.grouped, sealed: inner.sealed, groupKeys: inner.groupKeys?.map((i) => keys[i]) ?? null,
    };
  }

  // Noms (en majuscules) des colonnes d'une sous-requête du FROM ; null si l'un manque.
  itemNames(text, ctes) {
    const p = new Parser(text);
    const main = p.isWord(0, "WITH") ? this.withQueries(p, ctes = new Map(ctes)) : 0;
    const sel = main !== null && p.isWord(main, "SELECT") ? p.selectAt(main) : null;
    if (!sel) return null;
    const columns = (item) => {
      if (item.table === null) return this.itemNames(p.text(item.open + 1, item.after - 1), ctes);
      const name = unquote(p.t[item.table].text);
      const cte = item.schema === null ? ctes.get(name.toUpperCase()) : undefined;
      if (cte) return cte.keys ?? this.itemNames(cte.body, cte.ctes);
      return (find(this.catalog.tables, name) ?? find(this.catalog.views, name))?.cols.map((c) => c.key) ?? null;
    };
    const out = [];
    for (const [a, b, alias] of sel.items) {
      if (p.isOp(b - 1, "*")) {
        const shared = joinStarColumns(p.src, this.catalog.catalogColumns());
        if (shared && (b - a > 1 || sel.items.length > 1)) return null;
        const names = shared ? shared.map((c) => c.name.toUpperCase())
          : sel.from.filter((item) => b - a === 1 || unquote(p.t[item.alias ?? item.table]?.text ?? "").toUpperCase() === unquote(p.t[a].text).toUpperCase())
            .map(columns);
        if (names.includes(null)) return null;
        out.push(...names.flat());
      } else if (alias) out.push(unquote(alias).toUpperCase());
      else if (["id", "qid"].includes(p.t[b - 1].kind)) out.push(unquote(p.t[b - 1].text).toUpperCase());
      else return null;
    }
    return new Set(out).size === out.length ? out : null;
  }

  // SELECT DISTINCT d'une seule table qui garde sa clé primaire : une ligne de la vue est une
  // ligne de la table, la vue reste modifiable (Oracle 23ai).
  distinctKept(p, sel, ctes) {
    if (sel.from.length !== 1 || sel.from[0].table === null || ctes.has(unquote(p.t[sel.from[0].table].text).toUpperCase())) return false;
    const table = find(this.catalog.tables, unquote(p.t[sel.from[0].table].text));
    const pk = table?.cons.find((c) => c.type === "P");
    if (!pk) return false;
    const kept = new Set(sel.items.flatMap(([a, b]) => (p.isOp(b - 1, "*") ? table.cols.map((c) => c.key)
      : b - a === 1 || (b - a === 3 && p.isOp(a + 1, ".")) ? [unquote(p.t[b - 1].text).toUpperCase()] : [])));
    return pk.cols.every((k) => kept.has(k));
  }

  // Fenêtre dans la liste du SELECT, ou agrégat sans GROUP BY : Oracle refuse tout LMD (ORA-01732).
  aggregated(p, sel, grouped = false) {
    if (!grouped && sel.clauses.HAVING !== undefined) return true;
    return sel.items.some(([a, b]) => {
      for (let m = a, depth = 0, inner = null; m < b; m++) {
        if (p.isOp(m, "(")) {
          if (inner === null && p.isWord(m + 1, "SELECT", "WITH")) inner = depth;   // sous-requête : à part
          depth++;
        } else if (p.isOp(m, ")")) {
          depth--;
          if (inner === depth) inner = null;
        } else if (inner === null && p.t[m].kind === "id" &&
            (p.isWord(m, "OVER") || (!grouped && AGGREGATES.has(p.t[m].upper) && p.isOp(m + 1, "(")))) return true;
      }
      return false;
    });
  }

  // Requête que DISTINCT ou une opération ensembliste rend non modifiable (ORA-01732, même en
  // INSERT) ; une vue simple DISTINCT qui garde la clé primaire reste modifiable (simpleSelect).
  locked(p) {
    return (p.isWord(p.k, "SELECT") && p.isWord(p.k + 1, "DISTINCT", "UNIQUE")) || this.setOperation(p);
  }

  // Requête hiérarchique (CONNECT BY au premier niveau) sur une vue, une requête WITH ou une
  // table dérivée : Oracle déclare ses colonnes nullables (sur des tables, il garde NOT NULL).
  hierarchical(p) {
    let depth = 0, connect = false, copied = false, inFrom = false;
    for (let m = p.k; m < p.end; m++) {
      if (depth === 0 && p.t[m].kind === "id" && /^(FROM|WHERE|START|CONNECT|GROUP|HAVING|ORDER|UNION|INTERSECT|MINUS|FETCH|OFFSET)$/i.test(p.t[m].text)) {
        inFrom = p.isWord(m, "FROM");
      }
      if (!inFrom && !(depth === 0 && p.isWord(m, "CONNECT"))) {
        if (p.isOp(m, "(")) depth++;
        else if (p.isOp(m, ")")) depth--;
        continue;
      }
      if (p.isOp(m, "(")) {
        if (depth === 0 && p.isWord(m - 1, "FROM", "JOIN")) copied = true;
        depth++;
      } else if (p.isOp(m, ")")) depth--;
      else if (depth === 0 && p.isWord(m, "CONNECT") && p.isWord(m + 1, "BY")) connect = true;
      else if (depth === 0 && ["id", "qid"].includes(p.t[m].kind) && (p.isWord(m - 1, "FROM", "JOIN") || p.isOp(m - 1, ",")) &&
          !p.isOp(m + 1, ".") && !find(this.catalog.tables, unquote(p.t[m].text))) copied = true;
    }
    return connect && copied;
  }

  setOperation(p) {
    let depth = 0;
    for (let m = p.k; m < p.end; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      else if (depth === 0 && p.isWord(m, "UNION", "INTERSECT", "MINUS", "EXCEPT")) return true;
    }
    return false;
  }

  // [table, colonne] d'où vient chaque colonne d'un SELECT, null pour une expression :
  // Oracle en reporte le type dans User_Tab_Columns. joined : colonnes de * d'une jointure USING ou
  // NATURAL (joinStarColumns), dont chacune dit de quelle relation elle a le type.
  selectOrigins(p, count, joined = null) {
    const none = new Array(count).fill(null);
    const select = p.k;
    if (!p.accept("SELECT")) return none;
    if (!p.accept("DISTINCT")) p.accept("ALL");
    const first = p.k;
    p.k = Math.min(p.selectAt(select).clauses.FROM ?? p.end, p.end);   // FROM du SELECT, dans la sous-plage
    const items = p.splitTop(first, p.k);
    if (p.done()) return none;
    const sources = [];                         // [nom dans la requête, table]
    const occurrences = [];                     // tables du FROM, dans l'ordre (pour *)
    // FROM de premier niveau (ni sous-requête, ni condition ON) : tables développées par *.
    let depth = 0, inOn = false, inFrom = true;
    for (let m = p.k + 1; m < p.end; m++) {
      if (p.isOp(m, "(")) depth++;
      else if (p.isOp(m, ")")) depth--;
      else if (depth === 0) {
        if (p.isWord(m, "WHERE", "GROUP", "HAVING", "ORDER", "CONNECT", "START", "UNION", "INTERSECT", "MINUS",
          "FETCH", "OFFSET")) inFrom = false;
        else if (p.isWord(m, "ON", "USING")) inOn = true;
        else if (p.isWord(m, "JOIN") || p.isOp(m, ",")) inOn = false;
      }
      if (["id", "qid"].includes(p.t[m].kind) && !p.isOp(m - 1, ".")) {
        const table = find(this.catalog.tables, unquote(p.t[m].text));
        if (table) {
          if (depth === 0 && inFrom && !inOn) occurrences.push(table);
          sources.push([table.key, table]);
          if (m + 1 < p.end && p.t[m + 1].kind === "id") sources.push([p.t[m + 1].upper, table]);
        }
      }
    }
    // Colonne d'une jointure USING ou NATURAL. Fusionnée par FULL JOIN, elle est calculée (relevé
    // sous Oracle) : un nombre perd sa précision, un texte est un VARCHAR2 de la plus grande
    // taille, sauf deux CHAR de même taille.
    const joinOrigin = ({ name, source, full }) => {
      const columnOf = (relation) => {
        const table = sources.find(([x]) => x === relation.toUpperCase())?.[1];
        const col = table && find(table.cols, name);
        return col ? [table, col] : null;
      };
      const origin = columnOf(source);
      const other = origin && full ? columnOf(full) : null;
      if (!other) return full ? null : origin;
      const [table, col] = origin, left = other[1];
      if (col.type === "NUMBER") return [table, { ...col, precision: null, scale: null }];
      if (col.size === null || (col.type === left.type && col.size === left.size)) return origin;
      return [table, { ...col, type: "VARCHAR2", size: Math.max(col.size, left.size ?? 0) }];
    };
    // * et t.* : une origine par colonne de la table (de chaque table du FROM pour *).
    const expanded = [];
    for (const [a, b] of items) {
      if (b - a === 1 && p.isOp(a, "*")) {
        if (joined) {
          for (const c of joined) expanded.push(joinOrigin(c));
          continue;
        }
        for (const table of occurrences) for (const col of table.cols) expanded.push([table, col]);
      } else if (b - a === 3 && p.isOp(a + 1, ".") && p.isOp(a + 2, "*")) {
        const owner = sources.find(([name]) => name === unquote(p.t[a].text).toUpperCase());
        if (!owner) return none;
        for (const col of owner[1].cols) expanded.push([owner[1], col]);
      } else {
        expanded.push([a, b]);
      }
    }
    if (expanded.length !== count) return none;
    return expanded.map((item) => {
      if (!item) return null;   // colonne de * dont la relation n'est pas une table de la session
      const [start, b] = item;
      if (typeof start !== "number") return [start, b];   // colonne d'un * développé
      let a = start;
      // CONNECT_BY_ROOT col : le type de la colonne, nullable (troisième élément), comme Oracle.
      const root = p.isWord(a, "CONNECT_BY_ROOT") && b - a >= 2;
      if (root) a++;
      let qualifier = null;
      if (b - a >= 3 && p.isOp(a + 1, ".")) {
        qualifier = p.t[a].upper;
        a += 2;
      }
      const rest = b - a;
      if (rest === 1 || (rest === 2 && ["id", "qid"].includes(p.t[a + 1].kind)) ||
          (rest === 3 && p.isWord(a + 1, "AS"))) {
        // Colonne fusionnée : type de la relation qui la donne.
        const merged = qualifier === null && joined?.find((c) => c.merged && c.name.toUpperCase() === unquote(p.t[a].text).toUpperCase());
        if (merged) return joinOrigin(merged);
        for (const [name, table] of sources) {
          const col = find(table.cols, unquote(p.t[a].text));
          if (col && (qualifier === null || qualifier === name)) return root ? [table, col, true] : [table, col];
        }
      }
      return null;
    });
  }

  // SELECT colonnes FROM table [alias] [WHERE …] : base d'une vue modifiable.
  simpleSelect(p) {
    const select = p.k;
    if (!p.accept("SELECT")) return null;
    const distinct = p.accept("DISTINCT") || p.accept("UNIQUE");
    const first = p.k;
    p.k = Math.min(p.selectAt(select).clauses.FROM ?? p.end, p.end);   // FROM du SELECT, dans la sous-plage
    if (p.done()) return null;
    const last = p.k;
    const from = p.k;
    p.k++;
    if (p.done() || !["id", "qid"].includes(p.t[p.k].kind)) return null;
    const base = find(this.catalog.tables, unquote(p.t[p.k].text));
    if (!base) return null;
    p.k++;
    let alias = base.name;
    if (!p.done() && p.t[p.k].kind === "id") {
      const up = p.t[p.k].upper;
      if (!RESERVED.has(up) &&
          !["JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL", "FETCH", "OFFSET"].includes(up)) {
        alias = p.t[p.k].text;
        p.k++;
      }
    }
    let cond = null;
    if (p.accept("WHERE")) {
      const a = p.k;
      let depth = 0;
      while (!p.done()) {
        if (p.isOp(p.k, "(")) depth++;
        else if (p.isOp(p.k, ")")) depth--;
        else if (depth === 0 && p.peek("ORDER", "BY")) break;
        else if (depth === 0 && ["GROUP", "UNION", "MINUS", "INTERSECT",
          "EXCEPT", "CONNECT", "START", "FETCH", "OFFSET"].some((w) => p.peek(w))) return null;
        p.k++;
      }
      cond = p.text(a, p.k);
    }
    // ORDER BY : sans effet sur la modification de la vue (Oracle 23ai).
    if (p.accept("ORDER", "BY")) {
      for (let depth = 0; !p.done(); p.k++) {
        if (p.isOp(p.k, "(")) depth++;
        else if (p.isOp(p.k, ")")) depth--;
        else if (depth === 0 && p.isWord(p.k, "FETCH", "OFFSET", "UNION", "MINUS", "INTERSECT", "EXCEPT")) return null;
      }
    }
    if (!p.done()) return null;
    // * ou t.* (t : la table ou son alias).
    const star = (last - first === 1 && p.isOp(first, "*")) ||
      (last - first === 3 && p.isOp(first + 1, ".") && p.isOp(first + 2, "*") &&
        [base.name, alias].some((n) => unquote(n).toUpperCase() === unquote(p.t[first].text).toUpperCase()));
    const cols = star ? [...base.cols] : [];
    if (!star) {
      for (const [start, b] of p.splitTop(first, last)) {
        let a = start;
        if (b - a >= 3 && p.isOp(a + 1, ".")) a += 2;
        const rest = b - a;
        if (!(rest === 1 || (rest === 2 && ["id", "qid"].includes(p.t[a + 1].kind)) ||
            (rest === 3 && p.isWord(a + 1, "AS")))) return null;
        const col = find(base.cols, unquote(p.t[a].text));
        if (!col || cols.includes(col)) return null;
        cols.push(col);
      }
    }
    // DISTINCT : modifiable sous Oracle 23ai si la liste garde la clé primaire (une ligne de la
    // vue est alors une ligne de la table) ; une clé UNIQUE ne suffit pas.
    if (distinct) {
      const pk = base.cons.find((c) => c.type === "P");
      if (!pk || !pk.cols.every((k) => cols.some((c) => c.key === k))) return null;
    }
    return { table: base, alias, cond, cols, star, from };
  }
}
