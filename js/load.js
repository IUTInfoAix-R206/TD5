// load.js - fichier de la page (questions, données, réglages) : sa réponse, ou une erreur s'il n'est pas arrivé.
// Sans ce contrôle, la page d'erreur d'un 404 serait lue comme le contenu du fichier.
export async function load(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} : ${response.status}`);
  return response;
}
