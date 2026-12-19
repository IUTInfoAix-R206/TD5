// session-tables.js - du catalogue à SQLite : tables, index, et déclencheurs qui contrôlent comme Oracle les
// types, NOT NULL, CHECK et l'écriture à travers une vue. ALTER TABLE recrée la table avec ses données (rebuild).

import { translateOracle } from "./oracle-translate.js";
import { fail } from "./session-errors.js";
import { quote, family, raise, find } from "./session-names.js";

export class TableWriter {
  constructor(catalog, database) {
    this.catalog = catalog;
    this.database = database;
  }

  // Copie TEMP d'une table, sans contraintes ni déclencheurs, rowid compris (name : son nom) ;
  // ses clés primaire et UNIQUE deviennent des index simples (sous-requêtes par la clé).
  copyTable(table, name = table.name) {
    const cols = table.cols.map((c) => quote(c.name)).join(", ");
    this.database.sql(this.tableSql({ ...table, cons: [] }, name).replace(/^CREATE TABLE/, "CREATE TEMP TABLE"));
    this.database.sql(`INSERT INTO temp.${quote(name)} (rowid, ${cols}) SELECT rowid, ${cols} FROM main.${quote(table.name)}`);
    this.catalog.uniqueKeys(table).forEach((c, i) => {
      this.database.sql(`CREATE INDEX temp.${quote(`ora__i${i}_${name}`)} ON ${quote(name)} (${c.cols.map(quote).join(", ")})`);
    });
  }

  tableSql(table, name) {
    const items = table.cols.map((col) => {
      const affinity = family(col) === "number" ? "NUMERIC" : "TEXT";
      const value = col.default ? ` DEFAULT (${translateOracle(col.default)})` : "";
      return `${quote(col.spelling ?? col.name)} ${affinity}${value}`;
    });
    for (const c of table.cons) {
      const cols = c.cols.map(quote).join(", ");
      if (c.type === "P") items.push(`PRIMARY KEY (${cols})`);
      else if (c.type === "U") items.push(`UNIQUE (${cols})`);
      else if (c.type === "R") {
        let item = `FOREIGN KEY (${cols}) REFERENCES ${quote(c.ref)} (${c.refcols.map(quote).join(", ")})`;
        if (c.action) item += ` ON DELETE ${c.action}`;
        if (c.deferred) item += " DEFERRABLE INITIALLY DEFERRED";
        items.push(item);
      }
    }
    return `CREATE TABLE ${quote(name)} (${items.join(", ")})`;
  }

  triggerName(obj, event) {
    return quote(`ora__${obj.key}_${event}`);
  }

