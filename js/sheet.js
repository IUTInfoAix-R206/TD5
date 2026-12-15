// sheet.js - feuille de réponses : réponses, verdicts, prérequis et verrous, file
// d'exécution, progression. Sans DOM : la page s'abonne et dessine ; scripts/test-sheet.mjs
// la teste sous Node. Vocabulaire : GLOSSARY.md.
//
// makeSheet({ questions, answers, evaluate, execute, save, saveDelay })
//   questions  questions notées, dans l'ordre du sujet (pas les questions de cours)
//   answers    objet des réponses { id: texte }, modifié sur place
//   evaluate(question, réponse, réponsesDesPrérequis) -> { state, detail }
//              state : "exacte" | "inexacte" | "erreur" | "interrompue"
//   execute(question, partie, réponsesDesPrérequis) -> ce qu'il faut afficher (sans notation)
//   save()     enregistre les réponses : saveDelay ms après une frappe, tout de suite avant
//              une exécution
//
// Verdict : { state, detail }, state parmi "vide" (sans verdict), "exacte", "inexacte",
// "erreur", "interrompue", "verrouillée". Abonnement : (id, verdict, cause), cause parmi
// "exécution" (demandée), "réévaluation" (chargement, prérequis modifié), "verrou". Un abonné
// qui lève une erreur est signalé dans la console, sans interrompre la feuille.

import { natureOf } from "./nature.js";

export function makeSheet({ questions, answers = {}, evaluate, execute, save = () => {}, saveDelay = 400 }) {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const verdicts = new Map();      // id -> verdict ; absent = sans verdict
  const tooLong = new Map();       // id -> texte interrompu, à ne pas relancer au chargement
  const running = new Set();
  const listeners = new Set();
  let saveTimer = null;

  // Exécutions et réévaluations passent une par une : une question LDD/LMD lit l'état
  // d'autres questions, qui ne doit pas changer pendant ce temps.
  let turns = Promise.resolve();
  function takeTurn(task) {
    const done = turns.then(task);
    turns = done.catch(() => {});
    return done;
  }

  const requires = (q) => (natureOf(q) === "session" ? q.session.requires : []);
  const prereqAnswers = (q) => requires(q).map((id) => answers[id] || "");
  const text = (id) => (answers[id] || "").trim();

  function missing(id) {
    return requires(byId.get(id)).filter((r) => verdicts.get(r)?.state !== "exacte");
  }

  function verdict(id) {
    if (missing(id).length) return { state: "verrouillée", detail: null };
    return verdicts.get(id) ?? { state: "vide", detail: null };
  }

  // Le verdict est enregistré, puis chaque abonné est prévenu isolément : une erreur
  // d'affichage ne doit empêcher ni les autres abonnés (progression) ni la réévaluation des
  // questions qui en dépendent, sinon leur ancien ✓ resterait affiché.
  function set(id, v, cause) {
    if (v.state === "vide" || v.state === "verrouillée") verdicts.delete(id); else verdicts.set(id, v);
    for (const fn of listeners) {
      try {
        fn(id, v, cause);
      } catch (e) {
        console.error(`Feuille de réponses : un abonné a échoué pour ${id} :`, e);
      }
    }
    return v;
  }

  function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    save();
  }

  async function evaluateSafely(q, input) {
    try {
      const r = await evaluate(q, input, prereqAnswers(q));
      if (r.state === "interrompue") tooLong.set(q.id, input); else tooLong.delete(q.id);
      return r;
    } catch (e) {
      return { state: "erreur", detail: { internalError: String(e && e.message || e) } };
    }
  }

  // Réévalue la réponse enregistrée (au chargement, ou quand un prérequis a changé). Une
  // réponse déjà interrompue n'est relancée que si un prérequis a changé.
  async function reevaluate(id, changed) {
    const q = byId.get(id);
    if (changed) tooLong.delete(id);
    if (missing(id).length) return set(id, { state: "verrouillée", detail: null }, "verrou");
    const input = text(id);
    if (!input) return set(id, { state: "vide", detail: null }, "réévaluation");
    if (tooLong.get(id) === input) return set(id, verdicts.get(id) ?? { state: "interrompue", detail: null }, "réévaluation");
    return set(id, await evaluateSafely(q, input), "réévaluation");
  }

  // Une réponse a changé : les questions qui en partent sont réévaluées, dans l'ordre du sujet.
  async function afterChange(id) {
    const changed = new Set([id]);
    for (const q of questions) {
      if (!requires(q).some((r) => changed.has(r))) continue;
      changed.add(q.id);
      await reevaluate(q.id, true);
    }
  }

  // Exécute une tâche de la question `id` à son tour ; null si elle est déjà en cours.
  function exclusive(id, task) {
    if (running.has(id)) return Promise.resolve(null);
    running.add(id);
    return takeTurn(task).finally(() => running.delete(id));
  }

  function run(id) {
    return exclusive(id, async () => {
      const q = byId.get(id);
      const input = text(id);
      saveNow();
      let v;
      if (!input) v = { state: "vide", detail: null };
      else if (missing(id).length) v = { state: "verrouillée", detail: null };
      else {
        v = await evaluateSafely(q, input);
        if (text(id) !== input) v = { state: "vide", detail: { changed: true } }; // modifiée pendant l'exécution
      }
      set(id, v, "exécution");
      if (v.state !== "verrouillée") await afterChange(id); // verrouillée : rien n'a changé
      return v;
    });
  }

  // Exécute une partie de la réponse : rien n'est noté. { output } | { error } | { state: "verrouillée" }.
  function runSelection(id, part) {
    return exclusive(id, async () => {
      const q = byId.get(id);
      saveNow();
      if (missing(id).length) return { state: "verrouillée" };
      try {
        return { output: await execute(q, part, prereqAnswers(q)) };
      } catch (e) {
        return { error: String(e && e.message || e) };
      }
    });
  }

  function reevaluateAll() {
    return Promise.all(questions.map((q) => takeTurn(() => reevaluate(q.id, false))));
  }

  function edit(id, value) {
    answers[id] = value;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, saveDelay);
  }

  function progress() {
    return { exact: questions.filter((q) => verdict(q.id).state === "exacte").length, total: questions.length };
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { answer: (id) => answers[id] || "", edit, run, runSelection, reevaluateAll, verdict, missing, progress, subscribe };
}
