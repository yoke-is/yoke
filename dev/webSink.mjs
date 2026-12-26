// node --import ./dev/webSink.mjs dev/webInvite.check.mjs     CI runs the web app checks this way
// Runs a check with every host outside this Mac refused, and fails it if a browser it launched
// without a proxy of its own tried to reach one, naming each host and how often.
import { chromium, webkit } from 'playwright-core';
import { noNetwork } from './webBuild.mjs';

const tried = {};
for (const type of [chromium, webkit]) {
  const proxy = await noNetwork((host) => { tried[`${type.name()} ${host}`] = (tried[`${type.name()} ${host}`] ?? 0) + 1; });
  const launch = type.launch.bind(type);
  type.launch = (options) => launch({ ...options, proxy: options?.proxy ?? proxy });
}
process.on('exit', () => {
  const hosts = Object.entries(tried);
  console.log(hosts.length ? `FAIL connections outside this Mac: ${hosts.map(([host, times]) => `${host} (${times})`).join(', ')}` : 'ok   no connection outside this Mac');
  if (hosts.length) process.exitCode = 1;
});
