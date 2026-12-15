// interruptible.js - envoie des demandes à un exécutant à part (worker.js) et l'arrête s'il
// dépasse le délai. SQLite ne rend pas la main pendant une requête : exécutée dans la page,
// une récursion sans fin suivie d'un COUNT ou d'un ORDER BY la figerait.

import { MAX_MS } from "./execute.js";

const OPENING_LIMIT = 30000; // chargement de la base, réseau compris
const LIMIT = MAX_MS + 1000; // ms ; au-dessus des garde-fous d'execute.js

// Résultat d'une demande interrompue.
export const interruptedMessage = (limit = LIMIT) => `Requête interrompue : plus de ${limit / 1000} s ` +
  "(requête récursive sans fin ou produit cartésien trop grand ?)";

// spawn() crée un exécutant { postMessage, terminate, onmessage, onerror } ;
// opening() donne la première demande à lui faire, à l'ouverture et après chaque arrêt ;
// onOpen(réponse) est appelé à chaque ouverture réussie.
export function interruptible({ spawn, opening, onOpen = () => {}, limit = LIMIT }) {
  let worker = null, serial = 0; // worker : null s'il faut en ouvrir un
  let abandon = () => {};        // règle la demande en cours quand on ferme
  let closed = false;
  let queue = Promise.resolve(); // une demande à la fois : le délai ne compte pas l'attente

  function kill() {
    worker?.terminate();
    worker = null;
  }

  // Réponse de l'exécutant, ou null si le délai est dépassé ; il est alors arrêté.
  async function send(message, delay) {
    const target = worker;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        const id = ++serial;
        abandon = () => reject(new Error("exécution abandonnée"));
        timer = setTimeout(() => { kill(); resolve(null); }, delay);
        target.onmessage = ({ data }) => {
          if (data.id !== id) return;
          if (data.failure !== undefined) reject(new Error(data.failure));
          else resolve(data);
        };
        target.onerror = (e) => {
          e.preventDefault?.();
          kill(); // en panne : la demande suivante en ouvrira un autre
          reject(new Error(e.message || "exécution impossible"));
        };
        target.postMessage({ ...message, id });
      });
    } finally {
      clearTimeout(timer);
    }
  }
  async function start() {
    if (closed) throw new Error("exécution abandonnée");
    worker = spawn();
    try {
      const reply = await send(opening(), OPENING_LIMIT);
      if (!reply) throw new Error("le chargement de la base est trop long");
      onOpen(reply);
    } catch (e) {
      kill();
      throw e;
    }
  }
  function enqueue(task) {
    const done = queue.then(task);
    queue = done.catch(() => {});
    return done;
  }

  return {
    open: () => enqueue(start),
    // Réponse, ou null si la demande a été interrompue (un exécutant neuf est alors prêt).
    call: (message) => enqueue(async () => {
      if (!worker) await start();
      const reply = await send(message, limit);
      if (!reply) await start();
      return reply;
    }),
    close: () => { closed = true; kill(); abandon(); },
  };
}
