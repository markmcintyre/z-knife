const output = document.querySelector('#output');
const button = document.querySelector('#run');
button.addEventListener('click', () => {
  button.disabled = true;
  output.textContent = 'Running';
  const worker = new Worker(new URL('./practical-diagnostics-regression-worker.js', import.meta.url), { type: 'module' });
  const finish = text => { output.textContent = text; worker.terminate(); button.disabled = false; };
  worker.onmessage = ({ data }) => finish(JSON.stringify(data, null, 2));
  worker.onerror = event => finish(`Worker error: ${event.message}`);
  worker.postMessage({});
});