  // Contrôles d'une ligne, dans l'ordre d'Oracle : type, taille, NOT NULL et CHECK passent
  // avant l'unicité. Ils vont dans un déclencheur BEFORE (SQLite vérifie ses clés primaires et
  // UNIQUE avant un déclencheur AFTER), sur la valeur que la ligne aura (arrondie, complétée) ;
  // l'arrondi, le remplissage des CHAR et l'unicité de plusieurs colonnes restent en AFTER.
  tableTriggers(table) {
    const name = quote(table.name);
    // CHAR(n) (en octets) : complété jusqu'à n octets, comme Oracle ('é' remplit un CHAR(2)) ;
    // NCHAR et CHAR(n CHAR) : jusqu'à n caractères. [taille actuelle, longueur visée en caractères]
    const padding = (col, value) => (col.type === "CHAR" && !col.chars
      ? [`length(CAST(${value} AS BLOB))`, `length(${value}) + ${col.size} - length(CAST(${value} AS BLOB))`]
      : [`length(${value})`, `${col.size}`]);
    // Valeur stockée d'une colonne (value : son expression SQL, NEW.col par défaut) : NUMBER(p, s)
    // arrondi, CHAR complété par des espaces.
    const storedAs = (col, value) => {
      if (family(col) === "number" && col.type === "NUMBER" && col.scale !== null) {
        return `CASE WHEN typeof(${value}) IN ('integer', 'real') THEN ORA_ROUND(${value}, ${col.scale}) ELSE ${value} END`;
      }
      if (col.size !== null && (col.type === "CHAR" || col.type === "NCHAR")) {
        const [length, target] = padding(col, value);
        return `CASE WHEN ${length} < ${col.size} THEN ORA_RPAD(${value}, ${target}, ' ') ELSE ${value} END`;
      }
      return value;
    };
    // Colonne virtuelle : son expression, calculée sur les valeurs stockées de la nouvelle ligne
    // (contrôles BEFORE) ; les autres colonnes : NEW.col.
    const base = table.cols.filter((col) => !col.virtual);
    const newRow = `(SELECT ${base.map((col) => `${storedAs(col, `NEW.${quote(col.name)}`)} AS ${quote(col.name)}`).join(", ")}) AS ${name}`;
    const valueOf = (col) => (col.virtual
      ? `(SELECT ${this.database.translate(col.virtual, table)} FROM ${newRow})`
      : `NEW.${quote(col.name)}`);
    const stored = (col) => storedAs(col, valueOf(col));
    // Aliasée du nom de la table : un CHECK peut écrire t.col.
    const row = `(SELECT ${table.cols.map((col) => `${stored(col)} AS ${quote(col.name)}`).join(", ")}) AS ${name}`;
    for (const event of ["INSERT", "UPDATE"]) {
      const trigger = this.triggerName(table, event);
      const checker = this.triggerName(table, `${event}_CONTROLES`);
      const self = "rowid = NEW.rowid";
      const early = [];
      const body = [];
      // Type et taille d'une colonne virtuelle : contrôlés après NOT NULL et CHECK (relevé sous Oracle).
      const late = [];
      for (const col of table.cols) {
        const c = quote(col.name);
        const kind = col.type;
        const value = valueOf(col);
        const checks = col.virtual ? late : early;
        if (family(col) === "number") {
          checks.push(`${raise(`ORA-01722: invalid number - la colonne ${col.key} est numérique : ` +
            "la valeur doit être un nombre, pas un texte")} WHERE typeof(${value}) = 'text'`);
          if (kind === "NUMBER" && col.scale !== null && !col.virtual) {
            const rounded = `ORA_ROUND(${c}, ${col.scale})`;
            body.push(`UPDATE ${name} SET ${c} = ${rounded} WHERE ${self} AND ${c} <> ${rounded}`);
          }
          if (kind === "NUMBER" && col.precision !== null) {
            const message = raise("ORA-01438: value larger than specified precision allowed for this column - " +
              `la colonne ${col.key} est ${kind}(${col.precision}${col.scale ? `, ${col.scale}` : ""}) : ` +
              `au plus ${col.precision - col.scale} chiffre(s) avant la virgule`);
            checks.push(`${message} WHERE abs(${stored(col)}) >= 1e${col.precision - col.scale}`);
          }
        } else if (family(col) === "date") {
          checks.push(`${raise(`ORA-01861: literal does not match format string - la colonne ${col.key} est ` +
            "de type DATE : écrivez TO_DATE('texte', 'format') ou DATE 'AAAA-MM-JJ'")} WHERE ${value} IS NOT NULL AND NOT` +
            ` (${value} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*')`);
        } else if (col.size !== null) {
          const length = kind.startsWith("N") || col.chars ? `length(${value})` : `length(CAST(${value} AS BLOB))`;
          const message = raise(`ORA-12899: value too large for column "${table.key}"."${col.key}"` +
            ` (maximum: ${col.size})`);
          checks.push(`${message} WHERE ${length} > ${col.size}`);
          if ((kind === "CHAR" || kind === "NCHAR") && !col.virtual) {
            const [now, target] = padding(col, c);
            body.push(`UPDATE ${name} SET ${c} = ORA_RPAD(${c}, ${target}, ' ')` +
              ` WHERE ${self} AND ${now} < ${col.size}`);
          }
        }
      }
      const checks = early;
      const required = [];
      for (const c of table.cons) {
        if (c.type === "P" || c.notnull) for (const k of c.cols) if (!required.includes(k)) required.push(k);
      }
      for (const key of required) {
        const where = `("${table.key}"."${key}")`;
        const message = event === "INSERT"
          ? `ORA-01400: cannot insert NULL into ${where} - la colonne ${key} est obligatoire ` +
            "(NOT NULL ou clé primaire) : donnez-lui une valeur, ou nommez les colonnes de l'INSERT"
          : `ORA-01407: cannot update ${where} to NULL - la colonne ${key} est obligatoire ` +
            "(NOT NULL ou clé primaire)";
        checks.push(`${raise(message)} WHERE ${valueOf(find(table.cols, key))} IS NULL`);
      }
      for (const c of table.cons) {
        if (c.type === "C" && !c.notnull) {
          checks.push(`${raise(`ORA-02290: check constraint (${c.name ?? c.key}) violated - la ligne ne vérifie ` +
            `pas la condition CHECK (${c.shown ?? c.cond})`)} WHERE EXISTS` +
            ` (SELECT 1 FROM ${row} WHERE NOT (${this.database.translateCheck(c.cond, table)}))`);
        }
      }
      for (const c of this.catalog.uniqueKeys(table)) {
        if (c.type === "U" && c.cols.length > 1) {
          // Oracle : (A, NULL) deux fois viole l'unicité ; SQLite l'accepte.
          const same = c.cols.map((k) => `${quote(k)} IS ${valueOf(find(table.cols, k))}`).join(" AND ");
          const some = c.cols.map((k) => `${valueOf(find(table.cols, k))} IS NOT NULL`).join(" OR ");
          body.push(`${raise(`ORA-00001: unique constraint (${c.name ?? c.key}) violated - une ligne de ${table.name} ` +
            `a déjà ces valeurs de (${c.cols.map((k) => find(table.cols, k)?.name ?? k).join(", ")}) : ${c.index === true ? "un index" : "une contrainte"} UNIQUE n'admet pas de doublon`)} WHERE (${some}) AND EXISTS` +
            ` (SELECT 1 FROM ${name} WHERE rowid <> NEW.rowid AND ${same})`);
        }
      }
      checks.push(...late);
      // Valeur des colonnes virtuelles, recalculée sur la ligne écrite (arrondie, complétée).
      const virtual = table.cols.filter((col) => col.virtual);
      if (virtual.length) {
        body.push(`UPDATE ${name} SET ${virtual.map((col) => `${quote(col.name)} = ` +
          `${storedAs(col, `(${this.database.translate(col.virtual, table)})`)}`).join(", ")} WHERE ${self}`);
      }
      this.database.sql(`DROP TRIGGER IF EXISTS ${checker}`);
      if (checks.length) this.database.sql(`CREATE TRIGGER ${checker} BEFORE ${event} ON ${name} WHEN ORA__CONTROLES() BEGIN ${checks.join("; ")}; END`);
      this.database.sql(`DROP TRIGGER IF EXISTS ${trigger}`);
      if (body.length) this.database.sql(`CREATE TRIGGER ${trigger} AFTER ${event} ON ${name} WHEN ORA__CONTROLES() BEGIN ${body.join("; ")}; END`);
    }
  }

