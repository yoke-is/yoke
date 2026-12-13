if (new URLSearchParams(location.search).has('visual-prototype')) {
  await import('./visualPrototype');
} else {
  await import('./mock');
}
export {};
