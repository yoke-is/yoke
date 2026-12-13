if (new URLSearchParams(location.search).has('visual-prototype')) {
  void import('./visualPrototype').catch(showError);
} else {
  void import('./mock').catch(showError);
}
export {};

function showError() { document.querySelector('#app')!.textContent = 'Unable to load the dev mock. Reload to retry.'; }
