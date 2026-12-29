// Browser smoke for module workers in one offline HTML file (mirrors tests/module_worker.rs):
// Start lazy-loads py-start.js, which starts py.worker.js as a { type: "module" } worker and
// writes the worker's reply (or the error) into <output id="worker-result">.
export const meta = { title: "Module worker smoke", description: "Module worker with top-level await and a lazy import()" };

export function render() {
  return `<main><h1>Module worker</h1><button id="start" type="button">Start worker</button> <output id="worker-result"></output></main>`;
}

export function mount(el) {
  const button = el.querySelector("#start");
  const out = el.querySelector("#worker-result");
  button.onclick = async () => {
    try {
      out.textContent = JSON.stringify(await (await import("./py-start.js")).run("ping"));
    } catch (e) {
      out.textContent = `error: ${e?.message ?? e}`;
    }
  };
  button.dataset.ready = "1";
  return () => { button.onclick = null; };
}
