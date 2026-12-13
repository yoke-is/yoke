if (new URLSearchParams(location.search).has('visual-prototype')) {
  void import('./visualPrototype');
} else {
  void import('./mock');
}
export {};
