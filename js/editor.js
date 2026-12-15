// editor.js - l'éditeur des pages : réponse d'une question, terrain d'essai, bac à sable.
// Une zone de saisie transparente au-dessus d'un calque <pre> colorié, avec numéros de ligne,
// Tab (4 espaces), Ctrl/Cmd + Entrée (exécuter) et, si getSchema est fourni, la complétion.
// L'appelant garde l'enregistrement (onChange) et l'exécution (onRun).

import { el, lineNumbers } from "./ui.js";
import { highlightSQL, highlightAlgebra } from "./highlight.js";
import { attachAutocomplete } from "./autocomplete.js";

const INDENT = "    ";

// Ce que fait une touche : "run" (exécuter), "indent" (insérer INDENT) ou null (comportement
// du navigateur). Maj+Tab reste au navigateur : il fait sortir du champ au clavier ;
// Ctrl+Tab et Alt+Tab aussi (onglets, fenêtres).
export function keyAction(key, { ctrl = false, meta = false, shift = false, alt = false } = {}) {
  if (key === "Enter" && (ctrl || meta)) return "run";
  if (key === "Tab" && !shift && !ctrl && !meta && !alt) return "indent";
  return null;
}

// Remplace [start, end) (par défaut la sélection) par text en gardant l'historique
// d'annulation (Ctrl+Z) : réécrire textarea.value l'effacerait. Seul endroit qui modifie
// le texte (frappe mise à part) ; déclenche « input », donc changed().
function insertText(textarea, text, start = textarea.selectionStart, end = textarea.selectionEnd) {
  textarea.focus();
  textarea.setSelectionRange(start, end);
  if (document.execCommand && document.execCommand("insertText", false, text)) return;
  textarea.setRangeText(text, start, end, "end");
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

// createEditor({ mode, text, placeholder, rows, label, getSchema, onChange, onRun })
//   mode : "sql" | "algebra" ; onChange(text) après chaque changement du texte (frappe, Tab,
//   complétion, setText) ; onRun() sur Ctrl/Cmd + Entrée.
//   → { node, textarea, setText(text), focus() }
export function createEditor({ mode = "sql", text = "", placeholder = "", rows = 4, label = "",
  getSchema = null, onChange = () => {}, onRun = () => {} } = {}) {
  const attrs = { spellcheck: "false", rows: String(rows), placeholder };
  if (label) attrs["aria-label"] = label;
  const textarea = el("textarea", { class: "q-input", attrs });
  textarea.value = text;
  const code = el("code");
  const pre = el("pre", { class: "q-highlight", attrs: { "aria-hidden": "true" } }, [code]);
  const gutter = lineNumbers(textarea);
  const highlight = mode === "algebra" ? highlightAlgebra : highlightSQL;

  const scroll = () => { pre.scrollTop = textarea.scrollTop; pre.scrollLeft = textarea.scrollLeft; };
  // Le « \n » final affiche une ligne vide terminale comme dans la zone de saisie.
  const paint = () => { code.innerHTML = highlight(textarea.value + "\n"); gutter.update(); scroll(); };
  const changed = () => { paint(); onChange(textarea.value); };

  const completion = getSchema
    ? attachAutocomplete(textarea, { getMode: () => mode, getSchema,
      apply: ({ start, end, text: insert }) => insertText(textarea, insert, start, end) })
    : null;
  textarea.addEventListener("input", changed);
  textarea.addEventListener("scroll", scroll);
  textarea.addEventListener("keydown", (e) => {
    if (completion && completion.handleKeydown(e)) return; // la liste a pris la touche
    const action = keyAction(e.key, { ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey, alt: e.altKey });
    if (!action) return;
    e.preventDefault();
    if (action === "run") onRun();
    else insertText(textarea, INDENT); // déclenche « input », donc changed()
  });
  paint();

  return {
    node: el("div", { class: "q-editor" }, [pre, gutter.node, textarea]),
    textarea,
    // Remplace tout le texte (ouverture d'un fichier) en une étape que Ctrl+Z annule :
    // réécrire textarea.value perdrait le texte précédent sans retour possible.
    setText(value) {
      insertText(textarea, value, 0, textarea.value.length); // « input » → changed()
      // Secours : un navigateur qui n'insère pas une chaîne vide par execCommand.
      if (textarea.value !== value) { textarea.value = value; changed(); }
      if (completion) completion.close(); // un fichier fini en plein mot n'ouvre pas la liste
    },
    focus() { textarea.focus(); },
  };
}