  exists(table, where) {
    return this.database.rows(`SELECT 1 FROM ${quote(table.name)} WHERE ${where} LIMIT 1`).length > 0;
  }

  duplicates(table, c) {
    const cols = c.cols.map(quote).join(", ");
    const some = c.cols.map((k) => `${quote(k)} IS NOT NULL`).join(" OR ");
    return this.database.rows(`SELECT 1 FROM ${quote(table.name)} WHERE ${some}` +
      ` GROUP BY ${cols} HAVING COUNT(*) > 1 LIMIT 1`).length > 0;
  }

  // Recrée la table d'après le catalogue ; valide les contraintes ajoutées sur les données.
  rebuild(table, before, added) {
    for (const c of added) {
      // Avant recréation : contrôles qui, sinon, échoueraient à la copie des données.
      if ((c.type === "P" || c.type === "U") && c.cols.every((k) => find(before.cols, k)) &&
          this.duplicates(before, c)) {
        fail(c.type === "P" ? "ORA-02437: cannot validate primary key - duplicates"
          : "ORA-02299: cannot validate - duplicate keys found");
      }
    }
    const kept = before.cols.filter((x) => find(table.cols, x.key));
    const name = quote(table.name);
    const temp = quote("ora__new");
    this.database.sql(this.tableSql(table, "ora__new"));
    if (kept.length) {
      const cols = kept.map((x) => quote(x.name)).join(", ");
      this.database.sql(`INSERT INTO ${temp} (${cols}) SELECT ${cols} FROM ${name} ORDER BY rowid`);
    }
    this.database.sql(`DROP TABLE ${name}`);
    this.database.sql(`ALTER TABLE ${temp} RENAME TO ${quote(table.spelling ?? table.name)}`);
    for (const ix of table.indexes ?? []) this.database.sql(this.indexSql(table, ix));
    for (const c of added) {
      if (c.notnull || c.type === "P") {
        for (const key of c.cols) {
          // Colonne virtuelle ajoutée : calculée après (alterTable), contrôlée par les déclencheurs.
          if (find(table.cols, key)?.virtual && !find(before.cols, key)) continue;
          if (this.exists(table, `${quote(key)} IS NULL`)) {
            if (!find(before.cols, key)) fail("ORA-01758: table must be empty to add mandatory (NOT NULL) column");
            fail(c.type === "P" ? "ORA-01449: column contains NULL values; cannot alter to NOT NULL"
              : "ORA-02296: cannot enable - null values found");
          }
        }
      } else if (c.type === "C") {
        if (this.exists(table, `NOT (${this.database.translateCheck(c.cond, table)})`)) {
          fail(`ORA-02293: cannot validate (${c.name ?? c.key}) - check constraint violated`);
        }
      } else if (c.type === "R") {
        if (this.database.rows(`PRAGMA foreign_key_check(${name})`).length) {
          fail(`ORA-02298: cannot validate (${c.key}) - parent keys not found`);
        }
      }
    }
    this.tableTriggers(table);
  }

