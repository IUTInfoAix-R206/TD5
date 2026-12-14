// ui.js - éléments d'interface communs aux TD (app.js) et aux bacs à sable (sandbox.js).

const MAX_DISPLAY_ROWS = 50;

export function el(tag, opts = {}, children = []) {
  const node = document.createElement(tag);
  if (opts.class) node.className = opts.class;
  if (opts.text != null) node.textContent = opts.text;
  if (opts.html != null) node.innerHTML = opts.html;
  if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) node.setAttribute(k, v);
  for (const c of children) node.appendChild(c);
  return node;
}

export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// ── Exécution de la sélection ───────────────────────────────────────────────

// Partie sélectionnée de la saisie, ou null si rien (ou tout) est sélectionné.
export function selectedPart(textarea) {
  const part = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd).trim();
  return part && part !== textarea.value.trim() ? part : null;
}

// Le bouton annonce ce qu'il va exécuter (la sélection reste active quand l'éditeur perd le focus).
export function bindRunLabel(textarea, button) {
  const update = () => {
    button.textContent = selectedPart(textarea) ? "Exécuter la sélection ▶" : "Exécuter ▶";
  };
  for (const type of ["select", "keyup", "mouseup", "input", "focus"]) textarea.addEventListener(type, update);
  // Un clic dans l'éditeur ne vide la sélection qu'après « mouseup ».
  textarea.addEventListener("click", () => setTimeout(update));
  document.addEventListener("selectionchange", update);
}

// ── Résultats ───────────────────────────────────────────────────────────────

export function renderTable(result) {
  if (result.error) {
    return el("div", { class: "sql-error", text: "Erreur SQL : " + result.error });
  }
  const { cols, rows } = result;
  const table = el("table", { class: "result-table" });
  const thead = el("thead");
  thead.appendChild(el("tr", {}, cols.map((c) => el("th", { text: String(c).toUpperCase() }))));
  table.appendChild(thead);

  const tbody = el("tbody");
  const shown = rows.slice(0, MAX_DISPLAY_ROWS);
  for (const row of shown) {
    const tr = el("tr", {}, row.map((cell) => {
      if (cell === null || cell === undefined) {
        return el("td", { class: "cell-null" }, [el("span", { text: "NULL" })]);
      }
      return el("td", { class: typeof cell === "number" ? "cell-num" : "", text: String(cell) });
    }));
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  const wrap = el("div", { class: "table-wrap" }, [table]);
  if (rows.length > MAX_DISPLAY_ROWS) {
    wrap.appendChild(el("p", {
      class: "table-more",
      text: `… et ${rows.length - MAX_DISPLAY_ROWS} autres lignes (${rows.length} au total)`,
    }));
  } else if (rows.length === 0) {
    wrap.appendChild(el("p", { class: "table-more", text: "(aucune ligne)" }));
  }
  return wrap;
}

// Résultat de chaque instruction d'un script.
export function renderSteps(steps) {
  const box = el("div", { class: "session-steps" });
  for (const step of steps) {
    const sql = step.sql.replace(/\s+/g, " ").trim();
    const label = sql.length > 90 ? sql.slice(0, 87) + "…" : sql;
    if (step.error !== undefined) {
      box.appendChild(el("div", { class: "sql-error", text: `${label}\n→ ${step.error}` }));
    } else if (step.rows) {
      box.appendChild(el("div", { class: "session-step", text: label }));
      // DESCRIBE : colonne « Null? » vide quand la colonne accepte NULL, comme SQL*Plus.
      const describe = step.cols.join() === "Name,Null?,Type";
      const rows = describe ? step.rows.map(([n, nul, t]) => [n, nul ?? "", t]) : step.rows;
      box.appendChild(renderTable({ cols: step.cols, rows }));
    } else {
      box.appendChild(el("div", { class: "session-step", text: "✓ " + label }));
    }
  }
  return box;
}
