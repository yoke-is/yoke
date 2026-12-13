import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

// Group-wide upgrade instructions belong in setup guidance. Reject ambiguous curator
// output for a rewrite rather than changing its meaning or publishing a rollout nag.
export function upgradeNotice(text) {
  const plain=String(text).replace(/[*_`]/g,'').replace(/[^\S\n]+/g,' ');
  return /\b(?:everyone|everybody|all\s+(?:participants|members|people|users|clients|devices|endpoints|guests))\b[^.!?\n]{0,100}\b(?:must|has to|have to|needs? to|should)\s+(?:be\s+)?(?:update|upgrade)d?\b/i.test(plain)
    || /\b(?:update|upgrade)\s+(?:(?:all|every)\s+(?:participants?|members?|people|users?|clients?|devices?|endpoints?|guests?|hosts?)|everyone|everybody|the\s+host\s+and\s+(?:all|every)\s+guests?)\b/i.test(plain);
}

export function assertReleaseCopy(notes) {
  if(upgradeNotice(notes))throw Error('Release notes contain a coordinated upgrade notice; describe the product behavior instead.');
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    if(!process.argv[2])throw Error('Pass a release notes file');
    assertReleaseCopy(readFileSync(process.argv[2],'utf8'));
  }catch(error){console.error(error.message);process.exitCode=1}
}