  indexSql(table, ix) {
    const cols = ix.cols.map((k) => quote(find(table.cols, k).spelling ?? find(table.cols, k).name)).join(", ");
    return `CREATE ${ix.unique ? "UNIQUE " : ""}INDEX ${quote(`ora__ix_${ix.key}`)} ON ${quote(table.spelling ?? table.name)} (${cols})`;
  }

  viewTriggers(view, simple) {
    const name = quote(view.name);
    const base = quote(simple.table.name);
    const alias = quote(simple.alias);
    const shown = new Map(simple.cols.map((b, i) => [b.key, quote(view.cols[i].name)]));
    // Une colonne de vue perd l'affinité de sa colonne : on la redonne avant de comparer.
    const typed = (col) => (family(col) === "number"
      ? `ORA_TO_NUMBER(NEW.${shown.get(col.key)})`
      : `CAST(NEW.${shown.get(col.key)} AS TEXT)`);
    const cond = simple.cond ? this.database.translate(simple.cond) : null;
    const found = [
      ...simple.cols.map((b) => `${quote(b.name)} IS OLD.${shown.get(b.key)}`),
      ...(cond ? [`(${cond})`] : []),
    ].join(" AND ");
    const row = `(SELECT ${alias}.rowid FROM ${base} AS ${alias} WHERE ${found} LIMIT 1)`;
    let check = "";
    let after = "";
    if (view.check && cond) {
      const message = raise("ORA-01402: view WITH CHECK OPTION where-clause violation - la ligne écrite " +
        `ne vérifierait pas la condition de la vue ${view.spelling ?? view.name} (WITH CHECK OPTION) : elle n'y serait plus visible.`);
      // Colonne virtuelle : calculée sur les autres valeurs de la ligne écrite.
      const given = simple.table.cols.filter((col) => !col.virtual).map((col) =>
        `${shown.has(col.key) ? typed(col) : col.default ? `(${this.database.translate(col.default)})` : "NULL"} AS ${quote(col.name)}`);
      const fields = simple.table.cols.map((col) => (col.virtual
        ? `(SELECT ${this.database.translate(col.virtual, simple.table)} FROM (SELECT ${given.join(", ")}) AS ${alias}) AS ${quote(col.name)}`
        : given.find((f) => f.endsWith(` AS ${quote(col.name)}`))));
      check = `${message} WHERE NOT EXISTS (SELECT 1 FROM (SELECT ${fields.join(", ")}) AS ${alias} WHERE ${cond}); `;
      // En UPDATE, Oracle contrôle la ligne de base (types, CHECK, clés étrangères) avant
      // WITH CHECK OPTION ; en INSERT, WITH CHECK OPTION d'abord.
      const byKey = new Map(simple.cols.map((b) => [b.key, b]));
      for (const c of simple.table.cons) {
        if (c.type !== "R" || c.deferred || !c.cols.every((k) => shown.has(k))) continue;
        const given = c.cols.map((k) => `${typed(byKey.get(k))} IS NOT NULL`).join(" AND ");
        const match = c.cols.map((k, i) => `${quote(c.refcols[i])} = ${typed(byKey.get(k))}`).join(" AND ");
        after += `; ${raise("ORA-02291: integrity constraint violated - parent key not found")} WHERE ${given}` +
          ` AND NOT EXISTS (SELECT 1 FROM ${quote(c.ref)} WHERE ${match})`;
      }
      const same = simple.cols.filter((b) => !b.virtual).map((b) => `${quote(b.name)} IS ${typed(b)}`).join(" AND ");
      after += `; ${message} WHERE NOT EXISTS (SELECT 1 FROM ${base} AS ${alias} WHERE ${same} AND (${cond}))`;
    }
    // Une colonne virtuelle n'est pas écrite : la table la calcule (readDml refuse d'y écrire).
    const written = simple.cols.filter((b) => !b.virtual);
    const cols = written.map((b) => quote(b.name)).join(", ");
    const values = written.map((b) => `NEW.${shown.get(b.key)}`).join(", ");
    const sets = written.map((b) => `${quote(b.name)} = NEW.${shown.get(b.key)}`).join(", ");
    for (const [event, body] of [
      ["INSERT", `${check}INSERT INTO ${base} (${cols}) VALUES (${values})`],
      ["UPDATE", `UPDATE ${base} SET ${sets} WHERE rowid = ${row}${after}`],
      ["DELETE", `DELETE FROM ${base} WHERE rowid = ${row}`],
    ]) {
      this.database.sql(`CREATE TRIGGER ${this.triggerName(view, event)} INSTEAD OF ${event} ON ${name} BEGIN ${body}; END`);
    }
  }
}
