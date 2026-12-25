// Runs in every test file, before the file's own code (vite.config.ts `setupFiles`).
// A test that forgets its stand-in for fetch would call the live yoke.is, and time out or pass by
// what the site answers that day. Only an address on this computer goes through.
const real = globalThis.fetch;
const isLocal = ({ protocol, hostname }: URL) =>
  !/^https?:$/.test(protocol) || /^(localhost|127(\.\d+){3}|\[::1\])$/.test(hostname);

globalThis.fetch = async (input, init) => {
  const url = typeof input === "object" && "url" in input ? input.url : String(input);
  if (URL.canParse(url) && !isLocal(new URL(url))) {
    throw new Error(`A test tried to fetch ${url}. Tests don't use the network: give the code a stand-in for fetch.`);
  }
  return real(input, init);
};
